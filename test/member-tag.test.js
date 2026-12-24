const test = require("node:test");
const assert = require("node:assert");
const { proto } = require("@whiskeysockets/baileys");
const memberTag = require("../ai/member-tag");

const GROUP = "120363777000555@g.us";

test("tag anggota: karakter yang tampil di WA, batas 30, hapus", () => {
  assert.deepEqual(memberTag.validateLabel("Grad (AI)_bot"), { label: "Grad (AI)_bot" });
  assert.deepEqual(memberTag.validateLabel("hapus"), { label: "" });
  assert.match(memberTag.validateLabel("bot AI · tanya aku").error, /"·"/);
  assert.match(memberTag.validateLabel("pakai 🤖").error, /"🤖"/);
  assert.match(memberTag.validateLabel("a".repeat(34)).error, /34 karakter, maksimal 30\. Persingkat 4/);
  assert.deepEqual(memberTag.validateLabel("a".repeat(30)), { label: "a".repeat(30) });
});

test("taglive: 1–9 lalu berhenti di teks akhir, bentuk pesan valid, satu jalan per grup", async () => {
  const relayed = [];
  const sock = { relayMessage: async (jid, message, options) => { relayed.push({ jid, message, options }); return "id"; } };
  const first = memberTag.countdown(() => sock, GROUP, { stepMs: 0 });
  assert.match((await memberTag.countdown(() => sock, GROUP, { stepMs: 0 })).error, /masih jalan/);
  const result = await first;
  assert.equal(result.ok, true);
  assert.deepEqual(relayed.map((r) => r.message.protocolMessage.memberLabel.label), ["1", "2", "3", "4", "5", "6", "7", "8", "9", "AI"]);
  const { message, options } = relayed[0];
  assert.equal(message.protocolMessage.type, proto.Message.ProtocolMessage.Type.GROUP_MEMBER_LABEL_CHANGE);
  proto.Message.encode(proto.Message.fromObject(message)).finish();
  assert.deepEqual(options.additionalNodes[0].attrs, { tag_reason: "user_update", appdata: "member_tag" });
  assert.match((await memberTag.countdown(() => sock, GROUP, { stepMs: 0, finalLabel: "AI 🤖" })).error, /tag akhir/);
  const failing = { relayMessage: async () => { throw new Error("server menolak"); } };
  const bad = await memberTag.countdown(() => failing, GROUP, { stepMs: 0 });
  assert.match(bad.error, /menolak/);
});
