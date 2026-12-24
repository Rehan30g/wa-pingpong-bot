const { setupIsolatedTestEnv } = require("./helpers/test-env");
const { cleanup } = setupIsolatedTestEnv("wa-test-history-");
process.env.AI_DEBOUNCE_MS = "0";

const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const historyStore = require("../ai/memory/history-store");
const groupAgent = require("../ai/group-agent");

test.after(() => cleanup());

const GROUP = "120363777000444@g.us";

test("riwayat aktif ditulis ke disk tanpa data URL/audio, lalu dimuat ulang dengan id berlanjut", () => {
  groupAgent.resetHistories();
  groupAgent.remember(GROUP, { sender: "Rehan", senderId: "628111", text: "besok TO jam 3", messageKey: { id: "k1", remoteJid: GROUP }, messageRef: { key: { id: "k1" }, message: { imageMessage: { mediaKey: Buffer.from([1, 2, 3]) } } } });
  const second = groupAgent.remember(GROUP, { sender: "Rehan", senderId: "628111", text: "[mengirim gambar]", hasImage: true, media: { type: "image", kind: "attachment", format: "image", dataUrl: "data:image/png;base64,AAAA" }, audio: { mp3: Buffer.from("x"), seconds: 3 } });
  groupAgent.remember("dm:628111", { sender: "Rehan", senderId: "628111", text: "halo di DM" });
  historyStore.flush();

  const raw = fs.readFileSync(process.env.HISTORY_FILE, "utf8");
  assert.doesNotMatch(raw, /data:image\/png/, "data URL tidak disimpan");
  assert.match(raw, /besok TO jam 3/);
  assert.equal((fs.statSync(process.env.HISTORY_FILE).mode & 0o777).toString(8), "600");

  const loaded = historyStore.load();
  const list = loaded.histories.get(GROUP);
  assert.equal(list.length, 2);
  assert.equal(list[0].text, "besok TO jam 3");
  assert.ok(Buffer.isBuffer(list[0].message_ref.message.imageMessage.mediaKey), "mediaKey kembali jadi Buffer (media lama bisa diunduh ulang)");
  assert.deepEqual([...list[0].message_ref.message.imageMessage.mediaKey], [1, 2, 3]);
  assert.equal(list[1].media, null);
  assert.equal(list[1].audio, null);
  assert.equal(list[1].has_image, true, "penanda media tetap");
  assert.equal(loaded.histories.get("dm:628111")[0].text, "halo di DM");
  assert.ok(loaded.sequence >= second.entry_id);
});

test("/clear dan reset ikut menghapus riwayat di disk", () => {
  groupAgent.resetHistories();
  groupAgent.remember(GROUP, { sender: "Rehan", senderId: "628111", text: "rahasia kecil" });
  groupAgent.remember(GROUP + "x", { sender: "Bima", senderId: "628222", text: "grup lain" });
  historyStore.flush();
  groupAgent.clearConversation(GROUP);
  historyStore.flush();
  let loaded = historyStore.load();
  assert.equal(loaded.histories.has(GROUP), false);
  assert.equal(loaded.histories.get(GROUP + "x").length, 1);
  groupAgent.resetHistories();
  historyStore.flush();
  loaded = historyStore.load();
  assert.equal(loaded.histories.size, 0);
});

test("file rusak tidak menjatuhkan bot: mulai kosong", () => {
  fs.writeFileSync(process.env.HISTORY_FILE, "{ini bukan json");
  const loaded = historyStore.load();
  assert.equal(loaded.histories.size, 0);
});

test("tanpa HISTORY_FILE dan bukan proses bot: tidak menyentuh file produksi", () => {
  const saved = process.env.HISTORY_FILE;
  delete process.env.HISTORY_FILE;
  try {
    assert.equal(historyStore.load().histories.size, 0);
  } finally {
    process.env.HISTORY_FILE = saved;
  }
});
