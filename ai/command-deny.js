// Penolakan command khusus owner/admin (23 Des 2026, owner: "dipakai bahan spam mulu").
// Di grup: cukup reaction ⛔, tanpa pesan. Penjelasannya dikirim ke DM orang itu, paling sering
// sekali per jam, dan hanya bila Grad memang boleh DM dia (pernah ngobrol di grup aktif, tidak
// menolak DM). Mengulang command terus → setelah beberapa kali tidak ditanggapi sama sekali.
const memoryStore = require("./memory-store");

const DM_EVERY_MS = 60 * 60_000;
const REACT_WINDOW_MS = 10 * 60_000;
const REACT_MAX = 5;
const lastDm = new Map(); // nomor → waktu
const reacts = new Map(); // chat|pengirim → [waktu]

/** @returns {Promise<string>} yang dilakukan (untuk log & tes) */
async function denyCommand({ sock, jid, isGroup, key, senderId, phoneVerified = false, text, now = Date.now() }) {
  if (!isGroup) {
    await sock.sendMessage(jid, { text });
    return "dibalas";
  }
  const who = `${jid}|${senderId}`;
  const recent = (reacts.get(who) || []).filter((at) => now - at < REACT_WINDOW_MS);
  if (recent.length >= REACT_MAX) return "diabaikan";
  reacts.set(who, [...recent, now]);
  if (reacts.size > 1_000) reacts.delete(reacts.keys().next().value);
  await sock.sendMessage(jid, { react: { text: "⛔", key } });

  const phone = phoneVerified ? memoryStore.normalizePhone(senderId) : "";
  if (!/^\d{8,15}$/.test(phone) || !memoryStore.canDirectMessage(phone) || memoryStore.getDmMemory(phone).opt_out) return "react";
  if (now - (lastDm.get(phone) || 0) < DM_EVERY_MS) return "react";
  lastDm.set(phone, now);
  if (lastDm.size > 1_000) lastDm.delete(lastDm.keys().next().value);
  try {
    await sock.sendMessage(`${phone}@s.whatsapp.net`, { text });
    return "react+dm";
  } catch (error) {
    console.warn("[COMMAND] penolakan lewat DM gagal:", String(error.message).slice(0, 120));
    return "react";
  }
}

function reset() { lastDm.clear(); reacts.clear(); }

module.exports = { denyCommand, reset };
