// Riwayat obrolan aktif: tetap dipakai dari RAM (cepat), tapi juga ditulis ke disk supaya
// restart tidak menghapusnya (owner 27 Nov 2026: restart = Grad lupa obrolan barusan).
// Ditulis tertunda (debounce) + atomik (tmp lalu rename), dan sekali lagi sinkron saat
// proses keluar. Yang TIDAK disimpan: data URL gambar/video dan audio mentah (besar);
// penandanya tetap, dan media lama bisa diunduh ulang lewat message_ref.
const fs = require("node:fs");
const path = require("node:path");

const SAVE_DELAY_MS = 1_500;
let timer = null;
let snapshotFn = null;
let exitHookInstalled = false;

// File produksi hanya dipakai proses bot (index.js). Skrip simulasi/benchmark yang memuat
// group-agent tanpa HISTORY_FILE eksplisit tidak membaca atau menimpa riwayat asli.
function isBotProcess() {
  return path.resolve(require.main?.filename || "") === path.resolve(__dirname, "../../index.js");
}

function enabled() {
  if (process.env.AI_HISTORY_PERSIST === "false") return false;
  return Boolean(process.env.HISTORY_FILE) || isBotProcess();
}

function historyFile() {
  return path.resolve(process.env.HISTORY_FILE || "./data/chat-history.json");
}

// Buffer/Uint8Array (mediaKey, thumbnail di pesan WA mentah) → base64, supaya media lama
// tetap bisa diunduh ulang setelah restart.
function replacer(_key, value) {
  if (value && value.type === "Buffer" && Array.isArray(value.data)) return { __b64: Buffer.from(value.data).toString("base64") };
  if (value instanceof Uint8Array) return { __b64: Buffer.from(value).toString("base64") };
  return value;
}

function reviver(_key, value) {
  if (value && typeof value === "object" && typeof value.__b64 === "string" && Object.keys(value).length === 1) return Buffer.from(value.__b64, "base64");
  return value;
}

function slim(entry) {
  const { media, audio, ...rest } = entry;
  return rest;
}

function serialize(histories, sequence) {
  const out = {};
  for (const [key, list] of histories) if (list?.length) out[key] = list.map(slim);
  return JSON.stringify({ version: 1, saved_at: Date.now(), sequence, histories: out }, replacer);
}

function writeNow() {
  if (!enabled() || !snapshotFn) return;
  const { histories, sequence } = snapshotFn();
  const file = historyFile();
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, serialize(histories, sequence), { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch (error) {
    console.warn("[RIWAYAT] gagal disimpan ke disk:", error.message);
  }
}

function flush() {
  if (timer) { clearTimeout(timer); timer = null; }
  writeNow();
}

function scheduleSave() {
  if (!enabled() || !snapshotFn || timer) return;
  timer = setTimeout(() => { timer = null; writeNow(); }, SAVE_DELAY_MS);
  timer.unref?.();
}

/**
 * Dipanggil sekali oleh group-agent. `snapshot` mengembalikan { histories: Map, sequence }.
 * @returns {{ histories: Map<string, object[]>, sequence: number }}
 */
function attach(snapshot) {
  snapshotFn = snapshot;
  if (!exitHookInstalled) {
    exitHookInstalled = true;
    // SIGINT/SIGTERM di index.js berakhir dengan process.exit → event "exit" (sinkron).
    process.on("exit", () => { if (timer) flush(); });
  }
  return load();
}

function load() {
  const histories = new Map();
  let sequence = 0;
  if (!enabled()) return { histories, sequence };
  try {
    const raw = JSON.parse(fs.readFileSync(historyFile(), "utf8"), reviver);
    for (const [key, list] of Object.entries(raw?.histories || {})) {
      if (!Array.isArray(list)) continue;
      const entries = list.filter((item) => item && Number.isFinite(item.entry_id)).map((item) => ({ ...item, media: null, audio: null }));
      if (entries.length) histories.set(key, entries);
      for (const item of entries) sequence = Math.max(sequence, item.entry_id);
    }
    sequence = Math.max(sequence, Number(raw?.sequence) || 0);
    if (histories.size) console.log(`[RIWAYAT] dimuat dari disk: ${histories.size} chat, ${[...histories.values()].reduce((n, l) => n + l.length, 0)} pesan`);
  } catch (error) {
    if (error.code !== "ENOENT") console.warn("[RIWAYAT] file riwayat tidak terbaca, mulai kosong:", error.message);
  }
  return { histories, sequence };
}

module.exports = { attach, flush, historyFile, load, scheduleSave };
