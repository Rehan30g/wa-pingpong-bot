const { setupIsolatedTestEnv } = require("./helpers/test-env");
const { cleanup } = setupIsolatedTestEnv("wa-test-polls-");
process.env.AI_HUMAN_DELAY_SCALE = "0";
process.env.AI_DEBOUNCE_MS = "0";
process.env.AI_DM_DEBOUNCE_MS = "0";

const test = require("node:test");
const assert = require("node:assert");
const crypto = require("node:crypto");
const fs = require("node:fs");
const { decryptPollVote } = require("@whiskeysockets/baileys");
const { createMockOpenRouter, toolCall } = require("./helpers/mock-openrouter");
const polls = require("../ai/polls");
const groupAgent = require("../ai/group-agent");

test.after(() => cleanup());

const GROUP = "120363777000555@g.us";
const CREATOR_LID = "111222333@lid";
const VOTER_LID = "444555666@lid";
const BOT = { id: "628999000111:7@s.whatsapp.net", lid: "777888999:7@lid" };

function pollMessage(name, options, { single = true, secret = crypto.randomBytes(32) } = {}) {
  const creation = { name, options: options.map((optionName) => ({ optionName })), selectableOptionsCount: single ? 1 : 0 };
  return { secret, message: { messageContextInfo: { messageSecret: secret }, [single ? "pollCreationMessageV3" : "pollCreationMessage"]: creation } };
}

function makeSock() {
  const sent = [];
  const relayed = [];
  return {
    sent,
    relayed,
    user: BOT,
    sendMessage: async (jid, content, options) => {
      sent.push({ jid, ...content, options });
      let message = { conversation: content.text || "" };
      if (content.poll) message = pollMessage(content.poll.name, content.poll.values, { single: content.poll.selectableCount === 1 }).message;
      return { key: { id: `out${sent.length}`, remoteJid: jid, fromMe: true }, message };
    },
    relayMessage: async (jid, message, options) => { relayed.push({ jid, message, options }); return options.messageId; },
    readMessages: async () => {},
    sendPresenceUpdate: async () => {},
    groupMetadata: async () => ({ participants: [] }),
  };
}

function reset() {
  polls.reset();
  groupAgent.resetHistories();
}

test("polling terbaca sebagai teks dan suara anggota terbuka & terekap (LID)", () => {
  reset();
  const { message } = pollMessage("Makan di mana?", ["Bakso", "Mie ayam", "Nasi kuning"]);
  assert.equal(polls.pollText(polls.pollFromMessage(message)), '[polling: "Makan di mana?" · pilihan: Bakso | Mie ayam | Nasi kuning · pilih satu]');
  const poll = polls.register({ chatId: GROUP, key: { id: "P1", remoteJid: GROUP, participant: `${CREATOR_LID.replace("@", ":3@")}` }, message, creatorJids: [CREATOR_LID, "628111@s.whatsapp.net"], creatorName: "Aldo" });
  const encrypted = polls.encryptVote(Buffer.from(poll.secret, "base64"), { pollId: "P1", creatorJid: CREATOR_LID, voterJid: VOTER_LID, optionNames: ["Mie ayam"] });
  const update = { pollCreationMessageKey: { id: "P1", remoteJid: GROUP, participant: CREATOR_LID }, vote: encrypted };
  // Kunci salah (bentuk JID lain dicoba dulu) tetap terbuka lewat kandidat berikutnya.
  const result = polls.recordVote({ update, voterJids: ["628444@s.whatsapp.net", VOTER_LID], voterId: "628444", voterName: "Mira" });
  assert.deepEqual(result.options, ["Mie ayam"]);
  const summary = polls.summary(polls.get("P1"));
  assert.equal(summary.total_voters, 1);
  assert.deepEqual(summary.results.find((row) => row.option === "Mie ayam").voters, ["Mira"]);
  // Pilihan kosong = suara dicabut.
  const retract = polls.encryptVote(Buffer.from(poll.secret, "base64"), { pollId: "P1", creatorJid: CREATOR_LID, voterJid: VOTER_LID, optionNames: [] });
  polls.recordVote({ update: { ...update, vote: retract }, voterJids: [VOTER_LID], voterId: "628444" });
  assert.equal(polls.summary(polls.get("P1")).total_voters, 0);
  polls.writeNow();
  assert.equal(fs.statSync(process.env.POLLS_FILE).mode & 0o777, 0o600);
});

test("suara Grad: terenkripsi untuk LID Grad, bisa dibuka Baileys, dikirim sebagai poll vote", async () => {
  reset();
  const { message, secret } = pollMessage("Libur ke mana?", ["Pantai", "Gunung"]);
  polls.register({ chatId: GROUP, key: { id: "P2", remoteJid: GROUP, participant: CREATOR_LID }, message, creatorJids: [CREATOR_LID] });
  const sock = makeSock();
  const control = groupAgent.makePollControl({ chatId: GROUP, historyKey: GROUP });
  polls.setSocket(() => sock);
  assert.match((await control.vote({ options: ["Kota"] })).error, /tidak ada/);
  const out = await control.vote({ options: ["pantai"] });
  assert.deepEqual(out.voted, ["Pantai"]);
  const [relay] = sock.relayed;
  assert.equal(relay.jid, GROUP);
  assert.equal(relay.options.additionalAttributes.type, "poll");
  assert.deepEqual(relay.options.additionalNodes, [{ tag: "meta", attrs: { polltype: "vote", content_type: "add_on" } }]);
  const update = relay.message.pollUpdateMessage;
  assert.deepEqual(update.pollCreationMessageKey, { remoteJid: GROUP, fromMe: false, id: "P2", participant: CREATOR_LID });
  const vote = decryptPollVote(update.vote, { pollCreatorJid: CREATOR_LID, pollMsgId: "P2", pollEncKey: secret, voterJid: "777888999@lid" });
  assert.equal(Buffer.from(vote.selectedOptions[0]).toString("hex"), polls.hashOption("Pantai").toString("hex"));
  // Satu suara saja, sejenis dengan pembuat (LID), plus metadata kosong & content_type add_on.
  assert.equal(sock.relayed.length, 1);
  assert.deepEqual(update.metadata, {});
  assert.deepEqual((await control.results({})).your_vote, ["Pantai"]);
  assert.match((await control.vote({ options: ["Pantai", "Gunung"] })).error, /hanya boleh memilih 1/);
  // Pemilihan orang / uang bersama: ditolak di kode walau model ingin memilih.
  polls.register({ chatId: GROUP, key: { id: "P3", remoteJid: GROUP, participant: CREATOR_LID }, message: pollMessage("Pemilihan ketua kelas", ["Aldo", "Mira"]).message, creatorJids: [CREATOR_LID] });
  const before = sock.relayed.length;
  assert.match((await control.vote({ options: ["Aldo"] })).error, /pemilihan orang atau uang/);
  assert.equal(sock.relayed.length, before);
});

test("GLM membuat polling lewat tool: polling sungguhan terkirim, tercatat di riwayat, tanpa teks pilihan ulang", async () => {
  reset();
  const mock = await createMockOpenRouter({
    chat: [
      { content: null, tool_calls: [toolCall("create_poll", { question: "Main jam berapa?", options: ["19.00", "20.00", "21.00"] })] },
      "udh",
    ],
  }).start();
  try {
    const sock = makeSock();
    polls.setSocket(() => sock);
    await groupAgent.processGroupMessage({ sock, message: { key: { id: "m1", remoteJid: GROUP } }, groupId: GROUP, senderId: "628111222333", senderName: "Rehan", text: "@Grad bikinin polling main jam berapa, 7 8 atau 9 malam", explicitMention: true, replyToBot: false, quotedText: "" });
    assert.ok(mock.state.chat[0].tools.some((tool) => tool.function?.name === "create_poll"));
    const pollSent = sock.sent.find((item) => item.poll);
    assert.deepEqual(pollSent.poll, { name: "Main jam berapa?", values: ["19.00", "20.00", "21.00"], selectableCount: 1 });
    assert.equal(pollSent.jid, GROUP);
    assert.ok(groupAgent.getHistory(GROUP).some((entry) => entry.is_bot && entry.text.startsWith('[polling: "Main jam berapa?"')));
    const poll = polls.latestInChat(GROUP);
    assert.equal(poll.from_me, true);
    // Pembuat boleh ikut memilih di polling sendiri (seperti di WhatsApp).
    const own = await groupAgent.makePollControl({ chatId: GROUP, historyKey: GROUP }).vote({ options: ["19.00"] });
    assert.deepEqual(own.voted, ["19.00"]);
    const update = sock.relayed.at(-1).message.pollUpdateMessage;
    assert.deepEqual(update.pollCreationMessageKey, { remoteJid: GROUP, fromMe: true, id: poll.id });
    const decoded = decryptPollVote(update.vote, { pollCreatorJid: "777888999@lid", pollMsgId: poll.id, pollEncKey: Buffer.from(poll.secret, "base64"), voterJid: "777888999@lid" });
    assert.equal(decoded.selectedOptions.length, 1);
  } finally {
    await mock.stop();
  }
});

test("polling V3 'pilih satu atau lebih' dibaca sebagai boleh banyak; jeda tunggu dibatasi total", () => {
  const message = { messageContextInfo: { messageSecret: crypto.randomBytes(32) }, pollCreationMessageV3: { name: "Banana is", options: [{ optionName: "Blue" }, { optionName: "Red" }], selectableOptionsCount: 0 } };
  assert.equal(polls.pollFromMessage(message).selectable, 0);
  const now = Date.now();
  assert.equal(groupAgent.debounceDelay(now, 3_500, 12_000), 3_500);
  assert.ok(groupAgent.debounceDelay(now - 10_000, 3_500, 12_000) <= 2_000, "pesan beruntun lama tidak menunda tanpa batas");
  assert.equal(groupAgent.debounceDelay(now - 20_000, 3_500, 12_000), 0);
});

test("polling format baru (pollCreationMessageV5 = FutureProofMessage) tetap terbaca beserta kuncinya", () => {
  const message = { pollCreationMessageV5: { message: { messageContextInfo: { messageSecret: crypto.randomBytes(32) }, pollCreationMessage: { name: "Vote biru", options: [{ optionName: "Biru" }, { optionName: "Merah" }], selectableOptionsCount: 0 } } } };
  const poll = polls.pollFromMessage(message);
  assert.equal(poll.name, "Vote biru");
  assert.equal(poll.selectable, 0);
  assert.ok(poll.secret?.length === 32);
});

test("orang memainkan suara (naik turun/acak) → satu baris riwayat setelah tenang, lengkap dengan urutannya", async () => {
  reset();
  const { message, secret } = pollMessage("Makan apa?", ["Bakso", "Mie", "Soto"]);
  polls.register({ chatId: GROUP, key: { id: "P9", remoteJid: GROUP, participant: CREATOR_LID }, message, creatorJids: [CREATOR_LID] });
  const settled = [];
  polls.setSettleHandler((item) => settled.push(item));
  const update = (option) => ({ pollCreationMessageKey: { id: "P9", remoteJid: GROUP, participant: CREATOR_LID }, vote: polls.encryptVote(secret, { pollId: "P9", creatorJid: CREATOR_LID, voterJid: VOTER_LID, optionNames: option ? [option] : [] }) });
  const t0 = Date.now();
  for (const [i, option] of ["Bakso", "Mie", null, "Soto", "Bakso"].entries()) {
    const result = polls.recordVote({ update: update(option), voterJids: [VOTER_LID], voterId: "628444", voterName: "Mira" });
    polls.noteVoteActivity({ poll: result.poll, voterId: "628444", options: result.options, at: t0 + i * 5_000, context: { historyKey: GROUP } });
  }
  assert.equal(settled.length, 0, "masih menunggu tenang");
  polls.settleAll();
  assert.equal(settled.length, 1);
  assert.equal(settled[0].text, '[gonta-ganti pilihan 5× dalam 20 dtk di polling "Makan apa?" ("Bakso" → "Mie" → (kosong) → "Soto" → "Bakso"), lalu berhenti di "Bakso" · hasil sementara: Bakso 1, Mie 0, Soto 0]');
  // Sekali klik = kalimat biasa.
  polls.noteVoteActivity({ poll: polls.get("P9"), voterId: "628555", options: ["Soto"], context: { historyKey: GROUP } });
  polls.settleAll();
  assert.match(settled[1].text, /^\[memilih "Soto" di polling "Makan apa\?"/);
  polls.setSettleHandler(null);
});
