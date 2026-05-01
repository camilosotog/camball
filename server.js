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
  width: 960,
  height: 540,
  wall: 18,
  goalWidth: 150,
  playerRadius: 18,
  ballRadius: 12,
  playerAccel: 0.48,
  playerMaxSpeed: 5.2,
  playerFriction: 0.91,
  ballFriction: 0.992,
  kickPower: 8.8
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
let nextId = 1;
let countdown = 0;
let lastScorer = "";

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
    input: { up: false, down: false, left: false, right: false, kick: false },
    lastKick: 0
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
      right: Boolean(msg.right),
      kick: Boolean(msg.kick)
    };
    return;
  }

  if (msg.type === "chat") {
    const text = String(msg.text || "").trim().slice(0, 120);
    if (text) {
      broadcast({ type: "chat", name: player.name, team: player.team, text });
    }
  }
}

function tick() {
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
    collideCircles(player, ball, FIELD.playerRadius, FIELD.ballRadius, 0.72);
    maybeKick(player);
  }

  const list = [...players.values()];
  for (let i = 0; i < list.length; i += 1) {
    for (let j = i + 1; j < list.length; j += 1) {
      collideCircles(list[i], list[j], FIELD.playerRadius, FIELD.playerRadius, 0.5);
    }
  }

  updateBall();
  checkGoal();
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
  if (!player.input.kick || now - player.lastKick < 260) return;

  const dx = ball.x - player.x;
  const dy = ball.y - player.y;
  const dist = Math.hypot(dx, dy);

  if (dist < FIELD.playerRadius + FIELD.ballRadius + 14) {
    const nx = dx / (dist || 1);
    const ny = dy / (dist || 1);
    ball.vx += nx * FIELD.kickPower + player.vx * 0.42;
    ball.vy += ny * FIELD.kickPower + player.vy * 0.42;
    player.lastKick = now;
  }
}

function checkGoal() {
  const goalTop = FIELD.height / 2 - FIELD.goalWidth / 2;
  const goalBottom = FIELD.height / 2 + FIELD.goalWidth / 2;
  const crossedLeft = ball.x + FIELD.ballRadius < 0;
  const crossedRight = ball.x - FIELD.ballRadius > FIELD.width;
  const insideGoal = ball.y > goalTop && ball.y < goalBottom;

  if (insideGoal && crossedLeft) {
    score.blue += 1;
    lastScorer = "Azul";
    countdown = 2.3;
    broadcastSystem("Gol del equipo azul");
  }

  if (insideGoal && crossedRight) {
    score.red += 1;
    lastScorer = "Rojo";
    countdown = 2.3;
    broadcastSystem("Gol del equipo rojo");
  }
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

function round(value) {
  return Math.round(value * 100) / 100;
}
