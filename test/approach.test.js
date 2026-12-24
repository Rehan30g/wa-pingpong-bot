const { setupIsolatedTestEnv } = require("./helpers/test-env");
const { cleanup } = setupIsolatedTestEnv("wa-test-approach-");
process.env.AI_HUMAN_DELAY_SCALE = "0";
process.env.AI_DEBOUNCE_MS = "0";

const test = require("node:test");
const assert = require("node:assert");
const { createMockOpenRouter } = require("./helpers/mock-openrouter");
const agent = require("../ai/group-agent");
const memoryStore = require("../ai/memory-store");

test.after(() => cleanup());

// Nama & nomor karangan.
const GROUP = "120363777000999@g.us";
const BAYU = "628111000221";
const RIO = "628111000222";

function compactWith(output, seen = []) {
  return {
    chatCompletion: async (request) => {
      seen.push(JSON.parse(request.messages[1].content));
      return { text: JSON.stringify(output) };
    },
  };
}

test("compact menyimpan penilaian Grad per orang dan menulis ulang profil (tidak menumpuk)", async () => {
  agent.resetGroupContext(GROUP);
  for (let i = 0; i < 9; i++) agent.remember(GROUP, { sender: "Bayu", senderId: BAYU, text: `rencana usaha ${i}` });
  const seen = [];
  const first = {
    ops: [{ op: "add", id: 0, kind: "fakta", text: "Bayu merencanakan usaha." }], jev_context: "topik usaha",
    people: [{ phone: BAYU, name: "Bayu", profile: "Menjalankan lapak es teh.", relation: "akrab dengan Grad", approach: "Sering pasang target terlalu optimis; tegur dengan angka, tanpa pemanis." }],
    relationships: [],
  };
  assert.equal(await agent.compactGroupMemory(GROUP, { glmClient: compactWith(first, seen) }), true);
  assert.equal(memoryStore.getPersonForChat(BAYU, GROUP).approach, first.people[0].approach);

  // Compact berikutnya menerima profil lama, lalu hasilnya MENGGANTI (dulu ditempel → berulang).
  for (let i = 0; i < 6; i++) agent.remember(GROUP, { sender: "Bayu", senderId: BAYU, text: `lanjut ${i}` });
  const second = { ...first, people: [{ ...first.people[0], profile: "Menjalankan lapak es teh; buka Senin–Jumat.", approach: "" }] };
  assert.equal(await agent.compactGroupMemory(GROUP, { glmClient: compactWith(second, seen) }), true);
  const prev = seen[1].previous_people.find((p) => p.phone === BAYU);
  assert.equal(prev.profile, "Menjalankan lapak es teh.");
  assert.equal(prev.approach, first.people[0].approach);
  const person = memoryStore.getPersonForChat(BAYU, GROUP);
  assert.equal(person.profile, "Menjalankan lapak es teh; buka Senin–Jumat.");
  assert.equal(person.approach, first.people[0].approach, "approach kosong = penilaian lama tetap");
});

test("penilaian masuk prompt sebagai arahan rahasia; tulisan owner dikunci dari compact", async () => {
  agent.resetGroupContext(GROUP);
  memoryStore.upsertPersonProfile(BAYU, { name: "Bayu", approach: "Sering pasang target terlalu optimis; tegur dengan angka.", sourceChatId: GROUP });
  memoryStore.upsertPersonProfile(RIO, { name: "Rio", approach: "Suka bercanda kasar, boleh dibalas santai.", sourceChatId: "120363000000001@g.us" });
  const mock = await createMockOpenRouter({ chat: ["oke"] }).start();
  try {
    const sock = {
      sendMessage: async () => ({ key: { id: `o${Math.random()}` } }),
      readMessages: async () => {}, sendPresenceUpdate: async () => {}, groupMetadata: async () => ({ participants: [] }),
    };
    agent.remember(GROUP, { sender: "Rio", senderId: RIO, text: "gas" });
    await agent.processGroupMessage({ sock, message: { key: { id: "a1", remoteJid: GROUP } }, groupId: GROUP, senderId: BAYU, senderName: "Bayu", text: "@Grad target omzet gw 1jt sehari", explicitMention: true, replyToBot: false, quotedText: "" });
    const prompt = JSON.stringify(mock.state.chat[0].messages);
    assert.match(prompt, /Cara kamu menghadapi orang-orang ini/);
    assert.match(prompt, /Bayu: Sering pasang target terlalu optimis/);
    // Penilaian Rio dari grup LAIN tidak ikut ke grup ini.
    assert.doesNotMatch(prompt, /bercanda kasar/);
  } finally {
    await mock.stop();
  }

  memoryStore.setPersonApproach(BAYU, GROUP, "Jangan diroasting, dia gampang tersinggung.");
  for (let i = 0; i < 6; i++) agent.remember(GROUP, { sender: "Bayu", senderId: BAYU, text: `x ${i}` });
  await agent.compactGroupMemory(GROUP, { glmClient: compactWith({ ops: [], jev_context: "j", people: [{ phone: BAYU, name: "Bayu", profile: "p", relation: "r", approach: "tebakan model" }], relationships: [] }) });
  assert.equal(memoryStore.getPersonForChat(BAYU, GROUP).approach, "Jangan diroasting, dia gampang tersinggung.");
  memoryStore.setPersonApproach(BAYU, GROUP, "");
  assert.equal(memoryStore.getPersonForChat(BAYU, GROUP).approach, "");
  agent.resetGroupContext(GROUP);
});
