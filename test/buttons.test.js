const { setupIsolatedTestEnv } = require("./helpers/test-env");
const { cleanup } = setupIsolatedTestEnv("wa-test-buttons-");
process.env.AI_HUMAN_DELAY_SCALE = "0";
process.env.AI_DEBOUNCE_MS = "0";

const test = require("node:test");
const assert = require("node:assert");
const { proto } = require("@whiskeysockets/baileys");
const { createMockOpenRouter, toolCall } = require("./helpers/mock-openrouter");
const buttons = require("../ai/buttons");
const features = require("../ai/features");
const groupAgent = require("../ai/group-agent");

test.after(() => cleanup());

const GROUP = "120363777000888@g.us";

function makeSock({ failRelay = false } = {}) {
  const sent = [];
  const relayed = [];
  return {
    sent,
    relayed,
    user: { id: "628999000111:7@s.whatsapp.net", lid: "777888999:7@lid" },
    sendMessage: async (jid, content) => { sent.push({ jid, ...content }); return { key: { id: `out${sent.length}`, remoteJid: jid, fromMe: true }, message: { conversation: content.text || "" } }; },
    relayMessage: async (jid, message, options) => {
      if (failRelay) throw new Error("server menolak");
      relayed.push({ jid, message, options });
      return options.messageId;
    },
    readMessages: async () => {},
    sendPresenceUpdate: async () => {},
    groupMetadata: async () => ({ participants: [] }),
  };
}

test("pesan bertombol: bentuk native_flow valid proto, node biz grup vs DM", async () => {
  const spec = buttons.normalizeSpec({ text: "Mau lanjut ke mana?", footer: "eksperimen", buttons: [{ label: "Lanjut" }, { label: "Buka situs", url: "https://example.com" }, { label: "Salin kode", copy: "ABC123" }], list: { button: "Menu", rows: [{ title: "Bakso" }, { title: "Mie", description: "pedas" }] } });
  assert.ok(!spec.error);
  const message = buttons.buildMessage(spec);
  // Harus lolos encode protobuf WA (field salah = error di sini, bukan di HP).
  const decoded = proto.Message.decode(proto.Message.encode(proto.Message.fromObject(message)).finish());
  const flow = decoded.viewOnceMessage.message.interactiveMessage.nativeFlowMessage;
  assert.deepEqual(flow.buttons.map((b) => b.name), ["quick_reply", "cta_url", "cta_copy", "single_select"]);
  assert.equal(JSON.parse(flow.buttons[1].buttonParamsJson).url, "https://example.com");
  assert.equal(JSON.parse(flow.buttons[3].buttonParamsJson).sections[0].rows.length, 2);
  assert.equal(buttons.bizNodes(GROUP).length, 1);
  assert.equal(buttons.bizNodes(GROUP)[0].content[0].attrs.type, "native_flow");
  assert.equal(buttons.bizNodes("628111@s.whatsapp.net").at(-1).tag, "bot");
  assert.match(buttons.normalizeSpec({ text: "x", buttons: [{ label: "a" }, { label: "b" }, { label: "c" }, { label: "d" }] }).error, /maks 3/);
  assert.match(buttons.normalizeSpec({ text: "x", buttons: [{ label: "a", url: "http://x.y" }] }).error, /https/);
  assert.equal(buttons.interactiveText(message), "Mau lanjut ke mana?\n[pesan bertombol · tombol: Lanjut | Buka situs | Salin kode | Bakso | Mie]");

  const sock = makeSock();
  const sent = await buttons.relayDirect(sock, GROUP, message);
  assert.equal(sock.relayed[0].options.additionalNodes[0].tag, "biz");
  assert.equal(sent.key.fromMe, true);
});

test("ketukan tombol terbaca di riwayat (native_flow, list, tombol lama)", () => {
  assert.equal(buttons.responseText({ interactiveResponseMessage: { body: { text: "Lanjut" }, nativeFlowResponseMessage: { name: "quick_reply", paramsJson: '{"id":"grad:1"}' } } }), '[menekan tombol: "Lanjut"]');
  assert.equal(buttons.responseText({ interactiveResponseMessage: { nativeFlowResponseMessage: { paramsJson: '{"id":"grad:2","title":"Bakso"}' } } }), '[menekan tombol: "Bakso"]');
  assert.equal(buttons.responseText({ buttonsResponseMessage: { selectedDisplayText: "Ya" } }), '[menekan tombol: "Ya"]');
  assert.equal(buttons.responseText({ conversation: "halo" }), "");
  const ctx = { stanzaId: "out1", participant: "628999000111@s.whatsapp.net" };
  assert.deepEqual(buttons.responseContext({ interactiveResponseMessage: { contextInfo: ctx } }), ctx);
});

test("send_buttons hanya ditawarkan bila fitur tombol dinyalakan; gagal kirim → teks bernomor", async () => {
  groupAgent.resetHistories();
  const off = await createMockOpenRouter({ chat: ["banyak"] }).start();
  try {
    const sock = makeSock();
    await groupAgent.processGroupMessage({ sock, message: { key: { id: "m0", remoteJid: GROUP } }, groupId: GROUP, senderId: "628111222333", senderName: "Rehan", text: "@Grad bisa bantu apa aja", explicitMention: true, replyToBot: false, quotedText: "" });
    assert.ok(!off.state.chat[0].tools?.some((tool) => tool.function?.name === "send_buttons"), "default mati: tool tidak ditawarkan");
  } finally {
    await off.stop();
  }
  const mock = await createMockOpenRouter({
    chat: [
      { content: null, tool_calls: [toolCall("send_buttons", { text: "Mau dibantu yang mana?", buttons: [{ label: "Cek cuaca" }, { label: "Bikin jadwal" }] })] },
      "oke [[lanjut]] versi tombol udah aku kirim di atas",
    ],
  }).start();
  try {
    buttons.setSender(null);
    features.setGroupFeature(GROUP, "tombol", true, { role: "owner" });
    groupAgent.resetHistories();
    const sock = makeSock({ failRelay: true });
    buttons.setSocket(() => sock);
    await groupAgent.processGroupMessage({ sock, message: { key: { id: "m2", remoteJid: GROUP } }, groupId: GROUP, senderId: "628111222333", senderName: "Rehan", text: "@Grad bisa bantu apa aja", explicitMention: true, replyToBot: false, quotedText: "" });
    assert.ok(mock.state.chat[0].tools.some((tool) => tool.function?.name === "send_buttons"));
    const fallback = sock.sent.find((m) => /1\. Cek cuaca\n2\. Bikin jadwal/.test(m.text || ""));
    assert.ok(fallback, `teks cadangan bernomor terkirim: ${JSON.stringify(sock.sent)}`);
    // Jawaban akhir berupa catatan meta tidak terkirim, dan tidak diganti "Maaf…".
    assert.equal(sock.sent.filter((m) => m.text).length, 1, JSON.stringify(sock.sent));
    assert.ok(groupAgent.getHistory(GROUP).some((entry) => entry.is_bot && /Cek cuaca/.test(entry.text)));
  } finally {
    features.setGroupFeature(GROUP, "tombol", false, { role: "owner" });
    await mock.stop();
  }
});

test("/debug tombol: semua format native_flow lolos proto dan terkirim satu per satu", async () => {
  for (const [index, format] of buttons.DEMO_FORMATS.entries()) {
    const message = buttons.demoMessage(format, index);
    const decoded = proto.Message.decode(proto.Message.encode(proto.Message.fromObject(message)).finish());
    assert.equal(decoded.viewOnceMessage.message.interactiveMessage.nativeFlowMessage.buttons.length, format.buttons.length);
  }
  const sock = makeSock();
  buttons.setSender(null);
  const { results } = await buttons.sendDemo(GROUP, { sock, pauseMs: 0 });
  assert.equal(results.length, buttons.DEMO_FORMATS.length);
  assert.ok(results.every((r) => r.ok));
  assert.equal(sock.relayed.length, buttons.DEMO_FORMATS.length);
  assert.ok(sock.relayed.every((r) => r.options.additionalNodes[0].tag === "biz"));
  const failing = makeSock({ failRelay: true });
  const bad = await buttons.sendDemo(GROUP, { sock: failing, pauseMs: 0 });
  assert.ok(bad.results.every((r) => !r.ok && /menolak/.test(r.error)));
});

test("/debug userask: ketukan pertama menang, ketukan kedua ditolak, >3 pilihan jadi list", async () => {
  const sock = makeSock();
  buttons.setSender(null);
  const sent = await buttons.sendAsk(GROUP, { question: "Makan apa?", options: ["Bakso", "Soto", "Bakso"] }, { sock });
  assert.deepEqual(sent.options, ["Bakso", "Soto"]);
  // Pesan 1 = pertanyaan (teks biasa), pesan 2 = tombol; yang dihapus nanti hanya pesan 2.
  assert.equal(sock.sent[0].text, "Makan apa?");
  assert.deepEqual(sent.questionKey, { id: "out1", remoteJid: GROUP, fromMe: true });
  assert.notDeepEqual(sent.key, sent.questionKey);
  const flow = sock.relayed[0].message.viewOnceMessage.message.interactiveMessage.nativeFlowMessage;
  const ids = flow.buttons.map((b) => JSON.parse(b.buttonParamsJson).id);
  assert.deepEqual(ids, [`ask:${sent.token}:0`, `ask:${sent.token}:1`]);

  const tap = (id, text) => ({ interactiveResponseMessage: { body: { text }, nativeFlowResponseMessage: { name: "quick_reply", paramsJson: JSON.stringify({ id }) } } });
  const hit = buttons.askTap(tap(ids[1], "Soto"));
  assert.deepEqual(hit, { token: sent.token, index: 1 });
  const first = buttons.claimAsk(hit.token, hit.index, "Aldo");
  assert.equal(first.first, true);
  assert.equal(first.option, "Soto");
  assert.deepEqual(first.ask.key, sent.key);
  const second = buttons.claimAsk(sent.token, 0, "Bima");
  assert.equal(second.duplicate, true);
  assert.equal(second.ask.answered.by, "Aldo");
  // Bentuk ketukan dari HP Android sungguhan (28 Nov).
  assert.deepEqual(buttons.askTap({ templateButtonReplyMessage: { selectedId: ids[0], selectedDisplayText: "Bakso", selectedIndex: 0 } }), { token: sent.token, index: 0 });
  assert.equal(buttons.askTap({ conversation: "halo" }), null);
  assert.equal(buttons.askTap(tap("grad:abc", "x")), null);
  assert.equal(buttons.claimAsk("0000000000", 0, "x").unknown, true);

  await buttons.sendAsk(GROUP, { question: "Hari apa?", options: ["Sen", "Sel", "Rab", "Kam"] }, { sock });
  const list = sock.relayed[1].message.viewOnceMessage.message.interactiveMessage.nativeFlowMessage.buttons;
  assert.equal(list[0].name, "single_select");
  assert.equal(JSON.parse(list[0].buttonParamsJson).sections[0].rows.length, 4);
  assert.match((await buttons.sendAsk(GROUP, { question: "x", options: ["a"] }, { sock })).error, /minimal 2/);
});
