"use strict";

const $ = (id) => document.getElementById(id);
const fileInput = $("file");
const canvas = $("canvas");
const ctx = canvas.getContext("2d");
const list = $("players");

const MAX_PLAYERS = 30;
const COLORS = ["#ffd400", "#e63946", "#1d6fe0", "#ffffff", "#ff7a00", "#7b2cbf"];

const state = {
  videoId: null,
  meta: null,
  image: null,
  fileKey: null,
  players: [],
  selected: null,
  nextId: 1,
  phase: "idle", // idle | uploading | ready | processing | done | lost
  dragging: false,
};

function say(text, isError = false) {
  $("message").textContent = text;
  $("message").classList.toggle("error", isError);
}

function errorText(data, fallback) {
  if (typeof data?.detail === "string") return data.detail;
  if (Array.isArray(data?.detail)) return data.detail.map((d) => d.msg).join(", ");
  return fallback;
}

const locked = () => ["uploading", "processing"].includes(state.phase);
const editable = () => state.image && !locked();

function refreshControls() {
  fileInput.disabled = locked();
  $("process").disabled =
    !["ready", "done"].includes(state.phase) || state.players.length === 0;
  list.querySelectorAll("input, button").forEach((el) => (el.disabled = locked()));
  $("progress").hidden = !locked();
}

/* Toute modification rend la vidéo précédente obsolète */
function changed() {
  if (state.phase === "done") {
    state.phase = "ready";
    $("download").hidden = true;
    say("Modifications en attente : recréez la vidéo.");
  }
  refreshControls();
  draw();
}

/* ---------- Envoi de la vidéo ---------- */

function uploadVideo(file) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    const form = new FormData();
    form.append("file", file);
    xhr.open("POST", "/api/upload");
    xhr.responseType = "json";
    xhr.upload.onprogress = (e) => {
      if (!e.lengthComputable) return;
      $("progress").value = e.loaded / e.total;
      say(e.loaded < e.total
        ? `Envoi : ${Math.round((100 * e.loaded) / e.total)} %`
        : "Préparation de la vidéo par FFmpeg…");
    };
    xhr.onload = () =>
      xhr.status === 200
        ? resolve(xhr.response)
        : reject(new Error(errorText(xhr.response, `Envoi refusé (${xhr.status})`)));
    xhr.onerror = () => reject(new Error("Serveur injoignable. Vérifiez qu'il est lancé."));
    xhr.send(form);
  });
}

function loadImage(src) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("Impossible de charger la première image."));
    img.src = src;
  });
}

fileInput.addEventListener("change", async () => {
  const file = fileInput.files[0];
  if (!file) return;
  const key = `${file.name}|${file.size}|${file.lastModified}`;

  state.phase = "uploading";
  $("download").hidden = true;
  $("warnings").replaceChildren();
  $("progress").value = 0;
  refreshControls();

  try {
    const meta = await uploadVideo(file);
    const image = await loadImage(meta.frame_url);
    // Même fichier renvoyé (après un redémarrage) : on garde les joueurs
    if (key !== state.fileKey) {
      state.players = [];
      state.selected = null;
      state.nextId = 1;
    }
    Object.assign(state, { videoId: meta.video_id, meta, image, fileKey: key, phase: "ready" });
    canvas.width = meta.width;
    canvas.height = meta.height;
    canvas.hidden = false;
    $("help").hidden = false;
    $("empty").hidden = true;
    renderList();
    draw();
    say("Cliquez au centre de chaque tête.");
  } catch (err) {
    state.phase = "idle";
    say(err.message, true);
  }
  fileInput.value = ""; // permet de rechoisir le même fichier
  refreshControls();
});

/* ---------- Dessin ---------- */

const defaultRadius = () => Math.max(8, state.meta.height * 0.025);

function draw() {
  if (!state.image) return;
  ctx.drawImage(state.image, 0, 0, canvas.width, canvas.height);

  // Même géométrie que draw_players() dans backend.py
  for (const p of state.players) {
    ctx.beginPath();
    ctx.ellipse(p.x, p.y + 0.3 * p.radius, 1.3 * p.radius, 1.7 * p.radius, 0, 0, 2 * Math.PI);
    ctx.fillStyle = "#232323";
    ctx.fill();
    if (p.id === state.selected) {
      ctx.lineWidth = Math.max(2, canvas.width / 500);
      ctx.strokeStyle = "#00e5ff";
      ctx.stroke();
    }
  }

  const size = Math.max(12, Math.floor(canvas.height / 45));
  ctx.font = `bold ${size}px sans-serif`;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  for (const p of state.players) {
    const name = p.name.trim() || "?";
    const w = ctx.measureText(name).width + (2 * size) / 3;
    const h = size * 1.6;
    const cy = p.y + 0.3 * p.radius;
    ctx.fillStyle = p.color;
    ctx.fillRect(p.x - w / 2, cy - h / 2, w, h);
    const [r, g, b] = [1, 3, 5].map((i) => parseInt(p.color.slice(i, i + 2), 16));
    ctx.fillStyle = 0.299 * r + 0.587 * g + 0.114 * b > 150 ? "#000" : "#fff";
    ctx.fillText(name, p.x, cy);
  }
}

/* ---------- Liste des joueurs ---------- */

function select(id) {
  state.selected = id;
  for (const li of list.children) {
    li.classList.toggle("selected", Number(li.dataset.id) === id);
  }
  draw();
}

function removePlayer(id) {
  state.players = state.players.filter((p) => p.id !== id);
  if (state.selected === id) state.selected = null;
  renderList();
  changed();
}

function makeInput(type, value, label, onInput) {
  const input = document.createElement("input");
  input.type = type;
  if (type === "range") {
    input.min = 4;
    input.max = Math.round(state.meta.height * 0.15);
    input.step = 1;
  }
  input.value = value;
  input.setAttribute("aria-label", label);
  input.addEventListener("input", () => {
    onInput(input.value);
    changed();
  });
  return input;
}

function renderList() {
  list.replaceChildren();
  for (const p of state.players) {
    const li = document.createElement("li");
    li.dataset.id = p.id;
    li.classList.toggle("selected", p.id === state.selected);
    li.addEventListener("focusin", () => select(p.id));

    const name = makeInput("text", p.name, "Nom du joueur", (v) => (p.name = v));
    name.maxLength = 30;
    const color = makeInput("color", p.color, "Couleur du badge", (v) => (p.color = v));
    const radius = makeInput("range", p.radius, "Taille du masque", (v) => (p.radius = Number(v)));
    radius.title = "Taille du masque";

    const remove = document.createElement("button");
    remove.type = "button";
    remove.textContent = "Retirer";
    remove.addEventListener("click", (e) => {
      e.stopPropagation();
      removePlayer(p.id);
    });

    li.append(color, name, remove, radius);
    list.append(li);
  }
  $("count").textContent = state.players.length;
}

/* ---------- Interaction avec le canvas ---------- */

function toVideoCoords(e) {
  const rect = canvas.getBoundingClientRect();
  const clamp = (v, max) => Math.min(Math.max(v, 0), max - 1);
  return {
    x: clamp(((e.clientX - rect.left) * canvas.width) / rect.width, canvas.width),
    y: clamp(((e.clientY - rect.top) * canvas.height) / rect.height, canvas.height),
  };
}

function playerAt({ x, y }) {
  return [...state.players].reverse().find((p) =>
    ((x - p.x) / (1.3 * p.radius)) ** 2 +
    ((y - p.y - 0.3 * p.radius) / (1.7 * p.radius)) ** 2 <= 1);
}

canvas.addEventListener("pointerdown", (e) => {
  if (!editable() || e.button !== 0) return;
  const point = toVideoCoords(e);
  const hit = playerAt(point);

  if (hit) {
    state.dragging = { id: hit.id, dx: hit.x - point.x, dy: hit.y - point.y };
    canvas.setPointerCapture(e.pointerId);
    select(hit.id);
    return;
  }
  if (state.players.length >= MAX_PLAYERS) {
    say(`Limite de ${MAX_PLAYERS} joueurs atteinte.`, true);
    return;
  }
  const id = state.nextId++;
  state.players.push({
    id,
    name: `Joueur ${id}`,
    color: COLORS[(id - 1) % COLORS.length],
    radius: Math.round(defaultRadius()),
    ...point,
  });
  state.selected = id;
  renderList();
  changed();
});

canvas.addEventListener("pointermove", (e) => {
  if (!state.dragging || !editable()) return;
  const p = state.players.find((q) => q.id === state.dragging.id);
  if (!p) return;
  const point = toVideoCoords(e);
  p.x = Math.min(Math.max(point.x + state.dragging.dx, 0), canvas.width - 1);
  p.y = Math.min(Math.max(point.y + state.dragging.dy, 0), canvas.height - 1);
  changed();
});

for (const type of ["pointerup", "pointercancel"]) {
  canvas.addEventListener(type, () => (state.dragging = false));
}

canvas.addEventListener("keydown", (e) => {
  const p = state.players.find((q) => q.id === state.selected);
  if (!p || !editable()) return;
  const moves = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };
  if (moves[e.key]) {
    const step = e.shiftKey ? 10 : 1;
    p.x = Math.min(Math.max(p.x + moves[e.key][0] * step, 0), canvas.width - 1);
    p.y = Math.min(Math.max(p.y + moves[e.key][1] * step, 0), canvas.height - 1);
    changed();
  } else if (e.key === "Delete" || e.key === "Backspace") {
    removePlayer(p.id);
  } else {
    return;
  }
  e.preventDefault();
});

/* ---------- Traitement et suivi ---------- */

function sessionLost() {
  state.phase = "lost";
  state.videoId = null;
  $("download").hidden = true;
  say("Le serveur a redémarré et a oublié cette vidéo. Choisissez à nouveau " +
      "le même fichier : vos joueurs seront conservés.", true);
  refreshControls();
}

function showWarnings(warnings) {
  $("warnings").replaceChildren(...warnings.map((text) => {
    const li = document.createElement("li");
    li.textContent = text;
    return li;
  }));
}

async function poll(videoId) {
  if (videoId !== state.videoId || state.phase !== "processing") return;
  try {
    const res = await fetch(`/api/status/${videoId}`, { cache: "no-store" });
    if (res.status === 404) return sessionLost();
    if (!res.ok) throw new Error();
    const job = await res.json();
    showWarnings(job.warnings);

    if (job.status === "done") {
      state.phase = "done";
      $("download").href = `/api/download/${videoId}`;
      $("download").hidden = false;
      say(job.warnings.length
        ? "Vidéo créée avec des alertes. Vérifiez-la en entier avant de la partager."
        : "Vidéo prête. Vérifiez les masques avant de la partager.");
      return refreshControls();
    }
    if (job.status === "error") {
      state.phase = "ready";
      say(`Le traitement a échoué : ${job.error}`, true);
      return refreshControls();
    }
    $("progress").value = job.progress;
    say(`Traitement : ${Math.round(job.progress * 100)} %`);
  } catch {
    say("Serveur injoignable, nouvelle tentative…", true);
  }
  setTimeout(() => poll(videoId), 1500);
}

$("process").addEventListener("click", async () => {
  if (state.players.some((p) => !p.name.trim())) {
    say("Donnez un nom à chaque joueur.", true);
    return;
  }
  const videoId = state.videoId;
  const players = state.players.map(({ name, color, x, y, radius }) =>
    ({ name: name.trim(), color, x, y, radius }));

  state.phase = "processing";
  $("download").hidden = true;
  $("progress").value = 0;
  showWarnings([]);
  refreshControls();
  say("Lancement du traitement…");

  try {
    const res = await fetch(`/api/process/${videoId}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ players }),
    });
    if (res.status === 404) return sessionLost();
    if (!res.ok && res.status !== 409) { // 409 : déjà en cours, on suit la tâche
      const data = await res.json().catch(() => null);
      throw new Error(errorText(data, `Erreur ${res.status}`));
    }
    poll(videoId);
  } catch (err) {
    state.phase = "ready";
    say(`Impossible de lancer le traitement : ${err.message}`, true);
    refreshControls();
  }
});

/* Vérifie que le serveur connaît encore la vidéo avant de télécharger */
$("download").addEventListener("click", async (e) => {
  e.preventDefault();
  const url = $("download").href;
  try {
    const res = await fetch(`/api/status/${state.videoId}`, { cache: "no-store" });
    if (res.status === 404) return sessionLost();
    if (!res.ok) throw new Error();
    window.location.assign(url);
  } catch {
    say("Serveur injoignable. Relancez-le puis réessayez.", true);
  }
});
