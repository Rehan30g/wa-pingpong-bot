// Status Grad di "tag anggota" grup (29 Nov 2026, owner: ide 1). Uji HP owner: ganti tag
// tampil langsung di SEMUA bubble Grad (termasuk yang lama) dan TIDAK memunculkan pesan sistem,
// jadi tag jadi tanda singkat "sedang sibuk" saat tugas panjang ("AI (sibuk)"), lalu kembali
// ke tag dasar ("AI"). Status mode diam ("Diam sampai …") sempat dibuat lalu dibatalkan owner.
// Setiap ganti tag = pesan terenkripsi ke semua perangkat member → dibatasi paling cepat
// TAG_STATUS_MIN_INTERVAL_MS per grup; perubahan di antaranya digabung (yang terakhir menang).
const fs = require("node:fs");
const path = require("node:path");
const memberTag = require("./member-tag");

const DEFAULT_BASE = "AI";
const groups = new Map(); // groupId → { layers: Map, current, lastSentAt, timer }
let getSock = () => null;
let saved = null; // { base: {gid: label}, dirty: {gid: true} }

function envNumber(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  return Number.isFinite(value) ? value : fallback;
}
const minIntervalMs = () => Math.max(0, envNumber("TAG_STATUS_MIN_INTERVAL_MS", 8_000));
const thinkAfterMs = () => Math.max(0, envNumber("TAG_STATUS_THINK_AFTER_MS", 20_000));
const stateFile = () => process.env.TAG_STATUS_FILE || path.join(process.cwd(), "data", "tag-status.json");

function load() {
  if (saved) return saved;
  try {
    const parsed = JSON.parse(fs.readFileSync(stateFile(), "utf8"));
    saved = { base: parsed.base || {}, dirty: parsed.dirty || {} };
  } catch {
    saved = { base: {}, dirty: {} };
  }
  return saved;
}

function persist() {
  try {
    fs.mkdirSync(path.dirname(stateFile()), { recursive: true });
    const tmp = `${stateFile()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(load()), { mode: 0o600 });
    fs.renameSync(tmp, stateFile());
  } catch (error) {
    console.warn("[TAG] gagal simpan status:", error.message);
  }
}

function enabled(groupId) {
  if (!String(groupId || "").endsWith("@g.us")) return false;
  try {
    return require("./features").enabledSet(groupId).has("tag_status");
  } catch {
    return false;
  }
}

function baseLabel(groupId) {
  const value = load().base[groupId];
  return value === undefined ? DEFAULT_BASE : value;
}

function groupState(groupId) {
  if (!groups.has(groupId)) groups.set(groupId, { layers: new Map(), current: baseLabel(groupId), lastSentAt: 0, timer: null });
  return groups.get(groupId);
}

// Owner 22 Des: tag lebih rinci dan jujur soal subagent. Tetap TANPA nama peminta atau isi
// tugas (keputusan 29 Nov). Yang paling butuh diketahui orang menang.
const STATES = {
  answer: { rank: 6, word: () => "nunggu jawabanmu" },
  typing: { rank: 5, word: () => "nunggu kamu ngetik" },
  check: { rank: 4, word: () => "memeriksa" },
  subagent: { rank: 3, word: (count) => (count > 1 ? `${count} subagent kerja` : "subagent kerja") },
  work: { rank: 2, word: () => "bekerja" },
  busy: { rank: 1, word: () => "sibuk" },
  queued: { rank: 0, word: () => "antre" },
};

function desiredLabel(groupId) {
  const states = [...groupState(groupId).layers.values()];
  if (!states.length) return baseLabel(groupId);
  const top = states.reduce((best, name) => (STATES[name].rank > STATES[best].rank ? name : best));
  return withBase(groupId, STATES[top].word(states.filter((name) => name === top).length));
}

function schedule(groupId) {
  const state = groupState(groupId);
  if (state.timer) return;
  if (desiredLabel(groupId) === state.current) return;
  const wait = Math.max(0, state.lastSentAt + minIntervalMs() - Date.now());
  state.timer = setTimeout(() => flush(groupId), wait);
  state.timer.unref?.();
}

async function flush(groupId) {
  const state = groupState(groupId);
  state.timer = null;
  const label = desiredLabel(groupId);
  if (label === state.current) return;
  const sock = getSock();
  if (!sock?.relayMessage) return;
  state.lastSentAt = Date.now();
  try {
    await memberTag.sendMemberLabel(sock, groupId, label);
    state.current = label;
    const data = load();
    if (label === baseLabel(groupId)) delete data.dirty[groupId];
    else data.dirty[groupId] = true;
    persist();
  } catch (error) {
    console.warn("[TAG] status gagal dikirim:", error.message);
  }
  schedule(groupId);
}

/** name = kunci STATES, null = selesai. */
function setLayer(groupId, key, name) {
  if (!enabled(groupId)) return;
  const state = groupState(groupId);
  if (name && STATES[name]) {
    state.layers.set(key, name);
  } else {
    state.layers.delete(key);
  }
  schedule(groupId);
}

function withBase(groupId, word) {
  const base = baseLabel(groupId);
  const full = base ? `${base} (${word})` : word;
  return [...full].length <= memberTag.MAX_CHARS ? full : word;
}

// Tool yang biasanya makan waktu → tag langsung "bekerja". Tool instan (react, memori, jadwal)
// tidak mengubah tag; tugas tanpa tool tetap "sibuk" bila lewat TAG_STATUS_THINK_AFTER_MS.
const SLOW_TOOLS = new Set([
  "web_search", "web_fetch", "read_document", "media_edit", "watch_video", "listen_audio",
  "get_chat_media", "summarize_history", "save_sticker", "run_python",
]);
const isSlowTool = (call = {}) => SLOW_TOOLS.has(call.name);

// Pengendali status satu agent loop (dipasang group-agent untuk grup).
let taskSeq = 0;
function forTask(groupId) {
  if (!enabled(groupId)) return null;
  const key = `task:${++taskSeq}`;
  let ended = false;
  let thinkTimer = setTimeout(() => { if (!ended) setLayer(groupId, key, "busy"); }, thinkAfterMs());
  thinkTimer.unref?.();
  return {
    tool(call) {
      if (ended || !isSlowTool(call)) return;
      clearTimeout(thinkTimer);
      setLayer(groupId, key, "work");
    },
    done() {
      if (ended) return;
      ended = true;
      clearTimeout(thinkTimer);
      thinkTimer = null;
      setLayer(groupId, key, null);
    },
  };
}

// Owner mengubah tag lewat /debug tag(live): itu jadi tag dasar grup itu.
function noteManual(groupId, label) {
  const data = load();
  data.base[groupId] = label;
  delete data.dirty[groupId];
  persist();
  const state = groupState(groupId);
  state.current = label;
  state.lastSentAt = Date.now();
}

// Setelah restart: tag yang tertinggal di status tugas/diam dikembalikan ke tag dasar.
function restoreAfterRestart() {
  for (const groupId of Object.keys(load().dirty)) {
    const state = groupState(groupId);
    state.current = null; // tidak diketahui → paksa kirim tag dasar
    schedule(groupId);
  }
}

function setSocket(fn) {
  getSock = typeof fn === "function" ? fn : () => null;
}

function reset() {
  for (const state of groups.values()) {
    clearTimeout(state.timer);
  }
  groups.clear();
  saved = null;
  taskSeq = 0;
}

module.exports = { DEFAULT_BASE, STATES, baseLabel, desiredLabel, forTask, isSlowTool, noteManual, reset, restoreAfterRestart, setLayer, setSocket };
