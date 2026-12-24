// Laci percakapan (22 Des 2026, owner: "agar dia bisa cari, bukan sekadar mengandalkan
// ingatan"). Semua pesan yang masuk riwayat ikut ditulis ke arsip per bulan:
//   data/archive/2026-12.jsonl  = sumber data (append-only, hemat di backup git)
//   data/archive/index.db       = indeks pencarian FTS5, dibangun ulang dari JSONL bila hilang
// Isolasi: setiap pencarian WAJIB menyebut satu chat; DM tidak pernah terbaca dari grup.
// Pesan yang ditarik pengirimnya dan chat yang di-/reset ikut dihapus dari sini.
const fs = require("node:fs");
const path = require("node:path");

const MAX_TEXT = 4_000;
let db = null;
let dbDir = null;

function dir() {
  if (process.env.ARCHIVE_DIR) return path.resolve(process.env.ARCHIVE_DIR);
  // Seperti history-store: arsip produksi hanya disentuh proses bot.
  const isBot = path.resolve(require.main?.filename || "") === path.resolve(__dirname, "../../index.js");
  return isBot ? path.resolve("./data/archive") : null;
}
const enabled = () => process.env.ARCHIVE_ENABLED !== "false" && Boolean(dir());
const retentionDays = () => Math.max(1, Number(process.env.ARCHIVE_RETENTION_DAYS) || 365);
const witDate = (at) => new Date(at + 9 * 3_600_000).toISOString();
const baseChat = (key) => String(key || "").replace(/#side$/, "");

function open() {
  if (!enabled()) return null;
  const root = dir();
  if (db && dbDir === root) return db;
  // Peringatan "SQLite is experimental" tidak perlu memenuhi journal.
  const { DatabaseSync } = require("node:sqlite");
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  const file = path.join(root, "index.db");
  const connect = () => {
    const handle = new DatabaseSync(file);
    handle.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;
      CREATE TABLE IF NOT EXISTS messages (id INTEGER PRIMARY KEY, chat TEXT NOT NULL, at INTEGER NOT NULL, sender TEXT, sender_id TEXT, is_bot INTEGER, wa_id TEXT, text TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS messages_chat ON messages(chat, at);
      CREATE INDEX IF NOT EXISTS messages_wa ON messages(chat, wa_id);
      CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(text, content='messages', content_rowid='id', tokenize='unicode61 remove_diacritics 2');
      CREATE TRIGGER IF NOT EXISTS messages_ai AFTER INSERT ON messages BEGIN INSERT INTO messages_fts(rowid, text) VALUES (new.id, new.text); END;
      CREATE TRIGGER IF NOT EXISTS messages_ad AFTER DELETE ON messages BEGIN INSERT INTO messages_fts(messages_fts, rowid, text) VALUES ('delete', old.id, old.text); END;`);
    return handle;
  };
  let next;
  try {
    next = connect();
  } catch (error) {
    console.warn("[ARSIP] indeks rusak, dibangun ulang:", String(error.message).slice(0, 100));
    for (const suffix of ["", "-wal", "-shm"]) fs.rmSync(file + suffix, { force: true });
    next = connect();
  }
  fs.chmodSync(file, 0o600);
  db = next;
  dbDir = root;
  if (!db.prepare("SELECT 1 FROM messages LIMIT 1").get()) rebuild();
  purge();
  return db;
}

const monthFiles = () => fs.readdirSync(dir()).filter((name) => /^\d{4}-\d{2}\.jsonl$/.test(name)).sort();
function readLines(name) {
  return fs.readFileSync(path.join(dir(), name), "utf8").split("\n").filter(Boolean).map((line) => { try { return JSON.parse(line); } catch { return null; } }).filter((row) => row?.c && row?.x);
}
const insertRow = (row) => db.prepare("INSERT INTO messages (chat, at, sender, sender_id, is_bot, wa_id, text) VALUES (?, ?, ?, ?, ?, ?, ?)").run(row.c, row.t, row.n || "", row.s || "", row.b ? 1 : 0, row.i || null, row.x);

function transaction(work) {
  db.exec("BEGIN");
  try { work(); db.exec("COMMIT"); } catch (error) { db.exec("ROLLBACK"); throw error; }
}
function rebuild() {
  transaction(() => { for (const name of monthFiles()) for (const row of readLines(name)) insertRow(row); });
}

/** Catat satu entri riwayat. Tidak pernah melempar error: arsip gagal ≠ Grad berhenti membalas. */
function add(historyKey, entry) {
  try {
    if (!entry?.text || !open()) return;
    const row = { c: baseChat(historyKey), t: entry.at, n: entry.sender, s: entry.sender_id, ...(entry.is_bot ? { b: 1 } : {}), ...(entry.message_key?.id ? { i: entry.message_key.id } : {}), x: String(entry.text).slice(0, MAX_TEXT) };
    fs.appendFileSync(path.join(dir(), `${witDate(row.t).slice(0, 7)}.jsonl`), `${JSON.stringify(row)}\n`, { mode: 0o600 });
    insertRow(row);
  } catch (error) {
    console.warn("[ARSIP] gagal mencatat:", String(error.message).slice(0, 120));
  }
}

function dayStart(value) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(value || "").trim());
  return match ? Date.UTC(+match[1], +match[2] - 1, +match[3]) - 9 * 3_600_000 : null;
}
const STOP = new Set("yang dan di ke dari itu ini ya aku kamu dia apa ada untuk buat dengan kah sih dong deh lah nya kapan siapa".split(" "));
function ftsQuery(text, joiner) {
  const words = [...new Set(String(text || "").toLowerCase().match(/[\p{L}\p{N}]+/gu) || [])];
  const useful = words.filter((word) => word.length > 1 && !STOP.has(word));
  return (useful.length ? useful : words).slice(0, 12).map((word) => `"${word}"${word.length > 3 ? "*" : ""}`).join(joiner);
}

const show = (row) => ({ id: row.id, when: `${witDate(row.at).slice(0, 10)} ${witDate(row.at).slice(11, 16)}`, from: row.is_bot ? `${row.sender} (kamu)` : row.sender, text: row.text.length > 500 ? `${row.text.slice(0, 500)}…` : row.text });

/**
 * Cari di SATU chat. Semua kata harus ada; tidak ketemu → salah satu kata.
 * @param {{chat, query?, person?, from?, to?, around?, limit?, before?}} options tanggal YYYY-MM-DD WIT;
 *        before = abaikan pesan yang masih terlihat di riwayat aktif.
 */
function search({ chat, query = "", person = "", from = "", to = "", around = null, limit = 12, before = null } = {}) {
  if (!chat || !open()) return { error: "arsip percakapan tidak aktif" };
  const key = baseChat(chat);
  if (Number.isInteger(around)) {
    const center = db.prepare("SELECT * FROM messages WHERE id = ? AND chat = ?").get(around, key);
    if (!center) return { error: "pesan dengan id itu tidak ada di arsip chat ini" };
    const older = db.prepare("SELECT * FROM messages WHERE chat = ? AND (at < ? OR (at = ? AND id <= ?)) ORDER BY at DESC, id DESC LIMIT 11").all(key, center.at, center.at, center.id).reverse();
    const newer = db.prepare("SELECT * FROM messages WHERE chat = ? AND (at > ? OR (at = ? AND id > ?)) ORDER BY at, id LIMIT 10").all(key, center.at, center.at, center.id);
    return { messages: [...older, ...newer].map(show) };
  }
  const where = ["m.chat = ?"];
  const args = [key];
  if (person) { where.push("(m.sender LIKE ? ESCAPE '\\' OR m.sender_id LIKE ? ESCAPE '\\')"); const like = `%${String(person).replace(/[\\%_]/g, "\\$&")}%`; args.push(like, like); }
  if (dayStart(from) != null) { where.push("m.at >= ?"); args.push(dayStart(from)); }
  if (dayStart(to) != null) { where.push("m.at < ?"); args.push(dayStart(to) + 86_400_000); }
  if (before) { where.push("m.at < ?"); args.push(before); }
  const max = Math.max(1, Math.min(30, limit));
  let rows = [];
  let note;
  if (ftsQuery(query, " ")) {
    const sql = `SELECT m.* FROM messages_fts f JOIN messages m ON m.id = f.rowid WHERE messages_fts MATCH ? AND ${where.join(" AND ")} ORDER BY bm25(messages_fts), m.at DESC LIMIT ${max}`;
    rows = db.prepare(sql).all(ftsQuery(query, " "), ...args);
    // Sedikit yang memuat semua kata → lengkapi dengan yang memuat sebagian. Berhenti di satu
    // hasil pernah membuat Grad yakin "dia tidak pernah bilang" padahal pesannya ada (uji 22 Des).
    if (rows.length < Math.min(5, max)) {
      const exact = rows.length;
      const seen = new Set(rows.map((row) => row.id));
      const partial = db.prepare(sql).all(ftsQuery(query, " OR "), ...args).filter((row) => !seen.has(row.id)).slice(0, Math.min(8, max) - exact);
      rows.push(...partial);
      if (partial.length) note = exact ? `${exact} pesan memuat semua kata, sisanya memuat sebagian` : "tidak ada pesan yang memuat semua kata; ini yang memuat sebagian";
    }
  } else {
    rows = db.prepare(`SELECT m.* FROM messages m WHERE ${where.join(" AND ")} ORDER BY m.at DESC, m.id DESC LIMIT ${max}`).all(...args);
  }
  rows.sort((a, b) => a.at - b.at || a.id - b.id);
  const first = db.prepare("SELECT MIN(at) AS at FROM messages WHERE chat = ?").get(key)?.at;
  return { messages: rows.map(show), ...(note ? { note } : {}), ...(rows.length ? {} : { note: "tidak ditemukan" }), archive_starts: first ? witDate(first).slice(0, 10) : null };
}

/** Hapus dari indeks DAN dari JSONL (ditulis ulang per berkas). */
function removeWhere(matches, sqlWhere, args) {
  if (!open()) return 0;
  const { changes } = db.prepare(`DELETE FROM messages WHERE ${sqlWhere}`).run(...args);
  if (!changes) return 0;
  for (const name of monthFiles()) {
    const rows = readLines(name);
    const kept = rows.filter((row) => !matches(row));
    if (kept.length === rows.length) continue;
    const file = path.join(dir(), name);
    if (!kept.length) { fs.rmSync(file); continue; }
    fs.writeFileSync(`${file}.tmp`, `${kept.map((row) => JSON.stringify(row)).join("\n")}\n`, { mode: 0o600 });
    fs.renameSync(`${file}.tmp`, file);
  }
  return Number(changes);
}
function deleteChat(chat) {
  const key = baseChat(chat);
  return removeWhere((row) => row.c === key, "chat = ?", [key]);
}
function deleteMessage(chat, waId) {
  if (!waId) return 0;
  const key = baseChat(chat);
  return removeWhere((row) => row.c === key && row.i === waId, "chat = ? AND wa_id = ?", [key, waId]);
}
function purge(now = Date.now()) {
  const cutoff = now - retentionDays() * 86_400_000;
  return removeWhere((row) => row.t < cutoff, "at < ?", [cutoff]);
}

function reset() {
  try { db?.close(); } catch {}
  db = null;
  dbDir = null;
}

module.exports = { add, deleteChat, deleteMessage, enabled, purge, reset, search };
