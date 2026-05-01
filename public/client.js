const canvas = document.querySelector("#game");
const ctx = canvas.getContext("2d");
const statusEl = document.querySelector("#status");
const overlay = document.querySelector("#overlay");
const joinForm = document.querySelector("#joinForm");
const chatForm = document.querySelector("#chatForm");
const chatInput = document.querySelector("#chatInput");
const playersEl = document.querySelector("#players");
const messagesEl = document.querySelector("#messages");
const redScore = document.querySelector("#redScore");
const blueScore = document.querySelector("#blueScore");
const timer = document.querySelector("#timer");
const chargeMeter = document.querySelector("#chargeMeter");
const pad = document.querySelector("#pad");
const kickButton = document.querySelector("#kickButton");

const keys = new Set();
const input = { up: false, down: false, left: false, right: false };
const state = {
  id: null,
  field: { width: 960, height: 540, wall: 18, goalWidth: 150, playerRadius: 18, ballRadius: 12 },
  players: [],
  ball: { x: 480, y: 270 },
  score: { red: 0, blue: 0 },
  settings: { durationMinutes: 3, goalLimit: 0 },
  match: { running: false, timeLeft: 0, duration: 0 },
  countdown: 0
};
const renderState = {
  players: [],
  ball: { x: 480, y: 270 }
};

let joined = false;
let ws;
let reconnectTimer;
let touchVector = { x: 0, y: 0 };
let playersSignature = "";
let chargingKick = false;
let kickStartedAt = 0;
let lastSentCharge = 0;
const maxKickChargeMs = 1100;

connect();
requestAnimationFrame(draw);
requestAnimationFrame(updateChargeMeter);

joinForm.addEventListener("submit", (event) => {
  event.preventDefault();
  const form = new FormData(joinForm);
  const name = String(form.get("name") || "").trim() || `Jugador ${Math.floor(Math.random() * 99)}`;
  const team = String(form.get("team") || "red");
  localStorage.setItem("camball:name", name);
  localStorage.setItem("camball:team", team);
  send({ type: "join", name, team });
  joined = true;
  overlay.classList.add("hidden");
});

chatForm.addEventListener("submit", (event) => {
  event.preventDefault();
  const text = chatInput.value.trim();
  if (!text) return;
  send({ type: "chat", text });
  chatInput.value = "";
});

window.addEventListener("keydown", (event) => {
  if (event.target instanceof HTMLInputElement) return;
  if (["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Space", "KeyW", "KeyA", "KeyS", "KeyD"].includes(event.code)) {
    event.preventDefault();
  }
  if (event.code === "Space" && !chargingKick) {
    startKickCharge();
  }
  keys.add(event.code);
  refreshInput();
});

window.addEventListener("keyup", (event) => {
  keys.delete(event.code);
  if (event.code === "Space") {
    releaseKick();
  }
  refreshInput();
});

kickButton.addEventListener("pointerdown", () => {
  startKickCharge();
});

kickButton.addEventListener("pointerup", () => {
  releaseKick();
});

kickButton.addEventListener("pointercancel", () => {
  releaseKick();
});

canvas.addEventListener("pointerdown", (event) => {
  if (event.button !== 0) return;
  event.preventDefault();
  canvas.setPointerCapture(event.pointerId);
  startKickCharge();
});

canvas.addEventListener("pointerup", (event) => {
  if (event.button !== 0) return;
  event.preventDefault();
  releaseKick();
});

canvas.addEventListener("pointercancel", () => {
  releaseKick();
});

pad.addEventListener("pointerdown", handlePad);
pad.addEventListener("pointermove", handlePad);
pad.addEventListener("pointerup", clearPad);
pad.addEventListener("pointercancel", clearPad);

function connect() {
  const protocol = location.protocol === "https:" ? "wss" : "ws";
  ws = new WebSocket(`${protocol}://${location.host}`);
  statusEl.textContent = "Conectando...";

  ws.addEventListener("open", () => {
    statusEl.textContent = "Conectado";
    clearTimeout(reconnectTimer);
  });

  ws.addEventListener("message", (event) => {
    const msg = JSON.parse(event.data);
    if (msg.type === "welcome") {
      state.id = msg.id;
      state.field = msg.field;
      syncCanvasSize();
      const savedName = localStorage.getItem("camball:name");
      const savedTeam = localStorage.getItem("camball:team");
      if (savedName) document.querySelector("#name").value = savedName;
      if (savedTeam) {
        const radio = document.querySelector(`input[name="team"][value="${savedTeam}"]`);
        if (radio) radio.checked = true;
      }
      return;
    }
    if (msg.type === "state") {
      Object.assign(state, msg);
      syncCanvasSize();
      updateRenderTargets();
      renderPlayersIfNeeded();
      redScore.textContent = state.score.red;
      blueScore.textContent = state.score.blue;
      updateTimer();
      return;
    }
    if (msg.type === "chat") addMessage(msg.name, msg.text, msg.team);
    if (msg.type === "system") addMessage("Sistema", msg.text);
    if (msg.type === "toast") addMessage("Sistema", msg.text);
    if (msg.type === "clearChat") messagesEl.innerHTML = "";
  });

  ws.addEventListener("close", () => {
    statusEl.textContent = "Reconectando...";
    reconnectTimer = setTimeout(connect, 1200);
  });
}

function send(payload) {
  if (ws?.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(payload));
  }
}

function refreshInput() {
  input.up = keys.has("ArrowUp") || keys.has("KeyW") || touchVector.y < -0.25;
  input.down = keys.has("ArrowDown") || keys.has("KeyS") || touchVector.y > 0.25;
  input.left = keys.has("ArrowLeft") || keys.has("KeyA") || touchVector.x < -0.25;
  input.right = keys.has("ArrowRight") || keys.has("KeyD") || touchVector.x > 0.25;
  sendInput();
}

function sendInput() {
  if (!joined) return;
  send({ type: "input", ...input });
}

function startKickCharge() {
  if (!joined || chargingKick) return;
  chargingKick = true;
  kickStartedAt = performance.now();
  lastSentCharge = 0;
}

function releaseKick() {
  if (!joined || !chargingKick) return;
  const kickPower = getKickCharge();
  chargingKick = false;
  lastSentCharge = 0;
  send({ type: "input", ...input, kickReleased: true, kickPower });
}

function getKickCharge() {
  if (!chargingKick) return 0;
  const heldMs = performance.now() - kickStartedAt;
  return clamp(heldMs / maxKickChargeMs, 0, 1);
}

function updateChargeMeter() {
  const charge = getKickCharge();
  if (chargeMeter) {
    chargeMeter.classList.toggle("visible", chargingKick);
    chargeMeter.querySelector("span").style.width = `${Math.round(charge * 100)}%`;
  }
  if (chargingKick && Math.abs(charge - lastSentCharge) > 0.08) {
    lastSentCharge = charge;
  }
  requestAnimationFrame(updateChargeMeter);
}

function handlePad(event) {
  pad.setPointerCapture(event.pointerId);
  const rect = pad.getBoundingClientRect();
  const cx = rect.left + rect.width / 2;
  const cy = rect.top + rect.height / 2;
  touchVector.x = clamp((event.clientX - cx) / (rect.width / 2), -1, 1);
  touchVector.y = clamp((event.clientY - cy) / (rect.height / 2), -1, 1);
  refreshInput();
}

function clearPad() {
  touchVector = { x: 0, y: 0 };
  refreshInput();
}

function draw() {
  const { width, height, wall, goalWidth, playerRadius, ballRadius, cornerRadius, postRadius } = state.field;
  smoothRenderState();
  ctx.clearRect(0, 0, canvas.width, canvas.height);

  ctx.fillStyle = "#226a46";
  ctx.fillRect(0, 0, width, height);

  for (let x = 0; x < width; x += 120) {
    ctx.fillStyle = x % 240 === 0 ? "#26744d" : "#1f6342";
    ctx.fillRect(x, 0, 120, height);
  }

  drawFieldBorder(wall, wall, width - wall * 2, height - wall * 2, cornerRadius);

  ctx.beginPath();
  ctx.moveTo(width / 2, wall);
  ctx.lineTo(width / 2, height - wall);
  ctx.stroke();

  ctx.beginPath();
  ctx.arc(width / 2, height / 2, 74, 0, Math.PI * 2);
  ctx.stroke();

  const goalTop = height / 2 - goalWidth / 2;
  drawGoal(0, goalTop, wall, goalWidth, "#f05b5b", "left");
  drawGoal(width - wall, goalTop, wall, goalWidth, "#4ba3ff", "right");
  drawPost(wall, goalTop, postRadius);
  drawPost(wall, goalTop + goalWidth, postRadius);
  drawPost(width - wall, goalTop, postRadius);
  drawPost(width - wall, goalTop + goalWidth, postRadius);

  for (const player of renderState.players) {
    drawPlayer(player, playerRadius);
  }

  drawBall(renderState.ball, ballRadius);

  if (state.countdown > 0) {
    ctx.fillStyle = "rgba(10,13,16,0.55)";
    ctx.fillRect(0, 0, width, height);
    ctx.fillStyle = "#edf4f2";
    ctx.font = "800 76px system-ui";
    ctx.textAlign = "center";
    ctx.fillText(`Gol ${state.lastScorer || ""}`, width / 2, height / 2 - 20);
    ctx.font = "700 34px system-ui";
    ctx.fillText(`Reinicio en ${state.countdown}`, width / 2, height / 2 + 38);
  }

  if (state.match?.phase === "finished" && state.match.result) {
    drawResult(width, height);
  }

  requestAnimationFrame(draw);
}

function syncCanvasSize() {
  if (canvas.width !== state.field.width) canvas.width = state.field.width;
  if (canvas.height !== state.field.height) canvas.height = state.field.height;
}

function drawResult(width, height) {
  const result = state.match.result;
  ctx.fillStyle = "rgba(10,13,16,0.72)";
  ctx.fillRect(0, 0, width, height);
  ctx.fillStyle = result.winnerTeam === "red" ? "#f05b5b" : result.winnerTeam === "blue" ? "#4ba3ff" : "#f1c863";
  ctx.font = "800 68px system-ui";
  ctx.textAlign = "center";
  ctx.fillText(result.winnerTeam === "draw" ? "Empate" : `Gano ${result.winner}`, width / 2, height / 2 - 24);
  ctx.fillStyle = "#edf4f2";
  ctx.font = "800 42px system-ui";
  ctx.fillText(`${result.score.red} - ${result.score.blue}`, width / 2, height / 2 + 34);
  ctx.font = "700 18px system-ui";
  ctx.fillStyle = "#9fb0ab";
  ctx.fillText(result.reason, width / 2, height / 2 + 72);
}

function updateRenderTargets() {
  if (!renderState.players.length && state.players.length) {
    renderState.players = state.players.map((player) => ({ ...player }));
    renderState.ball = { ...state.ball };
  }
}

function smoothRenderState() {
  const targetPlayers = new Map(state.players.map((player) => [player.id, player]));
  const nextPlayers = [];

  for (const target of state.players) {
    const current = renderState.players.find((player) => player.id === target.id);
    if (!current) {
      nextPlayers.push({ ...target });
      continue;
    }

    const isMe = target.id === state.id;
    const alpha = isMe ? 0.86 : 0.42;
    const lead = isMe ? 2.2 : 1.2;
    nextPlayers.push({
      ...target,
      x: lerp(current.x, target.x + target.vx * lead, alpha),
      y: lerp(current.y, target.y + target.vy * lead, alpha)
    });
  }

  renderState.players = nextPlayers.filter((player) => targetPlayers.has(player.id));
  renderState.ball.x = lerp(renderState.ball.x, state.ball.x + state.ball.vx * 1.5, 0.58);
  renderState.ball.y = lerp(renderState.ball.y, state.ball.y + state.ball.vy * 1.5, 0.58);
}

function drawFieldBorder(x, y, w, h, radius) {
  ctx.strokeStyle = "rgba(255,255,255,0.78)";
  ctx.lineWidth = 5;
  ctx.beginPath();
  ctx.roundRect(x, y, w, h, radius);
  ctx.stroke();
}

function drawGoal(x, y, w, h, color, side) {
  ctx.fillStyle = color;
  ctx.globalAlpha = 0.32;
  ctx.fillRect(x, y, w, h);
  ctx.globalAlpha = 1;

  ctx.strokeStyle = color;
  ctx.lineWidth = 5;
  ctx.beginPath();
  if (side === "left") {
    ctx.moveTo(w, y);
    ctx.lineTo(0, y);
    ctx.lineTo(0, y + h);
    ctx.lineTo(w, y + h);
  } else {
    ctx.moveTo(x, y);
    ctx.lineTo(x + w, y);
    ctx.lineTo(x + w, y + h);
    ctx.lineTo(x, y + h);
  }
  ctx.stroke();
}

function drawPost(x, y, radius) {
  ctx.beginPath();
  ctx.arc(x, y, radius, 0, Math.PI * 2);
  ctx.fillStyle = "#f7f6ec";
  ctx.fill();
  ctx.lineWidth = 3;
  ctx.strokeStyle = "#1b2024";
  ctx.stroke();
}

function drawPlayer(player, radius) {
  const isMe = player.id === state.id;
  const fill = player.team === "red" ? "#f05b5b" : "#4ba3ff";
  ctx.beginPath();
  ctx.arc(player.x, player.y, radius, 0, Math.PI * 2);
  ctx.fillStyle = fill;
  ctx.fill();
  ctx.lineWidth = isMe ? 5 : 3;
  ctx.strokeStyle = isMe ? "#f1c863" : "rgba(255,255,255,0.75)";
  ctx.stroke();

  ctx.fillStyle = "#edf4f2";
  ctx.font = "700 12px system-ui";
  ctx.textAlign = "center";
  ctx.fillText(player.name, player.x, player.y - radius - 9);
}

function drawBall(ball, radius) {
  ctx.beginPath();
  ctx.arc(ball.x, ball.y, radius, 0, Math.PI * 2);
  ctx.fillStyle = "#f7f6ec";
  ctx.fill();
  ctx.lineWidth = 3;
  ctx.strokeStyle = "#1b2024";
  ctx.stroke();
}

function renderPlayersIfNeeded() {
  const signature = state.players.map((player) => `${player.id}:${player.name}:${player.team}`).join("|");
  if (signature === playersSignature) return;
  playersSignature = signature;

  playersEl.innerHTML = "";
  for (const player of state.players) {
    const row = document.createElement("div");
    row.className = "player";
    row.innerHTML = `<span class="dot ${player.team}"></span><span>${escapeHtml(player.name)}</span>`;
    playersEl.append(row);
  }
}

function addMessage(name, text, team = "") {
  const el = document.createElement("div");
  el.className = "msg";
  el.innerHTML = `<strong class="${team}">${escapeHtml(name)}:</strong> ${escapeHtml(text)}`;
  messagesEl.append(el);
  messagesEl.scrollTop = messagesEl.scrollHeight;
}

function updateTimer() {
  const remaining = Math.max(0, state.match?.timeLeft || 0);
  const minutes = String(Math.floor(remaining / 60)).padStart(2, "0");
  const seconds = String(remaining % 60).padStart(2, "0");
  timer.textContent = `${minutes}:${seconds}`;
  if (state.match?.phase === "finished" && state.match.result) {
    statusEl.textContent = state.match.result.summary;
    return;
  }
  statusEl.textContent = state.match?.running ? "Partido en juego" : "Partido detenido";
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (char) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    "\"": "&quot;",
    "'": "&#039;"
  })[char]);
}

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function lerp(from, to, alpha) {
  return from + (to - from) * alpha;
}
