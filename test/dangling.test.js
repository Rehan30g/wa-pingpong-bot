const { setupIsolatedTestEnv } = require("./helpers/test-env");
const { cleanup } = setupIsolatedTestEnv("wa-test-dangling-");
process.env.AI_HUMAN_DELAY_SCALE = "0";
process.env.AI_DEBOUNCE_MS = "0";
// Jam tenang dimatikan supaya hasil tes tidak bergantung jam berapa tes dijalankan.
process.env.AI_AGENT_QUIET_START = "0";
process.env.AI_AGENT_QUIET_END = "0";

const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const { createMockOpenRouter } = require("./helpers/mock-openrouter");
const dangling = require("../ai/agent/dangling");
const features = require("../ai/features");
const proactive = require("../ai/agent/proactive");
const groupAgent = require("../ai/group-agent");

test.after(() => cleanup());

const GROUP = "120363777000333@g.us";
const ARKA = "628111000001";
const REHAN = "628111000002";
const MINUTE = 60_000;

function makeSock() {
  const sent = [];
  return {
    sent,
    sendMessage: async (jid, content, options) => { sent.push({ jid, ...content, options }); return { key: { id: `b${sent.length}` } }; },
    readMessages: async () => {},
    sendPresenceUpdate: async () => {},
  };
}

function reset(mode = "shadow") {
  process.env.AGENT_DANGLING_MODE = mode;
  dangling.reset();
  groupAgent.resetHistories();
  proactive.reset();
  try { fs.unlinkSync(process.env.DANGLING_LOG_FILE); } catch {}
  try { fs.unlinkSync(process.env.FEATURES_FILE); } catch {}
  features.resetCache();
}

let seq = 0;
function say(sock, senderId, senderName, text, extra = {}) {
  return groupAgent.processGroupMessage({
    sock, groupId: GROUP, senderId, senderName, text, explicitMention: false, replyToBot: false, quotedText: "",
    message: { key: { id: `m${++seq}`, remoteJid: GROUP, participant: `${senderId}@s.whatsapp.net` } }, ...extra,
  });
}

const YES = JSON.stringify({ tanggapi: true, jenis: "minta_pendapat", status: "belum_ditanggapi", alasan: "Arka minta pendapat soal nama usaha, belum ada yang jawab", draf: "nama kedua lebih gampang diingat sih, yang pertama kepanjangan. targetnya anak sekolah atau umum?" });
const NO = JSON.stringify({ tanggapi: false, jenis: "update", status: "belum_ditanggapi", alasan: "cuma update, tidak minta tanggapan", draf: null });

test("suhu grup: dingin ≤2 pesan, hangat ≤12, panas >12", () => {
  assert.equal(dangling.heatLevel(0), "dingin");
  assert.equal(dangling.heatLevel(2), "dingin");
  assert.equal(dangling.heatLevel(3), "hangat");
  assert.equal(dangling.heatLevel(12), "hangat");
  assert.equal(dangling.heatLevel(13), "panas");
});

test("shadow: rentetan minta pendapat tanpa balasan → perencana dinilai, draf dicatat, TIDAK ada yang terkirim", async () => {
  reset("shadow");
  const mock = await createMockOpenRouter({ decision: { choice: "ignore", confidence: 0.9 }, chat: ["(tidak dipakai)"] }).start();
  mock.script.planner = [YES];
  try {
    const sock = makeSock();
    await say(sock, ARKA, "Arka", "guys gw lagi mikir nama buat usaha jualan kopi gw");
    await say(sock, ARKA, "Arka", "antara Kopi Senja Timur atau Kopsen, enaknya yang mana buat branding");
    const [waiting] = dangling.pending(GROUP);
    assert.equal(waiting.lines, 2, "dua pesan beruntun = satu rentetan");
    assert.equal(waiting.level, "dingin");
    const sentBefore = sock.sent.filter((m) => m.text).length;
    const record = await dangling.evaluate(GROUP, ARKA);
    assert.equal(record.outcome, "tanggapi");
    assert.equal(record.mode, "shadow");
    assert.equal(record.sent, false);
    assert.match(record.draft, /gampang diingat/);
    assert.deepEqual(record.burst.length, 2);
    assert.equal(sock.sent.filter((m) => m.text).length, sentBefore, "shadow tidak mengirim apa pun");
    const prompt = mock.state.planner.at(-1).messages[0].content;
    assert.match(prompt, /Kopi Senja Timur/);
    assert.match(prompt, /dingin/);
    assert.equal(mock.state.planner.at(-1).model, "deepseek/deepseek-v4.1-flash");
    // Tercatat & bisa dinilai owner.
    const [saved] = dangling.listRecords(5);
    assert.equal(saved.id, record.id);
    assert.equal(dangling.rate(record.id, "pas").ok, true);
    assert.equal(dangling.listRecords(5)[0].rating, "pas");
  } finally {
    await mock.stop();
  }
});

test("dibatalkan tanpa perencana: manusia membalas (grup tidak panas), Grad bicara, pesan pendek, atau memanggil Grad", async () => {
  reset("shadow");
  const mock = await createMockOpenRouter({ decision: { choice: "ignore", confidence: 0.9 }, chat: ["oke"] }).start();
  try {
    const sock = makeSock();
    await say(sock, ARKA, "Arka", "gimana menurut kalian kalau gw buka cabang kedua di Abepura?");
    assert.equal(dangling.pending(GROUP).length, 1);
    await say(sock, REHAN, "Rehan", "gas aja");
    assert.equal(dangling.pending(GROUP).length, 0, "dibalas manusia → batal");

    await say(sock, ARKA, "Arka", "ok");
    assert.equal(dangling.pending(GROUP).length, 0, "pesan pendek tanpa tanya bukan kandidat");

    await say(sock, ARKA, "Arka", "@Grad menurutmu cabang kedua bagusnya di mana?", { explicitMention: true });
    assert.equal(dangling.pending(GROUP).filter((c) => c.sender === "Arka").length, 0, "memanggil Grad = jalur biasa");

    await say(sock, ARKA, "Arka", "terus soal harga, naikin 2rb atau tetap aja ya");
    assert.equal(dangling.pending(GROUP).length, 1);
    groupAgent.remember(GROUP, { sender: "Grad", senderId: "BOT", text: "tetap dulu aja", isBot: true });
    assert.equal(dangling.pending(GROUP).length, 0, "Grad sudah bicara → batal");
    assert.equal(mock.state.planner.length, 0, "tidak ada panggilan perencana");
  } finally {
    await mock.stop();
  }
});

test("grup panas: obrolan lain tidak membatalkan (bisa tertimbun), tapi kutipan/tag ke pengirim membatalkan", async () => {
  reset("shadow");
  const mock = await createMockOpenRouter({ decision: { choice: "ignore", confidence: 0.9 }, chat: ["oke"] }).start();
  try {
    const sock = makeSock();
    for (let i = 0; i < 14; i++) await say(sock, i % 2 ? REHAN : "628111000003", i % 2 ? "Rehan" : "Natan", `mabar ronde ${i}`);
    await say(sock, ARKA, "Arka", "menurut kalian logo gw mending warna hitam atau coklat?");
    assert.equal(dangling.pending(GROUP)[0].level, "panas");
    await say(sock, REHAN, "Rehan", "anjir kalah lagi");
    await say(sock, "628111000003", "Natan", "sekali lagi");
    assert.equal(dangling.pending(GROUP).length, 1, "tertimbun obrolan lain, kandidat tetap");
    await say(sock, REHAN, "Rehan", "coklat lah", { quotedText: "menurut kalian logo gw mending warna hitam atau coklat?" });
    assert.equal(dangling.pending(GROUP).length, 0, "mengutip pesannya = ditanggapi");
  } finally {
    await mock.stop();
  }
});

test("rem: perencana bilang diam, kuota per orang, muted, fitur sosial mati", async () => {
  reset("shadow");
  const mock = await createMockOpenRouter({ decision: { choice: "ignore", confidence: 0.9 }, chat: ["oke"] }).start();
  try {
    const sock = makeSock();
    mock.script.planner = [NO];
    await say(sock, ARKA, "Arka", "hari ini omzet gw naik 20% dari minggu lalu btw");
    assert.equal((await dangling.evaluate(GROUP, ARKA)).outcome, "diam");

    mock.script.planner = [YES];
    await say(sock, ARKA, "Arka", "enaknya promo beli 2 gratis 1 atau diskon 15%?");
    assert.equal((await dangling.evaluate(GROUP, ARKA)).outcome, "tanggapi");
    await say(sock, ARKA, "Arka", "kalau buka jam 6 pagi kira-kira ada yang beli ga ya?");
    const quota = await dangling.evaluate(GROUP, ARKA);
    assert.equal(quota.outcome, "skip");
    assert.equal(quota.reason, "kuota_orang", "maks 1 per orang per hari");

    reset("shadow");
    proactive.mute(GROUP);
    await say(sock, ARKA, "Arka", "enaknya promo beli 2 gratis 1 atau diskon 15%?");
    assert.equal((await dangling.evaluate(GROUP, ARKA)).reason, "muted");

    reset("shadow");
    features.setGroupFeature(GROUP, "sosial", false, { role: "owner" });
    await say(sock, ARKA, "Arka", "enaknya promo beli 2 gratis 1 atau diskon 15%?");
    assert.equal((await dangling.evaluate(GROUP, ARKA)).reason, "fitur_sosial_mati");
  } finally {
    await mock.stop();
  }
});

test("live: tanggapan ditulis GLM (mode dangling, tanpa tag/jadwal) dan dikirim mengutip pesan terakhir rentetan", async () => {
  reset("live");
  const mock = await createMockOpenRouter({ decision: { choice: "ignore", confidence: 0.9 }, chat: ["Kopsen lebih nempel di kepala. Tapi targetmu anak sekolah atau kantoran?"] }).start();
  mock.script.planner = [YES];
  try {
    const sock = makeSock();
    await say(sock, ARKA, "Arka", "guys gw lagi mikir nama buat usaha jualan kopi gw");
    await say(sock, ARKA, "Arka", "antara Kopi Senja Timur atau Kopsen, enaknya yang mana buat branding");
    const lastKey = `m${seq}`;
    const record = await dangling.evaluate(GROUP, ARKA);
    assert.equal(record.outcome, "tanggapi");
    assert.equal(record.sent, true);
    const reply = sock.sent.filter((m) => m.text).at(-1);
    assert.match(reply.text, /Kopsen lebih nempel/);
    assert.equal(reply.options?.quoted?.key?.id, lastKey, "mengutip pesan terakhir Arka");
    const call = mock.state.chat.at(-1);
    const system = call.messages[0].content;
    const user = call.messages[1].content;
    assert.match(user, /belum ditanggapi siapa pun/);
    assert.match(user, /Arah tanggapan/);
    const tools = (call.tools || []).map((t) => t.function?.name || t.type);
    assert.ok(!tools.includes("schedule") && !tools.includes("remember"), "tanpa jadwal/memori");
    assert.doesNotMatch(system, /tulis @Nama/, "tidak diajari men-tag");
    assert.equal(groupAgent.getHistory(GROUP).at(-1).is_bot, true, "balasan tercatat di riwayat");
  } finally {
    await mock.stop();
  }
});

test("mode off: tidak ada kandidat sama sekali", async () => {
  reset("off");
  const mock = await createMockOpenRouter({ decision: { choice: "ignore", confidence: 0.9 } }).start();
  try {
    await say(makeSock(), ARKA, "Arka", "menurut kalian gw harus buka cabang ga?");
    assert.equal(dangling.pending(GROUP).length, 0);
  } finally {
    await mock.stop();
    process.env.AGENT_DANGLING_MODE = "shadow";
  }
});

test("timer: kandidat dinilai sendiri setelah batas tunggu sesuai suhu", async () => {
  reset("shadow");
  const mock = await createMockOpenRouter({ decision: { choice: "ignore", confidence: 0.9 } }).start();
  mock.script.planner = [NO];
  const realNow = Date.now;
  try {
    await say(makeSock(), ARKA, "Arka", "menurut kalian gw harus buka cabang ga?");
    const [waiting] = dangling.pending(GROUP);
    // dingin: max(settle 3 mnt, tunggu 20 mnt) setelah pesan terakhir.
    assert.ok(Math.abs(waiting.dueAt - realNow() - 20 * MINUTE) < 5_000, "jatuh tempo ±20 menit");
  } finally {
    Date.now = realNow;
    dangling.reset();
    await mock.stop();
  }
});

test("live: Decider mau langsung menyahut pesan yang tidak memanggil Grad → ditunda, baru ditanggapi setelah batas tunggu", async () => {
  reset("live");
  const mock = await createMockOpenRouter({ decision: { choice: "reply", confidence: 0.85 }, chat: ["Kopsen lebih nempel. Targetnya anak sekolah?"] }).start();
  mock.script.planner = [YES];
  try {
    const sock = makeSock();
    const first = await say(sock, ARKA, "Arka", "guys gw lagi mikir nama buat usaha jualan kopi gw");
    const second = await say(sock, ARKA, "Arka", "antara Kopi Senja Timur atau Kopsen, enaknya yang mana buat branding");
    assert.equal(first.action, "deferred");
    assert.equal(second.action, "deferred");
    assert.equal(sock.sent.filter((m) => m.text).length, 0, "tidak menyela di tengah rentetan");
    assert.equal(mock.state.chat.length, 0, "GLM belum dipanggil");
    const record = await dangling.evaluate(GROUP, ARKA);
    assert.equal(record.sent, true);
    assert.equal(sock.sent.filter((m) => m.text).length, 1, "satu tanggapan, bukan satu per pesan");

    // Memanggil Grad langsung tetap dijawab seketika.
    const direct = await say(sock, ARKA, "Arka", "@Grad menurutmu harga 15rb kemahalan ga?", { explicitMention: true });
    assert.equal(direct.action, "reply");
  } finally {
    await mock.stop();
  }
});

test("shadow: perilaku lama tetap (Grad menyahut langsung), tapi kejadiannya dicatat sebagai grad_langsung", async () => {
  reset("shadow");
  const mock = await createMockOpenRouter({ decision: { choice: "reply", confidence: 0.85 }, chat: ["Kopsen sih"] }).start();
  try {
    const sock = makeSock();
    const result = await say(sock, ARKA, "Arka", "antara Kopi Senja Timur atau Kopsen, enaknya yang mana buat branding");
    assert.equal(result.action, "reply");
    const [record] = dangling.listRecords(5);
    assert.equal(record.outcome, "grad_langsung");
    assert.equal(record.text, "Kopsen sih");
    assert.equal(mock.state.planner.length, 0);
  } finally {
    await mock.stop();
  }
});
