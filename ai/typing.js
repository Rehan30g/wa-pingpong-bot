// Status "sedang mengetik…" orang lain (28 Nov, owner): Grad menahan balasan selama
// orang yang pesannya sedang ditampung masih mengetik lanjutan. Orang lain yang
// mengetik di chat yang sama TIDAK ditunggu — bisa jadi dia membalas orang lain.
// Hanya timing: tidak ada panggilan model, tidak disimpan ke disk.

// Owner 28 Nov "percepat tunggu selesai mengetik": log menunjukkan tahan 2,5–9 dtk per pesan.
// Status mengetik dianggap basi lebih cepat dan jeda setelah berhenti dipersingkat.
const COMPOSING_TTL_MS = 6_000; // tanpa "composing" baru selama ini = dianggap sudah berhenti
const AFTER_PAUSE_GRACE_MS = 600; // "paused" datang tepat sebelum pesan terkirim

const states = new Map(); // `${chat}|${jid}` → { typing, at }
let subscribe = null;
const subscribedAt = new Map();

function bare(jid = "") {
  const value = String(jid || "");
  const at = value.indexOf("@");
  if (at < 0) return value;
  return `${value.slice(0, at).split(":")[0]}${value.slice(at)}`;
}

function envNumber(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  return Number.isFinite(value) ? value : fallback;
}

function enabled() {
  return !/^(0|false|off|no)$/i.test(String(process.env.AI_TYPING_WAIT || "true"));
}

// Batas total menunggu sejak pesan pertama yang ditampung (orang mengetik lalu batal).
function maxWaitMs() {
  return Math.max(0, envNumber("AI_TYPING_MAX_MS", 10_000));
}

// Dari event Baileys `presence.update`: { id: chat, presences: { jid: { lastKnownPresence } } }.
function notePresence({ id, presences } = {}, now = Date.now()) {
  if (!id || !presences) return;
  const chat = bare(id);
  for (const [jid, info] of Object.entries(presences)) {
    const state = info?.lastKnownPresence;
    const typing = state === "composing" || state === "recording";
    states.set(`${chat}|${bare(jid)}`, { typing, at: now });
    reportDebug(chat, bare(jid), state, now);
  }
}

// /debug ngetik (owner): kirim perubahan status mengetik owner di chat itu secara realtime.
// Hanya status orang yang menyalakannya (bukan member lain), mati sendiri setelah 30 menit.
const DEBUG_TTL_MS = 30 * 60_000;
const debugSessions = new Map(); // chat bare → { jids:Set, send, last, until }
const DEBUG_TEXT = {
  composing: "⌨️ kamu sedang mengetik",
  recording: "🎙️ kamu sedang merekam voice note",
  paused: "✋ kamu berhenti mengetik",
  available: "🟢 online (tidak mengetik)",
  unavailable: "⚪ offline",
};

function reportDebug(chat, jid, state, now) {
  const session = debugSessions.get(chat);
  if (!session || !session.jids.has(jid)) return;
  if (now > session.until) {
    debugSessions.delete(chat);
    Promise.resolve(session.send("🔧 debug ngetik mati otomatis (30 menit).")).catch(() => {});
    return;
  }
  if (session.last === state) return;
  session.last = state;
  const clock = new Date(now + 9 * 3_600_000).toISOString().slice(11, 19);
  Promise.resolve(session.send(`${DEBUG_TEXT[state] || `status: ${state}`} · ${clock}`)).catch(() => {});
}

function startDebug(chatId, jids, send) {
  const chat = bare(chatId);
  const all = new Set(jids.map(bare));
  if (!chat.endsWith("@g.us")) all.add(chat);
  debugSessions.set(chat, { jids: all, send, last: null, until: Date.now() + DEBUG_TTL_MS });
  subscribedAt.delete(chat);
  watchChat(chatId);
}

function stopDebug(chatId) {
  return debugSessions.delete(bare(chatId));
}

// Semua bentuk JID pengirim pesan (LID/PN) — event presence bisa memakai salah satunya.
function actorJids(message, chatId) {
  const key = message?.key || {};
  const isGroup = String(chatId || key.remoteJid || "").endsWith("@g.us");
  const list = isGroup
    ? [key.participant, key.participantPn, key.participantAlt, key.senderPn, key.senderAlt]
    : [key.remoteJid, key.senderPn, key.senderAlt, key.remoteJidAlt, chatId];
  return [...new Set(list.filter(Boolean).map(bare))];
}

// Apakah salah satu orang yang ditunggu masih mengetik (atau baru saja berhenti)?
function isAnyTyping(chatId, jids = [], now = Date.now()) {
  const chats = new Set([bare(chatId)]);
  for (const jid of jids) if (!String(chatId).endsWith("@g.us")) chats.add(bare(jid));
  for (const chat of chats) {
    for (const jid of jids) {
      const state = states.get(`${chat}|${bare(jid)}`);
      if (!state) continue;
      if (state.typing && now - state.at < COMPOSING_TTL_MS) return true;
      if (!state.typing && now - state.at < AFTER_PAUSE_GRACE_MS) return true;
    }
  }
  return false;
}

// Debounce selesai: tunggu lagi selama orang yang ditunggu masih mengetik.
// `ready` dipanggil sekali; mengembalikan fungsi batal.
// onHold(true/false): dipanggil saat mulai/berhenti menahan (dipakai tag "nunggu kamu ngetik").
function holdWhileTyping({ chatId, jids, firstAt, label = "", onHold = null }, ready) {
  if (!enabled() || !jids?.length) { ready(); return () => {}; }
  let timer = null;
  let heldSince = 0;
  const check = () => {
    const now = Date.now();
    if (now - firstAt < maxWaitMs() && isAnyTyping(chatId, jids, now)) {
      if (!heldSince) { heldSince = now; onHold?.(true); }
      timer = setTimeout(check, 300);
      return;
    }
    if (heldSince) console.log(`[MENGETIK] menunggu ${label || "pengirim"} selesai mengetik ${now - heldSince}ms`);
    if (heldSince) onHold?.(false);
    ready();
  };
  check();
  return () => {
    clearTimeout(timer);
    if (heldSince) onHold?.(false);
  };
}

// WA hanya mengirim status mengetik untuk chat yang di-"subscribe"; diulang paling cepat tiap 10 menit.
function setSubscriber(fn) {
  subscribe = fn;
}

function watchChat(chatId) {
  if (!subscribe || !chatId || (!enabled() && !debugSessions.has(bare(chatId)))) return;
  const key = bare(chatId);
  const last = subscribedAt.get(key) || 0;
  if (Date.now() - last < 10 * 60_000) return;
  subscribedAt.set(key, Date.now());
  Promise.resolve().then(() => subscribe(chatId)).catch(() => {});
}

function reset() {
  states.clear();
  debugSessions.clear();
  subscribedAt.clear();
}

module.exports = { actorJids, bare, holdWhileTyping, startDebug, stopDebug, isAnyTyping, maxWaitMs, notePresence, reset, setSubscriber, watchChat };
