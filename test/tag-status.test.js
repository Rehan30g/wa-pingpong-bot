const { setupIsolatedTestEnv } = require("./helpers/test-env");
const { cleanup } = setupIsolatedTestEnv("wa-test-tagstatus-");
const path = require("node:path");
const os = require("node:os");
const fs = require("node:fs");
process.env.AI_HUMAN_DELAY_SCALE = "0";
process.env.AI_DEBOUNCE_MS = "0";
process.env.TAG_STATUS_MIN_INTERVAL_MS = "250";
process.env.TAG_STATUS_THINK_AFTER_MS = "150";


const test = require("node:test");
const assert = require("node:assert");
const { createMockOpenRouter, toolCall } = require("./helpers/mock-openrouter");
const tagStatus = require("../ai/tag-status");
const features = require("../ai/features");
const groupAgent = require("../ai/group-agent");

test.after(() => cleanup());

const GROUP = "120363777000444@g.us";
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function makeSock() {
  const labels = [];
  return {
    labels,
    relayMessage: async (jid, message) => { labels.push(message.protocolMessage.memberLabel.label); return "id"; },
    sendMessage: async () => ({ key: { id: `o${Math.random()}` } }),
    readMessages: async () => {}, sendPresenceUpdate: async () => {}, groupMetadata: async () => ({ participants: [] }),
  };
}

test("tag status: yang paling perlu diketahui menang, jumlah subagent, tanpa nama/isi tugas, maks 30", () => {
  tagStatus.reset();
  const label = (...names) => { tagStatus.reset(); names.forEach((name, i) => tagStatus.setLayer(GROUP, `k${i}`, name)); return tagStatus.desiredLabel(GROUP); };
  assert.equal(label(), "AI");
  assert.equal(label("busy"), "AI (sibuk)");
  assert.equal(label("work", "busy"), "AI (bekerja)");
  assert.equal(label("subagent", "work"), "AI (subagent kerja)");
  assert.equal(label("subagent", "subagent"), "AI (2 subagent kerja)");
  assert.equal(label("subagent", "check"), "AI (memeriksa)");
  assert.equal(label("subagent", "typing"), "AI (nunggu kamu ngetik)");
  assert.equal(label("answer", "subagent"), "AI (nunggu jawabanmu)");
  for (const name of Object.keys(tagStatus.STATES)) assert.ok([...label(name)].length <= 30);
  tagStatus.reset();
  tagStatus.noteManual(GROUP, "Abcdefghijklmnopqrstuvwxyz");
  tagStatus.setLayer(GROUP, "k", "busy");
  assert.equal(tagStatus.desiredLabel(GROUP), "sibuk");
  tagStatus.setLayer(GROUP, "k", null);
  tagStatus.noteManual(GROUP, "AI");
  assert.equal(tagStatus.isSlowTool({ name: "run_python" }), true);
  assert.equal(tagStatus.isSlowTool({ name: "delegate_task" }), false, "yang tampil 'subagent kerja', bukan 'bekerja'");
  tagStatus.reset();
});

test("nunggu mengetik: tag hanya untuk pesan ke Grad, dan Grad membalas walau orangnya tidak berhenti mengetik", async () => {
  const typing = require("../ai/typing");
  process.env.AI_TYPING_MAX_MS = "900";
  try {
    typing.reset();
    const jid = "628111222333@s.whatsapp.net";
    typing.notePresence({ id: GROUP, presences: { [jid]: { lastKnownPresence: "composing" } } });
    const holds = [];
    const started = Date.now();
    await new Promise((resolve) => typing.holdWhileTyping({ chatId: GROUP, jids: [jid], firstAt: started, onHold: (on) => holds.push(on) }, resolve));
    assert.deepEqual(holds, [true, false]);
    assert.ok(Date.now() - started < 1_600, "batas waktu lewat → balas saja");
    // Orang lain yang mengetik tidak ditunggu.
    const other = [];
    typing.holdWhileTyping({ chatId: GROUP, jids: ["628999@s.whatsapp.net"], firstAt: Date.now(), onHold: (on) => other.push(on) }, () => other.push("balas"));
    assert.deepEqual(other, ["balas"]);
  } finally {
    delete process.env.AI_TYPING_MAX_MS;
    typing.reset();
  }
});

test("tugas panjang → sibuk, dibatasi interval, tugas bersamaan tetap satu status, lalu kembali", async () => {
  tagStatus.reset();
  const sock = makeSock();
  tagStatus.setSocket(() => sock);
  const task = tagStatus.forTask(GROUP);
  task.tool({ name: "web_search" });
  await wait(30);
  assert.deepEqual(sock.labels, ["AI (bekerja)"]);
  task.tool({ name: "web_fetch" });
  task.tool({ name: "run_python", arguments: { code: "import docx" } });
  task.done();
  await wait(320);
  assert.deepEqual(sock.labels, ["AI (bekerja)", "AI"]);

  // Dua tugas bersamaan: tag tidak berganti di antara keduanya (tidak membocorkan ada dua tugas).
  const first = tagStatus.forTask(GROUP);
  first.tool({ name: "watch_video" });
  const second = tagStatus.forTask(GROUP);
  second.tool({ name: "read_document" });
  await wait(300);
  const mid = sock.labels.length;
  assert.equal(sock.labels.at(-1), "AI (bekerja)");
  second.done();
  await wait(300);
  assert.equal(sock.labels.length, mid);
  first.done();
  await wait(300);
  assert.equal(sock.labels.at(-1), "AI");

  // Tugas cepat / tool instan tidak mengubah tag; tugas lama tanpa tool → sibuk.
  const before = sock.labels.length;
  const quick = tagStatus.forTask(GROUP);
  quick.tool({ name: "react" });
  quick.done();
  await wait(300);
  assert.equal(sock.labels.length, before);
  const slow = tagStatus.forTask(GROUP);
  await wait(200);
  assert.equal(sock.labels.at(-1), "AI (sibuk)");
  slow.done();
  await wait(300);
  assert.equal(sock.labels.at(-1), "AI");
});

test("tag owner jadi tag dasar; restart memulihkan tag yang tertinggal; fitur bisa dimatikan", async () => {
  tagStatus.reset();
  const sock = makeSock();
  tagStatus.setSocket(() => sock);
  tagStatus.noteManual(GROUP, "Asisten kelas");
  const task = tagStatus.forTask(GROUP);
  await wait(260);
  task.tool({ name: "watch_video" });
  await wait(300);
  assert.equal(sock.labels.at(-1), "Asisten kelas (bekerja)");
  // "Restart" di tengah tugas: status hilang dari RAM, file mencatat grup ini belum kembali.
  tagStatus.reset();
  tagStatus.setSocket(() => sock);
  tagStatus.restoreAfterRestart();
  await wait(30);
  assert.equal(sock.labels.at(-1), "Asisten kelas");

  features.setGroupFeature(GROUP, "tag_status", false, { role: "owner" });
  const count = sock.labels.length;
  assert.equal(tagStatus.forTask(GROUP), null);
  tagStatus.setLayer(GROUP, "task:x", true);
  await wait(300);
  assert.equal(sock.labels.length, count);
  features.setGroupFeature(GROUP, "tag_status", true, { role: "owner" });
  tagStatus.noteManual(GROUP, "AI");
});

test("alur nyata: tool di agent loop grup mengubah tag lalu kembali", async () => {
  tagStatus.reset();
  groupAgent.resetHistories();
  const sock = makeSock();
  tagStatus.setSocket(() => sock);
  const mock = await createMockOpenRouter({
    chat: [
      { content: null, tool_calls: [toolCall("web_fetch", { url: "https://127.0.0.1/x" })] },
      "linknya ga bisa dibuka",
    ],
  }).start();
  try {
    await groupAgent.processGroupMessage({ sock, message: { key: { id: "t1", remoteJid: GROUP } }, groupId: GROUP, senderId: "628111000331", senderName: "Bayu", text: "@Grad bacain https://127.0.0.1/x", explicitMention: true, replyToBot: false, quotedText: "" });
    await wait(320);
    assert.deepEqual(sock.labels, ["AI (bekerja)", "AI"]);
  } finally {
    await mock.stop();
  }
});
