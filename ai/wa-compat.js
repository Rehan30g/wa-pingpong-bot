// Kompatibilitas format pesan WA yang lebih baru dari proto Baileys 6.7.24.
//
// Stiker beraudio (30 Nov 2026): pesannya dibungkus field protobuf 134 yang tidak ada di proto
// Baileys, sehingga terdekode sebagai pesan kosong dan dibuang diam-diam. Bungkus itu memuat
// Message biasa di sub-field 1. Audionya = AudioMessage utuh di field 26 milik StickerMessage
// (diukur: audio/ogg opus ±10 dtk); dibuka ke `stickerMessage.embeddedAudio` agar bisa diunduh
// dan didengar "telinga" Grad. Hanya untuk pesan tingkat atas (Buffer): pesan yang dikutip
// didekode bersarang lewat Reader dan belum tercakup. Hapus file ini bila proto Baileys sudah mengenalinya.
const { Reader } = require("protobufjs");

const WRAPPER_FIELD = 134;
const STICKER_FIELD = 26;
const STICKER_AUDIO_FIELD = 26;
const EMPTY_KEYS = ["messageContextInfo", "senderKeyDistributionMessage"];

// Isi byte field length-delimited pertama dengan nomor `wanted`, atau null.
function fieldBytes(buf, wanted) {
  const reader = new Reader(buf);
  while (reader.pos < reader.len) {
    const tag = reader.uint32();
    if (tag === ((wanted << 3) | 2)) return reader.bytes();
    reader.skipType(tag & 7);
  }
  return null;
}

function installMessageDecodeCompat(waProto, { log = console } = {}) {
  const Message = waProto.Message;
  if (Message.decode.__waCompat) return;
  const origDecode = Message.decode.bind(Message);
  const decode = function (buf, ...rest) {
    const result = origDecode(buf, ...rest);
    if (!(buf instanceof Uint8Array)) return result;
    try {
      const keys = Object.keys(result.toJSON?.() || {});
      if (!keys.every((k) => EMPTY_KEYS.includes(k))) return result;
      const wrapper = fieldBytes(buf, WRAPPER_FIELD);
      const innerBytes = wrapper && fieldBytes(wrapper, 1);
      if (!innerBytes) return result;
      const inner = origDecode(innerBytes);
      const stickerBytes = fieldBytes(innerBytes, STICKER_FIELD);
      const audioBytes = stickerBytes && fieldBytes(stickerBytes, STICKER_AUDIO_FIELD);
      if (inner.stickerMessage && audioBytes) inner.stickerMessage.embeddedAudio = Message.AudioMessage.decode(audioBytes);
      for (const [k, v] of Object.entries(inner)) if (v != null && k !== "messageContextInfo") result[k] = v;
      log.log(`[PROTO] pesan dalam field ${WRAPPER_FIELD} dibuka: ${Object.keys(inner.toJSON?.() || {}).join(",")}${audioBytes ? " (+audio)" : ""}`);
    } catch (error) {
      log.warn("[PROTO] gagal membuka pembungkus:", error.message);
    }
    return result;
  };
  decode.__waCompat = true;
  Message.decode = decode;
}

module.exports = { fieldBytes, installMessageDecodeCompat };
