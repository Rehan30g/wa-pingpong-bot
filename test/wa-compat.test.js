const test = require("node:test");
const assert = require("node:assert/strict");
const { Writer } = require("protobufjs");
const { proto } = require("@whiskeysockets/baileys");
const { installMessageDecodeCompat } = require("../ai/wa-compat");
const ears = require("../ai/audio/ears");
const { processVoiceNote } = require("../ai/audio/voice-notes");

const silent = { log() {}, warn() {} };
const ld = (field, bytes) => {
  const writer = new Writer();
  writer.uint32((field << 3) | 2).bytes(bytes);
  return Buffer.from(writer.finish());
};

function wrappedSticker({ audio = true } = {}) {
  const audioBytes = Buffer.from(proto.Message.AudioMessage.encode({ url: "https://contoh.invalid/a", mimetype: "audio/ogg; codecs=opus", seconds: 10, fileLength: 71432, mediaKey: Buffer.alloc(32, 1) }).finish());
  const sticker = Buffer.from(proto.Message.StickerMessage.encode({ mimetype: "image/webp", isAnimated: true }).finish());
  const stickerFull = audio ? Buffer.concat([sticker, ld(26, audioBytes)]) : sticker;
  return ld(134, ld(1, ld(26, stickerFull)));
}

test("pesan teks biasa tidak berubah oleh kompat", () => {
  installMessageDecodeCompat(proto, { log: silent });
  const decoded = proto.Message.decode(Buffer.from(proto.Message.encode({ conversation: "halo" }).finish()));
  assert.equal(decoded.conversation, "halo");
  assert.equal(decoded.stickerMessage, null);
});

test("stiker beraudio di field 134 dibuka beserta audionya", () => {
  installMessageDecodeCompat(proto, { log: silent });
  installMessageDecodeCompat(proto, { log: silent }); // idempoten
  const decoded = proto.Message.decode(wrappedSticker());
  assert.equal(decoded.stickerMessage.isAnimated, true);
  assert.equal(decoded.stickerMessage.mimetype, "image/webp");
  const audio = decoded.stickerMessage.embeddedAudio;
  assert.equal(audio.mimetype, "audio/ogg; codecs=opus");
  assert.equal(audio.seconds, 10);
  assert.equal(audio.mediaKey.length, 32);
});

test("bungkus 134 tanpa audio tetap membuka stikernya", () => {
  installMessageDecodeCompat(proto, { log: silent });
  const decoded = proto.Message.decode(wrappedSticker({ audio: false }));
  assert.equal(decoded.stickerMessage.isAnimated, true);
  assert.equal(decoded.stickerMessage.embeddedAudio, undefined);
});

test("teks suara stiker tanpa durasi dan memuat deskripsi", () => {
  const text = ears.stickerSoundText({ speech: false, transcript: "", non_speech: ["musik"], summary: "Musik piano riang bernuansa permainan." });
  assert.match(text, /^\[suara di stiker: Musik piano riang/);
  assert.doesNotMatch(text, /\d+\s*(detik|:\d\d)/);
  assert.match(ears.stickerSoundText({ speech: true, transcript: "ayo mulai", non_speech: [], summary: "" }), /ucapan\/lirik: "ayo mulai"/);
  assert.match(ears.stickerSoundText(null), /belum bisa didengar/);
});

test("processVoiceNote kind=sticker memakai teks suara stiker, bukan label durasi", async () => {
  let seenKind;
  const result = await processVoiceNote({
    audioMessage: { seconds: 10, ptt: false },
    kind: "sticker",
    download: async () => Buffer.from("x"),
    deps: {
      toMp3: async () => Buffer.from("mp3"),
      transcribe: async ({ kind }) => { seenKind = kind; return { speech: false, transcript: "", non_speech: ["musik"], summary: "Musik gamelan pelan.", cost: 0 }; },
    },
  });
  assert.equal(seenKind, "sticker");
  assert.equal(result.text, "[suara di stiker: Musik gamelan pelan.]");
  assert.ok(result.audio);
});
