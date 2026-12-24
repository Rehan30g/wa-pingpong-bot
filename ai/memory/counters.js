// Penghitung kebiasaan (24 Des 2026, permintaan owner): "berapa kali si X menanyakan Y".
// Dihitung kode dari setiap pesan yang masuk riwayat, bukan oleh model, jadi angkanya pasti.
// Siapa & apa yang dihitung ada di data/counters.json (COUNTERS_FILE), tidak di kode:
//   [{ id, chat, sender_id, name, label, patterns: ["regex"], count, since, last_at, seen: [id pesan] }]
const fs = require("node:fs");
const path = require("node:path");

let cache = null;
let loadedFrom = null;

function file() {
  if (process.env.COUNTERS_FILE) return path.resolve(process.env.COUNTERS_FILE);
  const isBot = path.resolve(require.main?.filename || "") === path.resolve(__dirname, "../../index.js");
  return isBot ? path.resolve("./data/counters.json") : null;
}
function load() {
  const source = file();
  if (cache && loadedFrom === source) return cache;
  loadedFrom = source;
  cache = [];
  try { if (source) cache = JSON.parse(fs.readFileSync(source, "utf8")); } catch (error) { if (error.code !== "ENOENT") console.warn("[HITUNG] counters.json tidak terbaca:", error.message); }
  return cache;
}
function save() {
  const target = file();
  if (!target) return;
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(`${target}.tmp`, JSON.stringify(cache, null, 2), { mode: 0o600 });
  fs.renameSync(`${target}.tmp`, target);
}

const matches = (counter, text) => counter.patterns.some((pattern) => new RegExp(pattern, "iu").test(text));

/** Dipanggil untuk tiap entri riwayat. Tidak pernah melempar error. */
function note(chat, entry) {
  try {
    // Baris catatan "[mengedit pesan …]" dan sejenisnya bukan pertanyaan baru.
    if (entry.is_bot || /^\[/.test(entry.text)) return null;
    const hit = load().find((counter) => counter.chat === chat && counter.sender_id === entry.sender_id && matches(counter, entry.text));
    if (!hit) return null;
    const id = entry.message_key?.id;
    if (id && hit.seen?.includes(id)) return null;
    hit.count += 1;
    hit.last_at = entry.at;
    if (id) hit.seen = [...(hit.seen || []), id].slice(-50);
    save();
    console.log(`[HITUNG] ${hit.id}: ${hit.count}`);
    return hit;
  } catch (error) {
    console.warn("[HITUNG] gagal:", String(error.message).slice(0, 100));
    return null;
  }
}

const wit = (at) => { const text = new Date(at + 9 * 3_600_000).toISOString(); return `${text.slice(8, 10)}/${text.slice(5, 7)} ${text.slice(11, 16)}`; };
/** Untuk ekor prompt chat itu saja. */
function promptNote(chat) {
  const list = load().filter((counter) => counter.chat === String(chat).replace(/#side$/, ""));
  if (!list.length) return "";
  return `HITUNGAN PASTI (dihitung sistem; pakai angka ini, jangan menghitung sendiri):\n${list.map((counter) => `- ${counter.name} ${counter.label}: ${counter.count} kali sejak ${wit(counter.since).slice(0, 5)}${counter.last_at ? `, terakhir ${wit(counter.last_at)}` : ""}`).join("\n")}\nSebut kalau ada yang bertanya, atau kalau orangnya melakukannya lagi ke kamu (boleh santai, mis. 'ini yang ke-5'). Selain itu jangan diungkit.`;
}

function reset() { cache = null; }

module.exports = { load, matches, note, promptNote, reset };
