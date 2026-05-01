import http from "node:http";
import { readFile, stat } from "node:fs/promises";
import { createReadStream } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocketServer } from "ws";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const publicDir = path.join(__dirname, "public");
const port = Number(process.env.PORT || 4200);

const FIELD = {
  width: 1100,
  height: 620,
  wall: 20,
  goalWidth: 150,
  cornerRadius: 78,
  postRadius: 7,
  playerRadius: 18,
  ballRadius: 11,
  playerAccel: 0.38,
  playerMaxSpeed: 4.6,
  playerFriction: 0.9,
  ballFriction: 0.985,
  kickMinPower: 2.8,
  kickMaxPower: 12.5,
  kickMaxChargeMs: 1100
};

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml"
};

const players = new Map();
const sockets = new Map();
const score = { red: 0, blue: 0 };
const settings = { durationMinutes: 3, goalLimit: 0, fieldImageUrl: "" };
let nextId = 1;
let countdown = 0;
let lastScorer = "";
let matchPhase = "idle";
let matchTimeLeft = 0;
let matchDuration = 0;
let matchResult = null;

const ball = {
  x: FIELD.width / 2,
  y: FIELD.height / 2,
  vx: 0,
  vy: 0
};

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url || "/", `http://${req.headers.host}`);
    if (url.pathname === "/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, players: players.size }));
      return;
    }

    const requestedPath = url.pathname === "/" ? "/index.html" : url.pathname;
    const safePath = path
      .normalize(decodeURIComponent(requestedPath))
      .replace(/^[/\\]+/, "")
      .replace(/^(\.\.[/\\])+/, "");
    const filePath = path.join(publicDir, safePath);
    const fileStat = await stat(filePath);

    if (fileStat.isDirectory()) {
      res.writeHead(302, { location: "/" });
      res.end();
      return;
    }

    res.writeHead(200, {
      "content-type": MIME[path.extname(filePath)] || "application/octet-stream",
      "cache-control": "no-store"
    });
    createReadStream(filePath).pipe(res);
  } catch {
    try {
      const fallback = await readFile(path.join(publicDir, "index.html"));
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(fallback);
    } catch {
      res.writeHead(404);
      res.end("Not found");
    }
  }
});

const wss = new WebSocketServer({ server, perMessageDeflate: false });

wss.on("connection", (ws) => {
  ws._socket?.setNoDelay(true);

  const id = String(nextId++);
  const team = countTeam("red") <= countTeam("blue") ? "red" : "blue";
  const player = createPlayer(id, team);

  players.set(id, player);
  sockets.set(id, ws);

  ws.send(JSON.stringify({ type: "welcome", id, field: FIELD }));
  broadcastSystem(`${player.name} entro al partido`);

  ws.on("message", (raw) => {
    try {
      const msg = JSON.parse(raw.toString());
      handleMessage(player, msg);
    } catch {
      ws.send(JSON.stringify({ type: "toast", text: "Mensaje invalido" }));
    }
  });

  ws.on("close", () => {
    players.delete(id);
    sockets.delete(id);
    broadcastSystem(`${player.name} salio`);
  });
});

server.listen(port, "0.0.0.0", () => {
  console.log(`Camball listo en http://localhost:${port}`);
});

setInterval(tick, 1000 / 60);
setInterval(sendSnapshot, 1000 / 60);

function createPlayer(id, team) {
  const slot = countTeam(team);
  const sideX = team === "red" ? FIELD.width * 0.28 : FIELD.width * 0.72;
  const sideY = FIELD.height / 2 + (slot % 3 - 1) * 64;

  return {
    id,
    name: `Jugador ${id}`,
    team,
    x: sideX,
    y: sideY,
    vx: 0,
    vy: 0,
    input: { up: false, down: false, left: false, right: false },
    pendingKickPower: 0,
    lastKick: 0
    ,
    number: null
  };
}

function handleMessage(player, msg) {
  if (msg.type === "join") {
    const cleanName = String(msg.name || "").trim().slice(0, 18);
    if (cleanName) {
      player.name = cleanName.replace(/[<>]/g, "");
    }
    if (msg.team === "red" || msg.team === "blue") {
      player.team = msg.team;
      resetPlayer(player);
    }
    return;
  }

  if (msg.type === "input") {
    player.input = {
      up: Boolean(msg.up),
      down: Boolean(msg.down),
      left: Boolean(msg.left),
      right: Boolean(msg.right)
    };

    if (msg.kickReleased) {
      player.pendingKickPower = clampNumber(Number(msg.kickPower), 0, 1);
    }
    return;
  }

  if (msg.type === "chat") {
    const text = String(msg.text || "").trim().slice(0, 120);
    if (text) {
      if (text.startsWith("/")) {
        handleCommand(player, text);
        return;
      }
      broadcast({ type: "chat", name: player.name, team: player.team, text });
    }
  }

  if (msg.type === "control") {
    handleControl(player, msg);
  }
}

function tick() {
  if (matchPhase === "running") {
    matchTimeLeft = Math.max(0, matchTimeLeft - 1 / 60);
    if (matchTimeLeft <= 0) {
      finishMatch("Tiempo terminado");
      return;
    }
  }

  if (countdown > 0) {
    countdown -= 1 / 60;
    if (countdown <= 0) {
      countdown = 0;
      resetRound();
    }
    return;
  }

  for (const player of players.values()) {
    updatePlayer(player);
    collidePlayerWithWalls(player);
    collideCircles(player, ball, FIELD.playerRadius, FIELD.ballRadius, 0.42);
    maybeKick(player);
  }

  const list = [...players.values()];
  for (let i = 0; i < list.length; i += 1) {
    for (let j = i + 1; j < list.length; j += 1) {
      collideCircles(list[i], list[j], FIELD.playerRadius, FIELD.playerRadius, 0.42);
    }
  }

  updateBall();
  if (matchPhase === "running") {
    checkGoal();
  }
}

function handleCommand(player, text) {
  const normalized = text.toLowerCase();

  if (normalized === "/stop") {
    stopMatch(`${player.name} detuvo el partido`);
    return;
  }

  if (normalized === "/start") {
    beginMatch(settings.durationMinutes, player.name);
    return;
  }

  const startMatch = normalized.match(/^\/startt?(\d+(?:[.,]\d+)?)$/);
  if (startMatch) {
    const minutes = parseDurationMinutes(startMatch[1]);
    if (minutes === null) {
      sendTo(player.id, { type: "toast", text: "Usa /start0,1 hasta /start99" });
      return;
    }

    settings.durationMinutes = minutes;
    beginMatch(minutes, player.name);
    return;
  }

  const numCmd = normalized.match(/^\/(\d{1,2})$/);
  if (numCmd) {
    const num = Math.max(0, Math.min(99, Number(numCmd[1])));
    player.number = num;
    sendTo(player.id, { type: "toast", text: `Tu numero de camiseta ahora es #${num}` });
    return;
  }

  const limitMatch = normalized.match(/^\/limit(\d+)$/);
  if (limitMatch) {
    settings.goalLimit = Math.min(99, Math.max(0, Number(limitMatch[1])));
    broadcastSystem(`${player.name} puso limite de goles en ${settings.goalLimit || "sin limite"}`);
    return;
  }

  const imageMatch = text.match(/^\/imagen(?:\s+(.+))?$/i);
  if (imageMatch) {
    const imageUrl = String(imageMatch[1] || "").trim();
    if (!imageUrl || ["off", "none", "clear", "default", "reset"].includes(imageUrl.toLowerCase())) {
      settings.fieldImageUrl = "";
      broadcastSystem(`${player.name} quito la imagen del cesped`);
      return;
    }

    if (!isAllowedImageUrl(imageUrl)) {
      sendTo(player.id, { type: "toast", text: "Usa una URL http/https de imagen: /imagen https://..." });
      return;
    }

    settings.fieldImageUrl = imageUrl.slice(0, 800);
    broadcastSystem(`${player.name} cambio la imagen del cesped`);
    return;
  }

  sendTo(player.id, { type: "toast", text: "Comandos: /start, /start0,1, /limit5, /imagen <url>, /stop" });
}

function handleControl(player, msg) {
  if (msg.action === "settings") {
    const durationMinutes = clampDurationMinutes(msg.durationMinutes, settings.durationMinutes);
    const goalLimit = clampInt(msg.goalLimit, 0, 99, settings.goalLimit);
    settings.durationMinutes = durationMinutes;
    settings.goalLimit = goalLimit;
    broadcastSystem(`${player.name} ajusto partido: ${durationMinutes} min, ${goalLimit ? `${goalLimit} goles` : "sin limite de goles"}`);
    return;
  }

  if (msg.action === "start") {
    const durationMinutes = clampDurationMinutes(msg.durationMinutes, settings.durationMinutes);
    const goalLimit = clampInt(msg.goalLimit, 0, 99, settings.goalLimit);
    settings.durationMinutes = durationMinutes;
    settings.goalLimit = goalLimit;
    beginMatch(durationMinutes, player.name);
    return;
  }

  if (msg.action === "stop") {
    stopMatch(`${player.name} detuvo el partido`);
  }
}

function beginMatch(minutes, author) {
  broadcast({ type: "clearChat" });
  score.red = 0;
  score.blue = 0;
  countdown = 0;
  lastScorer = "";
  matchPhase = "running";
  matchResult = null;
  matchDuration = Math.round(minutes * 60 * 10) / 10;
  matchTimeLeft = matchDuration;
  resetRound();
  broadcastSystem(`${author} inicio partido de ${formatMinutes(minutes)} minuto${minutes === 1 ? "" : "s"}${settings.goalLimit ? ` a ${settings.goalLimit} goles` : ""}`);
}

function stopMatch(reason = "Partido detenido") {
  broadcast({ type: "clearChat" });
  score.red = 0;
  score.blue = 0;
  countdown = 0;
  lastScorer = "";
  matchPhase = "idle";
  matchResult = null;
  matchDuration = 0;
  matchTimeLeft = 0;
  resetRound();
  broadcastSystem(reason);
}

function finishMatch(reason = "Partido terminado") {
  countdown = 0;
  matchPhase = "finished";
  matchTimeLeft = 0;
  ball.vx = 0;
  ball.vy = 0;
  matchResult = buildMatchResult(reason);
  broadcastSystem(`${reason}. ${matchResult.summary}`);
}

function buildMatchResult(reason) {
  let winner = "Empate";
  let winnerTeam = "draw";

  if (score.red > score.blue) {
    winner = "Rojo";
    winnerTeam = "red";
  }
  if (score.blue > score.red) {
    winner = "Azul";
    winnerTeam = "blue";
  }

  const scoreText = `${score.red}-${score.blue}`;
  const summary = winnerTeam === "draw" ? `Empate ${scoreText}` : `Gano ${winner} ${scoreText}`;
  return { reason, winner, winnerTeam, score: { ...score }, summary };
}

function updatePlayer(player) {
  let ix = Number(player.input.right) - Number(player.input.left);
  let iy = Number(player.input.down) - Number(player.input.up);
  const len = Math.hypot(ix, iy);

  if (len > 0) {
    ix /= len;
    iy /= len;
    player.vx += ix * FIELD.playerAccel;
    player.vy += iy * FIELD.playerAccel;
  }

  const speed = Math.hypot(player.vx, player.vy);
  if (speed > FIELD.playerMaxSpeed) {
    player.vx = (player.vx / speed) * FIELD.playerMaxSpeed;
    player.vy = (player.vy / speed) * FIELD.playerMaxSpeed;
  }

  player.x += player.vx;
  player.y += player.vy;
  player.vx *= FIELD.playerFriction;
  player.vy *= FIELD.playerFriction;
}

function updateBall() {
  ball.x += ball.vx;
  ball.y += ball.vy;
  ball.vx *= FIELD.ballFriction;
  ball.vy *= FIELD.ballFriction;

  const goalTop = FIELD.height / 2 - FIELD.goalWidth / 2;
  const goalBottom = FIELD.height / 2 + FIELD.goalWidth / 2;
  const inGoalMouth = ball.y > goalTop && ball.y < goalBottom;

  collideBallWithPosts();

  if (!inGoalMouth) {
    if (ball.x - FIELD.ballRadius < FIELD.wall) {
      ball.x = FIELD.wall + FIELD.ballRadius;
      ball.vx = Math.abs(ball.vx) * 0.86;
    }
    if (ball.x + FIELD.ballRadius > FIELD.width - FIELD.wall) {
      ball.x = FIELD.width - FIELD.wall - FIELD.ballRadius;
      ball.vx = -Math.abs(ball.vx) * 0.86;
    }
  }

  if (ball.y - FIELD.ballRadius < FIELD.wall) {
    ball.y = FIELD.wall + FIELD.ballRadius;
    ball.vy = Math.abs(ball.vy) * 0.86;
  }
  if (ball.y + FIELD.ballRadius > FIELD.height - FIELD.wall) {
    ball.y = FIELD.height - FIELD.wall - FIELD.ballRadius;
    ball.vy = -Math.abs(ball.vy) * 0.86;
  }

  collideWithRoundedCorners(ball, FIELD.ballRadius, 0.84);
}

function collidePlayerWithWalls(player) {
  const minX = FIELD.wall + FIELD.playerRadius;
  const maxX = FIELD.width - FIELD.wall - FIELD.playerRadius;
  const minY = FIELD.wall + FIELD.playerRadius;
  const maxY = FIELD.height - FIELD.wall - FIELD.playerRadius;

  if (player.x < minX) {
    player.x = minX;
    player.vx = 0;
  }
  if (player.x > maxX) {
    player.x = maxX;
    player.vx = 0;
  }
  if (player.y < minY) {
    player.y = minY;
    player.vy = 0;
  }
  if (player.y > maxY) {
    player.y = maxY;
    player.vy = 0;
  }

  collideWithRoundedCorners(player, FIELD.playerRadius, 0.35);
}

function collideBallWithPosts() {
  for (const post of getPosts()) {
    collideCircleWithStatic(ball, FIELD.ballRadius, post.x, post.y, FIELD.postRadius, 0.9);
  }
}

function getPosts() {
  const goalTop = FIELD.height / 2 - FIELD.goalWidth / 2;
  const goalBottom = FIELD.height / 2 + FIELD.goalWidth / 2;
  return [
    { x: FIELD.wall, y: goalTop },
    { x: FIELD.wall, y: goalBottom },
    { x: FIELD.width - FIELD.wall, y: goalTop },
    { x: FIELD.width - FIELD.wall, y: goalBottom }
  ];
}

function collideWithRoundedCorners(entity, radius, bounce) {
  const cornerRadius = FIELD.cornerRadius;
  const innerRadius = cornerRadius - radius;
  const left = FIELD.wall + cornerRadius;
  const right = FIELD.width - FIELD.wall - cornerRadius;
  const top = FIELD.wall + cornerRadius;
  const bottom = FIELD.height - FIELD.wall - cornerRadius;

  const corner =
    entity.x < left && entity.y < top ? { x: left, y: top } :
    entity.x > right && entity.y < top ? { x: right, y: top } :
    entity.x < left && entity.y > bottom ? { x: left, y: bottom } :
    entity.x > right && entity.y > bottom ? { x: right, y: bottom } :
    null;

  if (!corner) return;

  const dx = entity.x - corner.x;
  const dy = entity.y - corner.y;
  const dist = Math.hypot(dx, dy) || 0.0001;

  if (dist <= innerRadius) return;

  const nx = dx / dist;
  const ny = dy / dist;
  entity.x = corner.x + nx * innerRadius;
  entity.y = corner.y + ny * innerRadius;

  const velocityAlongNormal = entity.vx * nx + entity.vy * ny;
  if (velocityAlongNormal > 0) {
    entity.vx -= (1 + bounce) * velocityAlongNormal * nx;
    entity.vy -= (1 + bounce) * velocityAlongNormal * ny;
  }
}

function collideCircleWithStatic(entity, entityRadius, staticX, staticY, staticRadius, bounce) {
  const dx = entity.x - staticX;
  const dy = entity.y - staticY;
  const dist = Math.hypot(dx, dy) || 0.0001;
  const minDist = entityRadius + staticRadius;

  if (dist >= minDist) return false;

  const nx = dx / dist;
  const ny = dy / dist;
  entity.x = staticX + nx * minDist;
  entity.y = staticY + ny * minDist;

  const velocityAlongNormal = entity.vx * nx + entity.vy * ny;
  if (velocityAlongNormal < 0) {
    entity.vx -= (1 + bounce) * velocityAlongNormal * nx;
    entity.vy -= (1 + bounce) * velocityAlongNormal * ny;
  }

  return true;
}

function collideCircles(a, b, ar, br, impulse) {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const dist = Math.hypot(dx, dy) || 0.0001;
  const minDist = ar + br;

  if (dist >= minDist) return;

  const nx = dx / dist;
  const ny = dy / dist;
  const overlap = minDist - dist;

  a.x -= nx * overlap * 0.5;
  a.y -= ny * overlap * 0.5;
  b.x += nx * overlap * 0.5;
  b.y += ny * overlap * 0.5;

  const relativeX = (b.vx || 0) - (a.vx || 0);
  const relativeY = (b.vy || 0) - (a.vy || 0);
  const velocityAlongNormal = relativeX * nx + relativeY * ny;

  if (velocityAlongNormal > 0) return;

  const bounce = -velocityAlongNormal * impulse;
  const pushX = bounce * nx;
  const pushY = bounce * ny;

  a.vx -= pushX * 0.35;
  a.vy -= pushY * 0.35;
  b.vx += pushX;
  b.vy += pushY;
}

function maybeKick(player) {
  const now = Date.now();
  if (player.pendingKickPower <= 0 || now - player.lastKick < 180) return;

  const dx = ball.x - player.x;
  const dy = ball.y - player.y;
  const dist = Math.hypot(dx, dy);

  if (dist < FIELD.playerRadius + FIELD.ballRadius + 14) {
    const nx = dx / (dist || 1);
    const ny = dy / (dist || 1);
    const chargedPower = lerp(FIELD.kickMinPower, FIELD.kickMaxPower, player.pendingKickPower ** 1.7);
    ball.vx += nx * chargedPower + player.vx * 0.18;
    ball.vy += ny * chargedPower + player.vy * 0.18;
    player.lastKick = now;
  }
  player.pendingKickPower = 0;
}

function checkGoal() {
  const goalTop = FIELD.height / 2 - FIELD.goalWidth / 2;
  const goalBottom = FIELD.height / 2 + FIELD.goalWidth / 2;
  const crossedLeft = ball.x - FIELD.ballRadius < 0;
  const crossedRight = ball.x + FIELD.ballRadius > FIELD.width;
  const insideGoal = ball.y > goalTop && ball.y < goalBottom;

  if (insideGoal && crossedLeft) {
    score.blue += 1;
    lastScorer = "Azul";
    if (hasReachedGoalLimit("blue")) {
      finishMatch("Limite de goles alcanzado");
      return;
    }
    countdown = 1.5;
  }

  if (insideGoal && crossedRight) {
    score.red += 1;
    lastScorer = "Rojo";
    if (hasReachedGoalLimit("red")) {
      finishMatch("Limite de goles alcanzado");
      return;
    }
    countdown = 1.5;
  }
}

function hasReachedGoalLimit(team) {
  return settings.goalLimit > 0 && score[team] >= settings.goalLimit;
}

function resetRound() {
  ball.x = FIELD.width / 2;
  ball.y = FIELD.height / 2;
  ball.vx = 0;
  ball.vy = 0;
  for (const player of players.values()) resetPlayer(player);
}

function resetPlayer(player) {
  const teamPlayers = [...players.values()].filter((p) => p.team === player.team);
  const slot = Math.max(0, teamPlayers.findIndex((p) => p.id === player.id));
  player.x = player.team === "red" ? FIELD.width * 0.28 : FIELD.width * 0.72;
  player.y = FIELD.height / 2 + (slot % 4 - 1.5) * 54;
  player.vx = 0;
  player.vy = 0;
}

function countTeam(team) {
  return [...players.values()].filter((player) => player.team === team).length;
}

function sendSnapshot() {
  broadcast({
    type: "state",
    field: FIELD,
    players: [...players.values()].map((player) => ({
      id: player.id,
      name: player.name,
      team: player.team,
      number: player.number ?? null,
      x: round(player.x),
      y: round(player.y),
      vx: round(player.vx),
      vy: round(player.vy)
    })),
    ball: {
      x: round(ball.x),
      y: round(ball.y),
      vx: round(ball.vx),
      vy: round(ball.vy)
    },
    score,
    settings,
    match: {
      phase: matchPhase,
      running: matchPhase === "running",
      timeLeft: Math.ceil(matchTimeLeft),
      duration: matchDuration,
      result: matchResult
    },
    countdown: Math.max(0, Math.ceil(countdown)),
    lastScorer
  });
}

function broadcastSystem(text) {
  broadcast({ type: "system", text });
}

function broadcast(payload) {
  const data = JSON.stringify(payload);
  for (const ws of sockets.values()) {
    if (ws.readyState === ws.OPEN) ws.send(data);
  }
}

function sendTo(id, payload) {
  const ws = sockets.get(id);
  if (ws?.readyState === ws.OPEN) {
    ws.send(JSON.stringify(payload));
  }
}

function round(value) {
  return Math.round(value * 100) / 100;
}

function parseDurationMinutes(value) {
  const number = Number(String(value).replace(",", "."));
  if (!Number.isFinite(number) || number <= 0 || number > 99) return null;
  return Math.round(number * 100) / 100;
}

function clampDurationMinutes(value, fallback) {
  const parsed = parseDurationMinutes(value);
  return parsed ?? fallback;
}

function clampInt(value, min, max, fallback) {
  const number = Number(value);
  if (!Number.isInteger(number)) return fallback;
  return Math.max(min, Math.min(max, number));
}

function formatMinutes(value) {
  return String(value).replace(".", ",");
}

function isAllowedImageUrl(value) {
  try {
    const url = new URL(value);
    return ["http:", "https:"].includes(url.protocol);
  } catch {
    return false;
  }
}

function clampNumber(value, min, max) {
  if (!Number.isFinite(value)) return min;
  return Math.max(min, Math.min(max, value));
}

function lerp(from, to, alpha) {
  return from + (to - from) * alpha;
}
