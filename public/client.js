const canvas = document.querySelector("#game");
const ctx = canvas.getContext("2d");
const statusEl = document.querySelector("#status");
const overlay = document.querySelector("#overlay");
const joinForm = document.querySelector("#joinForm");
const chatForm = document.querySelector("#chatForm");
const chatInput = document.querySelector("#chatInput");
const topPlayersRedEl = document.querySelector("#top-players-red");
const topPlayersBlueEl = document.querySelector("#top-players-blue");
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
const fieldImage = new Image();

let joined = false;
let ws;
let reconnectTimer;
let touchVector = { x: 0, y: 0 };
let playersSignature = "";
let chargingKick = false;
let kickStartedAt = 0;
let lastSentCharge = 0;
let controlMode = localStorage.getItem("camball:controlMode") || "classic";
let moveTarget = null;
let mouseMoveHeld = false;
let loadedFieldImageUrl = "";
let fieldImageReady = false;
const maxKickChargeMs = 1100;

// ─── Anti-lag: timing para input y DOM ───────────────────────────────────────
let lastInputSent = 0;
let lastAutoMoveSent = 0;
let lastTimerText = "";
let lastStatusText = "";
let lastRedScore = "";
let lastBlueScore = "";
// ─────────────────────────────────────────────────────────────────────────────

fieldImage.crossOrigin = "anonymous";
fieldImage.addEventListener("load", () => { fieldImageReady = true; });
fieldImage.addEventListener("error", () => { fieldImageReady = false; });

connect();

// ─── Loop único unificado ─────────────────────────────────────────────────────
// Antes había 3 requestAnimationFrame separados corriendo en paralelo.
// Ahora todo vive en un solo loop: menos overhead, sin desincronización.
function loop(time) {
  // 1. Input automático para modo click (cada 50ms)
  if (joined && controlMode === "click" && time - lastAutoMoveSent > 50) {
    updateClickMoveInput();
    lastAutoMoveSent = time;
  }

  // 2. Envío periódico de input (cada 50ms) — cubre el caso de tecla sostenida
  if (joined && time - lastInputSent > 50) {
    sendInput();
    lastInputSent = time;
  }

  // 3. Medidor de carga de patada
  updateChargeMeter();

  // 4. Dibujo
  draw();

  requestAnimationFrame(loop);
}
requestAnimationFrame(loop);
// ─────────────────────────────────────────────────────────────────────────────

joinForm.addEventListener("submit", (event) => {
  event.preventDefault();
  const form = new FormData(joinForm);
  const name = String(form.get("name") || "").trim() || `Jugador ${Math.floor(Math.random() * 99)}`;
  const team = String(form.get("team") || "red");
  controlMode = String(form.get("controlMode") || "classic");
  localStorage.setItem("camball:name", name);
  localStorage.setItem("camball:team", team);
  localStorage.setItem("camball:controlMode", controlMode);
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
  if (["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Space", "ControlRight", "KeyW", "KeyA", "KeyS", "KeyD"].includes(event.code)) {
    event.preventDefault();
  }
  if (shouldChargeKick(event.code) && !chargingKick) {
    startKickCharge();
  }
  keys.add(event.code);
  refreshInput();
});

window.addEventListener("keyup", (event) => {
  keys.delete(event.code);
  if (shouldChargeKick(event.code)) {
    releaseKick();
  }
  refreshInput();
});

kickButton.addEventListener("pointerdown", () => { startKickCharge(); });
kickButton.addEventListener("pointerup", () => { releaseKick(); });
kickButton.addEventListener("pointercancel", () => { releaseKick(); });

canvas.addEventListener("pointerdown", (event) => {
  if (event.button !== 0) return;
  event.preventDefault();
  canvas.setPointerCapture(event.pointerId);
  if (controlMode === "click") {
    mouseMoveHeld = true;
    moveTarget = getCanvasPoint(event);
    refreshInput();
    return;
  }
  startKickCharge();
});

canvas.addEventListener("pointerup", (event) => {
  if (event.button !== 0) return;
  event.preventDefault();
  if (controlMode === "click") {
    mouseMoveHeld = false;
    moveTarget = null;
    refreshInput();
    return;
  }
  if (controlMode === "classic") {
    releaseKick();
  }
});

canvas.addEventListener("pointercancel", () => {
  if (controlMode === "click") {
    mouseMoveHeld = false;
    moveTarget = null;
    refreshInput();
  }
  releaseKick();
});

canvas.addEventListener("pointermove", (event) => {
  if (controlMode !== "click" || !mouseMoveHeld) return;
  event.preventDefault();
  moveTarget = getCanvasPoint(event);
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
      const savedMode = localStorage.getItem("camball:controlMode");
      if (savedMode) {
        const modeRadio = document.querySelector(`input[name="controlMode"][value="${savedMode}"]`);
        if (modeRadio) modeRadio.checked = true;
      }
      return;
    }

    if (msg.type === "state") {
      Object.assign(state, msg);
      syncCanvasSize();
      updateRenderTargets();
      renderPlayersIfNeeded();
      updateFieldImage();

      // ─── DOM: solo actualizar si cambió el valor ──────────────────────────
      const rs = String(state.score.red);
      const bs = String(state.score.blue);
      if (rs !== lastRedScore) { redScore.textContent = rs; lastRedScore = rs; }
      if (bs !== lastBlueScore) { blueScore.textContent = bs; lastBlueScore = bs; }
      updateTimer();
      // ─────────────────────────────────────────────────────────────────────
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
  if (controlMode === "click") {
    updateClickMoveInput();
  } else {
    input.up    = keys.has("ArrowUp")    || keys.has("KeyW") || touchVector.y < -0.25;
    input.down  = keys.has("ArrowDown")  || keys.has("KeyS") || touchVector.y >  0.25;
    input.left  = keys.has("ArrowLeft")  || keys.has("KeyA") || touchVector.x < -0.25;
    input.right = keys.has("ArrowRight") || keys.has("KeyD") || touchVector.x >  0.25;
  }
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

function shouldChargeKick(code) {
  return controlMode === "click" ? code === "ControlRight" : code === "Space";
}

function getMyPlayer() {
  return state.players.find((p) => p.id === state.id);
}

function getCanvasPoint(event) {
  const rect = canvas.getBoundingClientRect();
  return {
    x: clamp(((event.clientX - rect.left) / rect.width) * state.field.width, 0, state.field.width),
    y: clamp(((event.clientY - rect.top) / rect.height) * state.field.height, 0, state.field.height)
  };
}

function updateClickMoveInput() {
  const player = getMyPlayer();
  if (!player || !moveTarget || !mouseMoveHeld) {
    input.up = false; input.down = false;
    input.left = false; input.right = false;
    return;
  }
  const dx = moveTarget.x - player.x;
  const dy = moveTarget.y - player.y;
  if (Math.hypot(dx, dy) < 18) {
    input.up = false; input.down = false;
    input.left = false; input.right = false;
    return;
  }
  input.left  = dx < -8;
  input.right = dx >  8;
  input.up    = dy < -8;
  input.down  = dy >  8;
}

function getKickCharge() {
  if (!chargingKick) return 0;
  return clamp((performance.now() - kickStartedAt) / maxKickChargeMs, 0, 1);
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

  drawGrass(width, height);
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

  if (controlMode === "click" && moveTarget) {
    drawMoveTarget(moveTarget);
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
}

function syncCanvasSize() {
  if (canvas.width !== state.field.width) canvas.width = state.field.width;
  if (canvas.height !== state.field.height) canvas.height = state.field.height;
}

function updateFieldImage() {
  const nextUrl = state.settings?.fieldImageUrl || "";
  if (nextUrl === loadedFieldImageUrl) return;
  loadedFieldImageUrl = nextUrl;
  fieldImageReady = false;
  if (nextUrl) {
    fieldImage.src = nextUrl;
  } else {
    fieldImage.removeAttribute("src");
  }
}

function drawGrass(width, height) {
  if (loadedFieldImageUrl && fieldImageReady) {
    ctx.drawImage(fieldImage, 0, 0, width, height);
    ctx.fillStyle = "rgba(16, 55, 35, 0.2)";
    ctx.fillRect(0, 0, width, height);
    return;
  }
  for (let x = 0; x < width; x += 120) {
    ctx.fillStyle = x % 240 === 0 ? "#26744d" : "#1f6342";
    ctx.fillRect(x, 0, 120, height);
  }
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
    renderState.players = state.players.map((p) => ({ ...p }));
    renderState.ball = { ...state.ball };
  }
}

function smoothRenderState() {
  const targetMap = new Map(state.players.map((p) => [p.id, p]));
  const nextPlayers = [];

  for (const target of state.players) {
    const current = renderState.players.find((p) => p.id === target.id);

    if (!current) {
      nextPlayers.push({ ...target });
      continue;
    }

    const isMe = target.id === state.id;

    if (isMe) {
      // ─── Jugador propio: extrapolación directa por velocidad ──────────────
      // Sin lerp — proyectamos su posición según velocidad actual.
      // Esto elimina el lag visual para el propio jugador.
      nextPlayers.push({
        ...target,
        x: target.x + target.vx * 3,
        y: target.y + target.vy * 3
      });
    } else {
      // ─── Otros jugadores: interpolación suave ────────────────────────────
      nextPlayers.push({
        ...target,
        x: lerp(current.x, target.x + target.vx * 1.2, 0.42),
        y: lerp(current.y, target.y + target.vy * 1.2, 0.42)
      });
    }
  }

  renderState.players = nextPlayers.filter((p) => targetMap.has(p.id));

  // Pelota: extrapolación + lerp moderado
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

function drawMoveTarget(target) {
  ctx.strokeStyle = "#f1c863";
  ctx.lineWidth = 3;
  ctx.beginPath();
  ctx.arc(target.x, target.y, 14, 0, Math.PI * 2);
  ctx.stroke();
  ctx.beginPath();
  ctx.moveTo(target.x - 18, target.y);
  ctx.lineTo(target.x + 18, target.y);
  ctx.moveTo(target.x, target.y - 18);
  ctx.lineTo(target.x, target.y + 18);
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
  // Nombre arriba
  ctx.fillStyle = "#edf4f2";
  ctx.font = "700 12px system-ui";
  ctx.textAlign = "center";
  ctx.textBaseline = "alphabetic";
  ctx.fillText(player.name, player.x, player.y - radius - 9);

  // Número dentro del círculo (centrado)
  if (player.number || player.number === 0) {
    ctx.font = "700 11px system-ui";
    ctx.fillStyle = "#ffffff";
    ctx.textBaseline = "middle";
    ctx.fillText(`${player.number}`, player.x, player.y);
    ctx.textBaseline = "alphabetic";
  }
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
  const signature = state.players.map((p) => `${p.id}:${p.name}:${p.team}:${p.number ?? ''}`).join("|");
  if (signature === playersSignature) return;
  playersSignature = signature;
  if (topPlayersRedEl) topPlayersRedEl.innerHTML = "";
  if (topPlayersBlueEl) topPlayersBlueEl.innerHTML = "";
  for (const player of state.players) {
    const row = document.createElement("div");
    row.className = "player";
    const numberHtml = (player.number || player.number === 0) ? `<span class="number">${escapeHtml(player.number)}</span>` : "";
    row.innerHTML = `<span class="dot ${player.team}"></span>${numberHtml}<span>${escapeHtml(player.name)}</span>`;
    if (player.team === "red") {
      if (topPlayersRedEl) topPlayersRedEl.append(row);
    } else {
      if (topPlayersBlueEl) topPlayersBlueEl.append(row);
    }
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

  // ─── Solo tocar el DOM si el texto cambió ─────────────────────────────────
  const timerText = `${minutes}:${seconds}`;
  if (timerText !== lastTimerText) {
    timer.textContent = timerText;
    lastTimerText = timerText;
  }

  let nextStatus;
  if (state.match?.phase === "finished" && state.match.result) {
    nextStatus = state.match.result.summary;
  } else {
    nextStatus = state.match?.running ? "Partido en juego" : "Partido detenido";
  }
  if (nextStatus !== lastStatusText) {
    statusEl.textContent = nextStatus;
    lastStatusText = nextStatus;
  }
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;",
    "\"": "&quot;", "'": "&#039;"
  })[c]);
}

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function lerp(from, to, alpha) {
  return from + (to - from) * alpha;
}