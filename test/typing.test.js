const { setupIsolatedTestEnv } = require("./helpers/test-env");
const { cleanup } = setupIsolatedTestEnv("wa-test-typing-");
process.env.AI_HUMAN_DELAY_SCALE = "0";
process.env.AI_DEBOUNCE_MS = "0";
process.env.AI_DM_DEBOUNCE_MS = "0";

const test = require("node:test");
const assert = require("node:assert");
const { createMockOpenRouter } = require("./helpers/mock-openrouter");
const typing = require("../ai/typing");
const groupAgent = require("../ai/group-agent");

test.after(() => cleanup());

const GROUP = "120363777000666@g.us";
const ALDO_LID = "111222333@lid";
const BIMA_LID = "444555666@lid";
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function makeSock() {
  const sent = [];
  const subscribed = [];
  const reads = [];
  return {
    sent,
    subscribed,
    reads,
    user: { id: "628999000111:7@s.whatsapp.net", lid: "777888999:7@lid" },
    sendMessage: async (jid, content) => { sent.push({ jid, ...content, at: Date.now() }); return { key: { id: `out${sent.length}`, remoteJid: jid, fromMe: true } }; },
    readMessages: async (keys) => { reads.push(...keys.map((k) => k.id)); },
    sendPresenceUpdate: async () => {},
    presenceSubscribe: async (jid) => { subscribed.push(jid); },
    groupMetadata: async () => ({ participants: [] }),
  };
}

const composing = (who, state = "composing") => typing.notePresence({ id: GROUP, presences: { [who]: { lastKnownPresence: state } } });

function ask(sock, id = "m1") {
  return groupAgent.processGroupMessage({
    sock,
    message: { key: { id, remoteJid: GROUP, participant: `${ALDO_LID.replace("@", ":5@")}`, participantPn: "628111000111@s.whatsapp.net" } },
    groupId: GROUP, senderId: "628111000111", senderName: "Aldo", text: "@Grad eh mau nanya", explicitMention: true, replyToBot: false, quotedText: "",
  });
}

test("hanya pengirim yang ditunggu: LID maupun PN, orang lain diabaikan", () => {
  typing.reset();
  const jids = typing.actorJids({ key: { remoteJid: GROUP, participant: "111222333:5@lid", participantPn: "628111000111@s.whatsapp.net" } }, GROUP);
  assert.deepEqual(jids, ["111222333@lid", "628111000111@s.whatsapp.net"]);
  composing(BIMA_LID);
  assert.equal(typing.isAnyTyping(GROUP, jids), false);
  typing.notePresence({ id: GROUP, presences: { "628111000111@s.whatsapp.net": { lastKnownPresence: "composing" } } });
  assert.equal(typing.isAnyTyping(GROUP, jids), true);
  // DM lewat LID: presence datang dengan id chat LID.
  typing.reset();
  const dm = typing.actorJids({ key: { remoteJid: "999888777@lid", senderPn: "628222@s.whatsapp.net" } }, "628222@s.whatsapp.net");
  typing.notePresence({ id: "999888777@lid", presences: { "999888777@lid": { lastKnownPresence: "composing" } } });
  assert.equal(typing.isAnyTyping("628222@s.whatsapp.net", dm), true);
});

test("Grad menahan balasan selama pengirim masih mengetik lanjutan, bukan orang lain", async () => {
  typing.reset();
  groupAgent.resetHistories();
  const mock = await createMockOpenRouter({ chat: ["kenapa"] }).start();
  try {
    // Orang lain mengetik: tidak ditunggu.
    let sock = makeSock();
    typing.setSubscriber((jid) => sock.presenceSubscribe(jid));
    composing(BIMA_LID);
    let started = Date.now();
    await ask(sock, "m1");
    assert.equal(sock.sent.filter((m) => m.text).length, 1);
    assert.ok(Date.now() - started < 1_000, "tidak menunggu Bima");
    assert.ok(sock.subscribed.includes(GROUP));

    // Pengirim sendiri mengetik: ditunggu sampai berhenti (+ jeda singkat).
    groupAgent.resetHistories();
    sock = makeSock();
    composing(ALDO_LID);
    started = Date.now();
    const run = ask(sock, "m2");
    await wait(1_200);
    assert.equal(sock.sent.length, 0, "masih menunggu Aldo");
    // Centang biru tidak ikut ditahan: dikirim begitu jeda tunggu habis.
    assert.deepEqual(sock.reads, ["m2"]);
    composing(ALDO_LID, "paused");
    await run;
    const elapsed = Date.now() - started;
    assert.ok(elapsed >= 1_700, `menunggu Aldo selesai (${elapsed} ms)`);
    assert.equal(sock.sent.filter((m) => m.text).length, 1);
  } finally {
    await mock.stop();
  }
});

test("menunggu orang mengetik dibatasi AI_TYPING_MAX_MS (mengetik lalu batal)", async () => {
  typing.reset();
  groupAgent.resetHistories();
  const old = process.env.AI_TYPING_MAX_MS;
  process.env.AI_TYPING_MAX_MS = "1500";
  const mock = await createMockOpenRouter({ chat: ["iya?"] }).start();
  try {
    const sock = makeSock();
    composing(ALDO_LID);
    const started = Date.now();
    await ask(sock, "m3");
    const elapsed = Date.now() - started;
    assert.ok(elapsed >= 1_400 && elapsed < 4_000, `dibatasi (${elapsed} ms)`);
    assert.equal(sock.sent.filter((m) => m.text).length, 1);
  } finally {
    if (old === undefined) delete process.env.AI_TYPING_MAX_MS;
    else process.env.AI_TYPING_MAX_MS = old;
    await mock.stop();
  }
});

test("/debug ngetik: hanya status orang yang menyalakan, hanya saat berubah, bisa dimatikan", () => {
  typing.reset();
  const lines = [];
  typing.startDebug(GROUP, ["111222333@lid", "628111000111@s.whatsapp.net"], (line) => lines.push(line));
  composing(ALDO_LID);
  composing(ALDO_LID); // ulangan composing tidak dilaporkan dua kali
  composing(BIMA_LID); // member lain tidak dilaporkan
  composing(ALDO_LID, "paused");
  assert.equal(lines.length, 2);
  assert.match(lines[0], /sedang mengetik/);
  assert.match(lines[1], /berhenti mengetik/);
  assert.equal(typing.stopDebug(GROUP), true);
  composing(ALDO_LID);
  assert.equal(lines.length, 2);
});

test("jeda mengetik dikurangi waktu model berpikir (status mengetik sudah tampil)", () => {
  const humanize = require("../ai/humanize");
  const old = process.env.AI_HUMAN_DELAY_SCALE;
  process.env.AI_HUMAN_DELAY_SCALE = "1";
  try {
    const opts = { min: 1_000, max: 1_000 };
    assert.equal(humanize.remainingDelayMs("halo", opts), 1_100); // 4 huruf × 25 ms + 1000
    assert.equal(humanize.remainingDelayMs("halo", opts, Date.now() - 5_000), 0);
    const partial = humanize.remainingDelayMs("halo", opts, Date.now() - 600);
    assert.ok(partial > 400 && partial <= 500, `sisa ${partial}`);
  } finally {
    if (old === undefined) delete process.env.AI_HUMAN_DELAY_SCALE;
    else process.env.AI_HUMAN_DELAY_SCALE = old;
  }
});
