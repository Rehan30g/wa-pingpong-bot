// "Tag anggota" grup WhatsApp milik Grad sendiri (29 Nov 2026, owner): fitur WA per grup,
// terlihat semua anggota. Baileys 6.7 belum punya fungsinya; bentuk pesan mengikuti
// updateMemberLabel Baileys 7.0.0-rc14 (protocolMessage GROUP_MEMBER_LABEL_CHANGE + node meta).
const { proto } = require("@whiskeysockets/baileys");

const MAX_CHARS = 30;
const CLEAR_WORDS = /^(hapus|off|kosong)$/i;
// Uji HP owner 29 Nov: server menerima apa saja, tapi tag berisi emoji atau "·" tidak tampil;
// huruf, angka, spasi, dan tanda baca ASCII (_ ( ) dll) tampil.
const SUPPORTED_CHAR = /^[\p{L}\p{N}\p{M} !-/:-@[-`{-~]$/u;

// → { label } (label "" = hapus) atau { error } berisi teks siap kirim.
function validateLabel(raw) {
  const value = String(raw || "").trim();
  if (CLEAR_WORDS.test(value)) return { label: "" };
  if (!value) return { error: "teks tag kosong" };
  const unsupported = [...new Set([...value].filter((ch) => !SUPPORTED_CHAR.test(ch)))];
  if (unsupported.length) {
    return { error: `karakter ${unsupported.map((ch) => `"${ch}"`).join(" ")} tidak tampil di tag WA. Pakai huruf, angka, spasi, dan tanda baca biasa seperti _ ( ) - . , ! ?` };
  }
  // Ditolak dengan jumlahnya, bukan dipotong diam-diam di tengah kata.
  const length = [...value].length;
  if (length > MAX_CHARS) return { error: `${length} karakter, maksimal ${MAX_CHARS}. Persingkat ${length - MAX_CHARS} karakter lagi.` };
  return { label: value };
}

async function sendMemberLabel(sock, groupJid, label) {
  await sock.relayMessage(groupJid, {
    protocolMessage: {
      type: proto.Message.ProtocolMessage.Type.GROUP_MEMBER_LABEL_CHANGE,
      memberLabel: { label, labelTimestamp: Math.floor(Date.now() / 1000) },
    },
  }, { additionalNodes: [{ tag: "meta", attrs: { tag_reason: "user_update", appdata: "member_tag" } }] });
  console.log(`[TAG] tag anggota Grad diubah (${label ? `${[...label].length} karakter` : "dihapus"})`);
}

// /debug taglive: tag berhitung 1–9 lalu berhenti di teks akhir. Satu jalan per grup.
const liveRuns = new Set();
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function countdown(getSock, groupJid, { finalLabel = "AI", from = 1, to = 9, stepMs = 1_500 } = {}) {
  if (liveRuns.has(groupJid)) return { error: "taglive masih jalan di grup ini" };
  const checked = validateLabel(finalLabel);
  if (checked.error) return { error: `tag akhir: ${checked.error}` };
  liveRuns.add(groupJid);
  const sent = [];
  try {
    for (let n = from; n <= to; n += 1) {
      await sendMemberLabel(getSock(), groupJid, String(n));
      sent.push(String(n));
      await wait(stepMs);
    }
    await sendMemberLabel(getSock(), groupJid, checked.label);
    sent.push(checked.label);
    return { ok: true, sent, finalLabel: checked.label };
  } catch (error) {
    return { error: error.message, sent };
  } finally {
    liveRuns.delete(groupJid);
  }
}

module.exports = { MAX_CHARS, countdown, sendMemberLabel, validateLabel };
