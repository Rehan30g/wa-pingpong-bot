// Pesan yang diedit (21 Des 2026, owner: "Tito tag di Ghost Hunter dia ga jawab").
//
// WA baru mengirim edit sebagai `secretEncryptedMessage` (secretEncType MESSAGE_EDIT) yang
// terenkripsi dengan kunci rahasia pesan ASLI (messageContextInfo.messageSecret). Baileys 6.7.24
// tidak membukanya, jadi pesan yang diedit untuk menambah tag ke Grad dibuang diam-diam
// (log "jenis tidak dikenali dilewati: secretEncryptedMessage"). Edit format lama
// (protocolMessage MESSAGE_EDIT + editedMessage) juga belum pernah ditangani.
//
// Skema kunci sama dengan suara polling (whatsmeow msgsecret.go):
//   kunci = HKDF-SHA256(secret, info = id asli + pengirim asli + pengedit + "Message Edit")
//   AES-256-GCM, AAD = "id\0pengedit", JID tanpa device.
// Kunci rahasia pesan hanya disimpan di RAM (edit WA dibatasi ±15 menit), jadi edit atas
// pesan dari sebelum restart tidak bisa dibuka.

const crypto = require("crypto");

const RECORD_TTL_MS = 2 * 60 * 60 * 1000;
const MAX_RECORDS = 4000;
const PROTOCOL_MESSAGE_EDIT = 14;
const SECRET_MESSAGE_EDIT = 2;

const records = new Map();

function toBuffer(value) {
  if (!value) return null;
  if (Buffer.isBuffer(value)) return value;
  if (value instanceof Uint8Array) return Buffer.from(value);
  if (typeof value === "string") return Buffer.from(value, "base64");
  return null;
}

function bareJid(jid) {
  const value = String(jid || "");
  const at = value.indexOf("@");
  if (at < 0) return "";
  return `${value.slice(0, at).split(":")[0]}${value.slice(at)}`;
}

function uniqueJids(list) {
  return [...new Set((list || []).map(bareJid).filter(Boolean))];
}

function recordKey(chatJid, id) {
  return `${chatJid}|${id}`;
}

function prune(now = Date.now()) {
  for (const [key, record] of records) {
    if (now - record.at > RECORD_TTL_MS || records.size > MAX_RECORDS) records.delete(key);
    else break;
  }
}

function secretOf(message) {
  return toBuffer(message?.messageContextInfo?.messageSecret);
}

/**
 * Catat pesan masuk: kunci rahasianya (bila ada), JID pengirim (semua bentuk), dan apakah
 * pesan itu sudah memanggil Grad. Pesan editan yang dicatat ulang mempertahankan kunci lama.
 */
function noteIncoming({ chatJid, id, message, actors, addressed, now = Date.now() } = {}) {
  if (!chatJid || !id) return null;
  const key = recordKey(chatJid, id);
  const previous = records.get(key);
  const record = {
    at: previous?.at || now,
    secret: secretOf(message) || previous?.secret || null,
    actors: uniqueJids([...(previous?.actors || []), ...(actors || [])]),
    addressed: Boolean(addressed || previous?.addressed),
  };
  records.delete(key);
  records.set(key, record);
  prune(now);
  return record;
}

function getRecord(chatJid, id) {
  return records.get(recordKey(chatJid, id)) || null;
}

function editKey(secret, { id, originalSender, editor }) {
  const info = Buffer.concat([Buffer.from(id), Buffer.from(bareJid(originalSender)), Buffer.from(bareJid(editor)), Buffer.from("Message Edit")]);
  return Buffer.from(crypto.hkdfSync("sha256", secret, Buffer.alloc(32), info, 32));
}

// whatsmeow (msgsecret.go) hanya memberi AAD "id\0pengedit" untuk suara polling & respons acara;
// jenis lain (termasuk edit) memakai AAD kosong. Edit nyata 21 Des gagal dibuka dengan AAD → coba keduanya.
function editAads(id, editor) {
  return [null, Buffer.from(`${id}\u0000${bareJid(editor)}`)];
}

function proto() {
  return require("@whiskeysockets/baileys").proto;
}

/** Untuk tes: enkripsi edit persis seperti HP. */
function encryptEdit(secret, { id, originalSender, editor, message }) {
  const plain = proto().Message.encode(message).finish();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", editKey(secret, { id, originalSender, editor }), iv);
  return { encPayload: Buffer.concat([cipher.update(plain), cipher.final(), cipher.getAuthTag()]), encIv: iv };
}

function decryptEdit(secret, { id, originalSender, editor, encPayload, encIv }) {
  const payload = toBuffer(encPayload);
  const iv = toBuffer(encIv);
  if (!secret || !payload || payload.length <= 16 || !iv) return null;
  const key = editKey(secret, { id, originalSender, editor });
  let lastError = null;
  for (const aad of editAads(id, editor)) {
    try {
      const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
      if (aad) decipher.setAAD(aad);
      decipher.setAuthTag(payload.subarray(payload.length - 16));
      return Buffer.concat([decipher.update(payload.subarray(0, payload.length - 16)), decipher.final()]);
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError;
}

// Isi baru dari hasil dekripsi: bisa Message biasa, atau dibungkus protocolMessage.editedMessage.
function editedContent(message) {
  if (!message) return null;
  const inner = message.protocolMessage?.editedMessage || message.editedMessage?.message?.protocolMessage?.editedMessage;
  return inner || message;
}

/**
 * Bila pesan ini adalah edit, kembalikan { targetId, message, status }.
 * status: "ok" (isi baru terbaca), "no_record" (pesan asli tidak dikenal / tanpa kunci),
 * "decrypt_failed". Bukan edit → null.
 */
function parseEdit({ chatJid, message, editorJids } = {}) {
  if (!message) return null;
  const protocol = message.protocolMessage || message.editedMessage?.message?.protocolMessage;
  if (protocol && Number(protocol.type) === PROTOCOL_MESSAGE_EDIT && protocol.editedMessage && protocol.key?.id) {
    return { targetId: protocol.key.id, message: protocol.editedMessage, status: "ok", format: "protocol" };
  }
  const secret = message.secretEncryptedMessage;
  if (!secret) return null;
  if (Number(secret.secretEncType) !== SECRET_MESSAGE_EDIT) return { targetId: secret.targetMessageKey?.id || null, message: null, status: "not_edit", format: "secret" };
  const targetId = secret.targetMessageKey?.id;
  const record = targetId ? getRecord(chatJid, targetId) : null;
  if (!record?.secret) return { targetId, message: null, status: "no_record", format: "secret" };
  const editors = uniqueJids([...(editorJids || []), secret.targetMessageKey?.participant]);
  const originals = uniqueJids([...record.actors, secret.targetMessageKey?.participant, ...editors]);
  for (const originalSender of originals) {
    for (const editor of editors) {
      try {
        const plain = decryptEdit(record.secret, { id: targetId, originalSender, editor, encPayload: secret.encPayload, encIv: secret.encIv });
        if (!plain) continue;
        return { targetId, message: editedContent(proto().Message.decode(plain)), status: "ok", format: "secret" };
      } catch {
        // kombinasi JID lain
      }
    }
  }
  return { targetId, message: null, status: "decrypt_failed", format: "secret" };
}

function clear() {
  records.clear();
}

module.exports = { noteIncoming, getRecord, parseEdit, encryptEdit, decryptEdit, editKey, clear, SECRET_MESSAGE_EDIT, PROTOCOL_MESSAGE_EDIT };
