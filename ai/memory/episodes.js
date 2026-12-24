// Ingatan jangka panjang: arsip episode (rombak 21 Des 2026, owner: fokus "ingatan jangka
// panjang").
//
// Memori compact (glm_memory) ditulis ULANG setiap kompaksi, jadi detail obrolan lama
// lama-lama hilang. Setiap kompaksi kini juga menulis satu EPISODE (ringkasan kejadian
// potongan obrolan itu, beserta rentang tanggalnya) yang disimpan permanen per chat. Saat
// membalas, episode yang kata-katanya paling nyambung dengan obrolan terbaru dipilih (tanpa
// panggilan model, tanpa embedding) dan masuk prompt sebagai "ingatan lama"; tool recall
// juga mencarinya. File: data/episodes.jsonl (EPISODES_FILE), chmod 600.
const fs = require("node:fs");
const path = require("node:path");

const MAX_PER_CHAT = 2_000;
const MAX_TEXT = 1_500;

let cache = null; // Map chatId -> [{at, from, to, text, words}]

function episodesFile() {
  return path.resolve(process.env.EPISODES_FILE || "./data/episodes.jsonl");
}

const STOPWORDS = new Set("yang dan di ke dari ini itu aku kamu dia kita kami mereka ada apa ya ga gak nggak tidak bukan udah udh sudah belum aja saja juga lagi bisa mau kalo kalau jadi sama buat untuk dengan karena tapi atau dong deh sih kok nih tuh lah kan pun akan pada oleh dalam soal kayak gitu gini biar terus trus banget bgt yg wkwk grad".split(" "));

function wordsOf(text) {
  return [...new Set(String(text || "").toLowerCase().normalize("NFKD").replace(/[^\p{L}\p{N}\s]/gu, " ").split(/\s+/)
    .map((word) => word.replace(/(.)\1{2,}/g, "$1$1"))
    .filter((word) => word.length >= 3 && !STOPWORDS.has(word) && !/^\d{1,2}$/.test(word)))];
}

function load() {
  if (cache) return cache;
  cache = new Map();
  try {
    const lines = fs.readFileSync(episodesFile(), "utf8").split("\n");
    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        const item = JSON.parse(line);
        if (!item?.chat || !item?.text) continue;
        const list = cache.get(item.chat) || [];
        list.push({ ...item, words: wordsOf(item.text) });
        cache.set(item.chat, list);
      } catch {}
    }
  } catch {}
  return cache;
}

/** Simpan satu episode (dari kompaksi grup/DM). Kosong/terlalu pendek diabaikan. */
function append({ chatId, text, from = null, to = null, at = Date.now() } = {}) {
  const clean = String(text || "").trim().slice(0, MAX_TEXT);
  if (!chatId || clean.length < 20) return null;
  const item = { chat: chatId, at, from, to, text: clean };
  const file = episodesFile();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, `${JSON.stringify(item)}\n`, { mode: 0o600 });
  const list = load().get(chatId) || [];
  list.push({ ...item, words: wordsOf(clean) });
  if (list.length > MAX_PER_CHAT) list.splice(0, list.length - MAX_PER_CHAT);
  load().set(chatId, list);
  return item;
}

function witDate(ms) {
  if (!Number.isFinite(ms)) return "";
  return new Date(ms + 9 * 3_600_000).toISOString().slice(0, 10);
}

function label(item) {
  const from = witDate(item.from);
  const to = witDate(item.to);
  return from && to && from !== to ? `${from} s/d ${to}` : from || to || witDate(item.at);
}

/**
 * Episode yang paling nyambung dengan `query` (kata yang sama, kata jarang lebih berbobot;
 * seri → yang lebih baru). `skipLatest` = jangan ambil episode terbaru (isinya biasanya
 * sudah ada di memori compact).
 */
function search({ chatId, query, limit = 3, skipLatest = 1, minScore = 2 } = {}) {
  const list = load().get(chatId) || [];
  const pool = skipLatest ? list.slice(0, Math.max(0, list.length - skipLatest)) : list;
  const queryWords = wordsOf(query);
  if (!pool.length || !queryWords.length) return [];
  const df = new Map();
  for (const item of pool) for (const word of item.words) df.set(word, (df.get(word) || 0) + 1);
  const scored = [];
  for (const [index, item] of pool.entries()) {
    const set = new Set(item.words);
    let score = 0;
    for (const word of queryWords) if (set.has(word)) score += 1 + Math.log(pool.length / (df.get(word) || 1));
    if (score >= minScore) scored.push({ item, score, index });
  }
  scored.sort((a, b) => b.score - a.score || b.index - a.index);
  return scored.slice(0, limit).map(({ item, score }) => ({ when: label(item), text: item.text, score: Number(score.toFixed(2)) }));
}

/** Baris prompt "ingatan lama" untuk balasan (kosong bila tidak ada yang nyambung). */
function promptBlock({ chatId, query, limit = 3 } = {}) {
  const found = search({ chatId, query, limit });
  if (!found.length) return "";
  return `Ingatan lama yang mungkin nyambung (dari arsip obrolan; pakai hanya kalau relevan, sebut waktunya dengan wajar):\n${found.map((item) => `[${item.when}] ${item.text}`).join("\n")}`;
}

/** /reset: hapus semua episode satu chat, dari memori dan dari file. */
function deleteChat(chatId) {
  const key = String(chatId || "").replace(/#side$/, "");
  if (!load().get(key)?.length) return 0;
  const removed = load().get(key).length;
  const lines = fs.readFileSync(episodesFile(), "utf8").split("\n").filter((line) => { try { return JSON.parse(line).chat !== key; } catch { return false; } });
  fs.writeFileSync(`${episodesFile()}.tmp`, lines.length ? `${lines.join("\n")}\n` : "", { mode: 0o600 });
  fs.renameSync(`${episodesFile()}.tmp`, episodesFile());
  load().delete(key);
  return removed;
}

function count(chatId) {
  return (load().get(chatId) || []).length;
}

function _reset() {
  cache = null;
}

module.exports = { append, count, deleteChat, promptBlock, search, wordsOf, _reset };
