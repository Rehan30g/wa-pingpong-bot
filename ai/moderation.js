// Moderasi grup: Grad (sebagai admin WA) menghapus spam, obrolan seksual, frasa
// dan stiker yang diblokir. Penyaring otomatis murni kode (tanpa model). Owner dan
// admin grup tidak pernah dihapus.
const fs = require("node:fs");
const path = require("node:path");
const { isLewd } = require("./agent/decency");
const activity = require("./observability/activity");

// Grup yang dimoderasi dan frasa awal hanya dari .env (kosong = tidak ada).
const DEFAULT_GROUPS = "";
const DEFAULT_PHRASES = String(process.env.MODERATION_PHRASES || "").split(",").map((s) => s.trim()).filter(Boolean);
const REPEAT_LIMIT = 4; // pesan/stiker sama ke-4 dalam 1 menit
const FLOOD_LIMIT = 10; // pesan ke-10 dalam 20 detik

const stateFile = () => path.resolve(process.env.MODERATION_FILE || "./data/moderation.json");
const enabled = (chatId) => String(process.env.MODERATION_GROUPS ?? DEFAULT_GROUPS).split(",").map((s) => s.trim()).includes(chatId);

function load() {
  try {
    const raw = JSON.parse(fs.readFileSync(stateFile(), "utf8"));
    return { stickers: raw.stickers || [], audios: raw.audios || [], phrases: raw.phrases || [] };
  } catch {
    return { stickers: [], audios: [], phrases: [...DEFAULT_PHRASES] };
  }
}
function save(state) {
  fs.mkdirSync(path.dirname(stateFile()), { recursive: true });
  fs.writeFileSync(stateFile(), JSON.stringify(state, null, 2));
}

const normalize = (text) => String(text || "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").replace(/(\p{L})\1+/gu, "$1").trim();
const sha = (value) => (value ? Buffer.from(value).toString("base64") : null);

// content = isi pesan yang sudah dibuka pembungkusnya.
function fingerprint(content = {}, text = "") {
  const sticker = content.stickerMessage;
  return { text: String(text || ""), sticker: sha(sticker?.fileSha256), audio: sha(sticker?.embeddedAudio?.fileSha256 || content.audioMessage?.fileSha256) };
}

function violation({ text, sticker, audio }) {
  const state = load();
  if (sticker && state.stickers.includes(sticker)) return "stiker diblokir";
  if (audio && state.audios.includes(audio)) return "audio diblokir";
  const plain = ` ${normalize(text)} `;
  if (state.phrases.some((phrase) => normalize(phrase) && plain.includes(normalize(phrase)))) return "frasa diblokir";
  if (isLewd(text)) return "berbau seksual";
  return null;
}

const traffic = new Map(); // chat|pengirim -> [{at, signature}]
function spam(chatId, sender, mark, at = Date.now()) {
  const key = `${chatId}|${sender}`;
  const list = (traffic.get(key) || []).filter((item) => at - item.at < 60_000);
  const signature = mark.sticker || normalize(mark.text);
  list.push({ at, signature });
  traffic.set(key, list.slice(-30));
  if (signature && list.filter((item) => item.signature === signature).length >= REPEAT_LIMIT) return "spam berulang";
  return list.filter((item) => at - item.at < 20_000).length >= FLOOD_LIMIT ? "spam beruntun" : null;
}

// Sidik pesan terbaru, supaya /blokir bekerja walau isi kutipan tidak terbaca (stiker beraudio).
const recent = new Map();
function note(chatId, id, mark, identities) {
  recent.set(`${chatId}|${id}`, { ...mark, identities });
  if (recent.size > 800) recent.delete(recent.keys().next().value);
}

// Dipasang index.js: getSock(), isProtected(chatId, identities), botIsAdmin(chatId).
let env = null;
const configure = (next) => { env = next; };

async function remove(chatId, key, reason, sock = env?.getSock()) {
  if (!(await env.botIsAdmin(chatId))) {
    console.warn("[MODERASI] Grad bukan admin grup, pesan tidak bisa dihapus");
    return false;
  }
  try {
    await sock.sendMessage(chatId, { delete: key });
  } catch (error) {
    console.warn("[MODERASI] Gagal menghapus:", error.message);
    return false;
  }
  console.log(`[MODERASI] pesan dihapus chat=…${chatId.slice(-8, -5)} alasan=${reason}`);
  activity.record("moderation_delete", { chat: chatId, reason });
  return true;
}

function block(mark) {
  const state = load();
  const added = [];
  if (mark.sticker) { if (!state.stickers.includes(mark.sticker)) state.stickers.push(mark.sticker); added.push("stiker"); }
  if (mark.audio) { if (!state.audios.includes(mark.audio)) state.audios.push(mark.audio); added.push("audionya"); }
  if (!added.length && normalize(mark.text)) { state.phrases.push(mark.text.trim().slice(0, 100)); added.push("teksnya"); }
  save(state);
  return added;
}

// /blokir (reply) | /blokir teks <frasa> | /unblokir (reply | teks <frasa>) | /blokir list
async function command({ chatId, text, quoted, sock, reply }) {
  const match = /^\/(blokir|unblokir)(?:\s+([\s\S]*))?$/i.exec(text.trim());
  if (!match) return false;
  const un = match[1].toLowerCase() === "unblokir";
  const arg = (match[2] || "").trim();
  const state = load();
  if (arg === "list") return reply(`Diblokir: ${state.stickers.length} stiker, ${state.audios.length} audio.\nFrasa: ${state.phrases.join(", ") || "-"}`);
  const phrase = /^teks\s+([\s\S]+)$/i.exec(arg)?.[1].trim();
  if (phrase) {
    if (normalize(phrase).length < 3) return reply("Frasanya terlalu pendek.");
    state.phrases = state.phrases.filter((p) => normalize(p) !== normalize(phrase));
    if (!un) state.phrases.push(phrase.slice(0, 100));
    save(state);
    return reply(un ? `Frasa "${phrase}" dibuka.` : `Frasa "${phrase}" diblokir.`);
  }
  if (!quoted?.id) return reply("Reply pesannya lalu kirim /blokir, atau /blokir teks <frasa>. Lihat daftar: /blokir list");
  const mark = recent.get(`${chatId}|${quoted.id}`) || quoted.mark;
  if (un) {
    state.stickers = state.stickers.filter((s) => s !== mark.sticker);
    state.audios = state.audios.filter((s) => s !== mark.audio);
    state.phrases = state.phrases.filter((p) => normalize(p) !== normalize(mark.text));
    save(state);
    return reply("Sudah dibuka dari daftar blokir.");
  }
  const added = block(mark);
  if (!added.length) return reply("Isi pesan itu tidak terbaca. Minta dikirim sekali lagi, lalu reply dengan /blokir.");
  await remove(chatId, quoted.key, "diblokir lewat perintah", sock);
  return reply(`Diblokir: ${added.join(" + ")}. Kalau muncul lagi langsung kuhapus.`);
}

// true = pesan sudah ditangani (dihapus atau perintah), jangan diproses lagi.
async function handle({ chatId, key, content, text, identities, quoted, sock, isProtected }) {
  if (!env || !enabled(chatId) || key.fromMe) return false;
  const mark = fingerprint(content, text);
  note(chatId, key.id, mark, identities);
  const reply = async (message) => { await sock.sendMessage(chatId, { text: message }); return true; };
  if (/^\/(un)?blokir\b/i.test(text.trim())) {
    if (!isProtected) return true; // member biasa: diam
    return command({ chatId, text, quoted, sock, reply });
  }
  if (isProtected) return false;
  const reason = violation(mark) || spam(chatId, identities[0], mark);
  return reason ? remove(chatId, key, reason, sock) : false;
}

// Isi audio/stiker bersuara baru diketahui setelah ditranskrip.
async function handleTranscript({ chatId, key, transcript, sock, isProtected }) {
  if (!env || !enabled(chatId) || key.fromMe || isProtected) return false;
  const reason = violation({ text: transcript });
  return reason ? remove(chatId, key, `audio ${reason}`, sock) : false;
}

/** Kontrol untuk tool delete_message; null bila moderasi tidak aktif di chat ini. */
function controlFor({ chatId, requesterId, getEntry }) {
  if (!env || !enabled(chatId)) return null;
  return {
    async delete({ entry_id: entryId, blacklist = false }) {
      const entry = getEntry(entryId);
      const key = entry?.message_ref?.key;
      if (!key) return { error: `pesan #${entryId} tidak bisa dihapus (tidak ada di riwayat aktif)` };
      const boss = await env.isProtected(chatId, [requesterId]);
      const mark = recent.get(`${chatId}|${key.id}`) || fingerprint({}, entry.text);
      if (!entry.is_bot) {
        if (await env.isProtected(chatId, [entry.sender_id])) return { error: "pesan owner/admin tidak boleh dihapus" };
        if (!boss && !violation(mark)) return { error: "peminta bukan owner/admin dan pesan itu bukan spam/seksual yang jelas; jangan dihapus" };
      } else if (!boss) return { error: "hanya owner/admin yang boleh menyuruh menghapus pesanmu" };
      if (blacklist && !boss) return { error: "hanya owner/admin yang boleh mem-blacklist" };
      const added = blacklist ? block(mark) : [];
      if (!(await remove(chatId, key, "tool delete_message"))) return { error: "gagal menghapus; pastikan kamu admin grup" };
      return { ok: true, deleted: entryId, ...(blacklist ? { blacklisted: added } : {}) };
    },
  };
}

module.exports = { block, configure, controlFor, enabled, fingerprint, handle, handleTranscript, spam, violation };
