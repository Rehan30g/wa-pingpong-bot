const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

process.env.MODERATION_FILE = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "mod-")), "m.json");
process.env.MODERATION_GROUPS = "g@g.us";
process.env.MODERATION_PHRASES = "dito muach";
const moderation = require("../ai/moderation");

const deleted = [];
const sent = [];
const sock = { sendMessage: async (chat, msg) => (msg.delete ? deleted.push(msg.delete.id) : sent.push(msg.text)) };
let admin = true;
moderation.configure({ getSock: () => sock, botIsAdmin: async () => admin, isProtected: async (_c, ids) => ids.includes("boss") });
let n = 0;
const send = (text, extra = {}) => moderation.handle({ chatId: "g@g.us", key: { id: `m${++n}` }, content: {}, text, identities: [extra.who || "u1"], sock, isProtected: false, ...extra });
const sticker = (hash) => ({ stickerMessage: { fileSha256: Buffer.from(hash) } });

test("frasa diblokir dan obrolan seksual dihapus; admin dan chat biasa aman", async () => {
  assert.equal(await send("aku peluk dito muaaach", { who: "a" }), true);
  assert.equal(await send("kirim bokep dong", { who: "b" }), true);
  assert.equal(await send("besok turnamen jam 7", { who: "c" }), false);
  assert.equal(await send("dito muach", { who: "boss", isProtected: true }), false);
  assert.equal(await moderation.handle({ chatId: "lain@g.us", key: { id: "x" }, content: {}, text: "bokep", identities: ["a"], sock, isProtected: false }), false);
});

test("spam berulang dihapus mulai pesan ke-4", async () => {
  const results = [];
  for (let i = 0; i < 5; i += 1) results.push(await send("p", { who: "spammer" }));
  assert.deepEqual(results, [false, false, false, true, true]);
});

test("/blokir lewat reply: stiker terhapus dan terhapus lagi saat dikirim ulang; member tidak bisa", async () => {
  assert.equal(await send("", { who: "d", content: sticker("aaa") }), false);
  const quoted = { id: `m${n}`, key: { id: `m${n}` }, mark: moderation.fingerprint({}, "") };
  assert.equal(await send("/blokir", { who: "d", quoted }), true);
  assert.equal(await send("", { who: "e", content: sticker("aaa") }), false, "perintah member diabaikan");
  await send("/blokir", { who: "boss", quoted, isProtected: true });
  assert.equal(await send("", { who: "f", content: sticker("aaa") }), true);
});

test("bukan admin grup = tidak menghapus; tool menolak permintaan member atas pesan biasa", async () => {
  admin = false;
  assert.equal(await send("bokep", { who: "z" }), false);
  admin = true;
  const getEntry = () => ({ text: "halo", sender_id: "u9", message_ref: { key: { id: "e1" } } });
  const asMember = moderation.controlFor({ chatId: "g@g.us", requesterId: "u1", getEntry });
  assert.match((await asMember.delete({ entry_id: 1 })).error, /bukan owner/);
  const asBoss = moderation.controlFor({ chatId: "g@g.us", requesterId: "boss", getEntry });
  assert.equal((await asBoss.delete({ entry_id: 1 })).ok, true);
});
