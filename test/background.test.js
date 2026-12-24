const { setupIsolatedTestEnv } = require("./helpers/test-env");
const { cleanup } = setupIsolatedTestEnv("wa-test-background-");
process.env.AI_DEBOUNCE_MS = "0";
process.env.AI_DEBOUNCE_DIRECT_MS = "0";
process.env.AI_HUMAN_DELAY_SCALE = "0";

const test = require("node:test");
const assert = require("node:assert");
const { createMockOpenRouter, toolCall } = require("./helpers/mock-openrouter");
const groupAgent = require("../ai/group-agent");
const background = require("../ai/agent/background");

test.after(() => cleanup());

// Rombak 21 Des: Grad mendelegasikan pekerjaan ke subagent (delegasi aktif di tes ini).
function withDelegation(fn) {
  return async () => {
    process.env.AGENT_DELEGATE = "true";
    try { await fn(); } finally { process.env.AGENT_DELEGATE = "false"; }
  };
}

const GROUP = "120363321000111@g.us";
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function makeSock() {
  const sent = [];
  return {
    sent,
    sendMessage: async (jid, content, options) => { sent.push({ jid, ...content, options }); return { key: { id: `b${sent.length}` } }; },
    readMessages: async () => {},
    sendPresenceUpdate: async () => {},
  };
}

let counter = 0;
const args = (sock, text, extra = {}) => ({ sock, message: { key: { id: `r${++counter}`, remoteJid: GROUP } }, groupId: GROUP, senderId: "628111222333", senderName: "Bimo", text, explicitMention: true, replyToBot: false, quotedText: "", ...extra });

async function until(check, timeoutMs = 5_000) {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > timeoutMs) throw new Error("timeout menunggu");
    await sleep(20);
  }
}

const toolNames = (request) => (request?.tools || []).map((t) => t.function?.name || t.type);

test("delegasi: Grad tanpa alat berat melempar tugas, subagent bekerja dengan kandang, Grad menyampaikan hasil me-reply permintaan", withDelegation(async () => {
  background.reset();
  groupAgent.resetHistories();
  const mock = await createMockOpenRouter({
    chat: [
      { content: null, tool_calls: [toolCall("delegate_task", { goal: "bandingkan 5 HP flagship 2026 dan buat tabel ringkas" })] },
      "oke bentar",
      "nih: termurah *S26* Rp12 jt",
    ],
    subagent: [{ content: "Laporan: 5 HP dibandingkan. Termurah S26 (Rp12 jt). Tidak ada file.", delayMs: 100 }],
  }).start();
  try {
    const sock = makeSock();
    const request = args(sock, "@Grad bandingin 5 hp flagship 2026 lengkap ya");
    const ack = await groupAgent.processGroupMessage(request);
    assert.equal(ack.action, "reply");
    assert.equal(sock.sent[0].text, "oke bentar");

    const gradTools = toolNames(mock.state.chat[0]);
    assert.ok(gradTools.includes("delegate_task"), "Grad punya delegate_task");
    for (const heavy of ["run_python", "media_edit", "read_document", "web_fetch", "exec"]) assert.ok(!gradTools.includes(heavy), `Grad tidak memegang ${heavy}`);
    assert.match(JSON.stringify(mock.state.chat[0].messages[0]), /PEMBAGIAN KERJA/);

    await until(() => sock.sent.some((s) => /termurah \*S26\*/.test(s.text || "")));
    const result = sock.sent.find((s) => /termurah \*S26\*/.test(s.text || ""));
    assert.equal(result.options.quoted.key.id, request.message.key.id, "hasil me-reply permintaan asli");
    assert.ok(!sock.sent.some((s) => /^Laporan:/.test(s.text || "")), "laporan mentah subagent tidak dikirim; Grad yang menyampaikan");

    const subagentRequest = mock.state.subagent[0];
    assert.ok(subagentRequest, "subagent mendapat prompt kerja");
    const subTools = toolNames(subagentRequest);
    for (const name of ["exec", "write_file", "submit_file", "message_grad"]) assert.ok(subTools.includes(name), `subagent punya ${name}`);
    for (const name of ["delegate_task", "subagents", "react", "send_sticker", "stay_silent"]) assert.ok(!subTools.includes(name), `subagent tidak punya ${name}`);
    const review = mock.state.chat.at(-1);
    assert.match(JSON.stringify(review.messages), /Permintaan ASLI Bimo[\s\S]*bandingin 5 hp flagship 2026 lengkap ya/);
    assert.deepEqual(toolNames(review), ["continue_subagent", "deliver_result"]);
    await until(() => background.listForChat(GROUP).length === 0);
  } finally {
    await mock.stop();
  }
}));

test("subagent bertanya lewat Grad, peminta me-reply, jawabannya masuk ke subagent (bukan dinilai Grad)", withDelegation(async () => {
  background.reset();
  groupAgent.resetHistories();
  const mock = await createMockOpenRouter({
    chat: [
      { content: null, tool_calls: [toolCall("delegate_task", { goal: "bikin poster acara" })] },
      "",
      '{"to_chat": "posternya mau biru atau merah?", "to_subagent": "udah kutanyain, tunggu", "ask_user": true}',
      "udh jadi, biru",
    ],
    subagent: [
      { content: null, tool_calls: [toolCall("message_grad", { message: "warna dasar posternya apa? biru atau merah?", kind: "question" })], delayMs: 150 },
      { content: null, tool_calls: [toolCall("wait_for_user", { timeout_sec: 30 })] },
      "Laporan: poster dibuat warna biru sesuai jawaban peminta.",
    ],
  }).start();
  try {
    const sock = makeSock();
    await groupAgent.processGroupMessage(args(sock, "@Grad bikinin poster acara"));
    await until(() => sock.sent.some((s) => s.text === "posternya mau biru atau merah?"));
    const question = sock.sent.find((s) => s.text === "posternya mau biru atau merah?");
    const questionId = `b${sock.sent.indexOf(question) + 1}`;
    await until(() => background.tasks.size && [...background.tasks.values()][0].waitingSince > 0);

    const evaluationsBefore = mock.state.decisions.length;
    const answer = args(sock, "biru aja", { explicitMention: false, message: { key: { id: "jawab1", remoteJid: GROUP }, message: { extendedTextMessage: { text: "biru aja", contextInfo: { stanzaId: questionId } } } } });
    const routed = await groupAgent.processGroupMessage(answer);
    assert.equal(routed.action, "to_subagent");
    assert.equal(mock.state.decisions.length, evaluationsBefore, "jawaban untuk subagent tidak dinilai Decider");

    await until(() => sock.sent.some((s) => s.text === "udh jadi, biru"));
    const subagentFinal = mock.state.subagent.find((c) => JSON.stringify(c.messages).includes("biru aja"));
    assert.ok(subagentFinal, "jawaban peminta sampai ke loop subagent");
  } finally {
    await mock.stop();
  }
}));

test("pembatalan: hasil subagent yang dibatalkan tidak dikirim; batas tugas per chat", async () => {
  background.reset();
  groupAgent.resetHistories();
  const mock = await createMockOpenRouter({ chat: [{ content: "hasil yang tidak boleh terkirim", delayMs: 400 }] }).start();
  try {
    const sock = makeSock();
    const control = groupAgent.makeBackgroundControl({ chatId: GROUP, historyKey: GROUP, isDm: false, latestMessage: { sender: "Bimo", sender_id: "628111" }, requestRef: null, sock });
    const first = control.start({ goal: "riset panjang A" });
    const second = control.start({ goal: "riset panjang B" });
    assert.ok(first.ok && second.ok);

    assert.deepEqual(control.list().map((t) => t.goal), ["riset panjang A", "riset panjang B"]);
    assert.equal(control.cancel(first.id).ok, true);
    assert.equal(control.cancel(second.id).ok, true);
    await sleep(700);
    assert.ok(!sock.sent.some((s) => /tidak boleh terkirim/.test(s.text || "")));
  } finally {
    await mock.stop();
  }
});

test("AGENT_DELEGATE=false: Grad memegang alat berat sendiri seperti dulu", async () => {
  const { toolNamesFor } = require("../ai/agent/tools");
  const ctx = { background: { start() {} }, python: { run() {} }, role: "grad" };
  assert.ok(toolNamesFor(ctx).includes("run_python"));
  process.env.AGENT_DELEGATE = "true";
  try {
    assert.ok(!toolNamesFor(ctx).includes("run_python"));
    assert.ok(toolNamesFor(ctx).includes("delegate_task"));
    // Tanpa jalur delegasi (fitur latar mati) alat berat tetap dipegang Grad.
    assert.ok(toolNamesFor({ python: { run() {} }, role: "grad" }).includes("run_python"));
  } finally {
    process.env.AGENT_DELEGATE = "false";
  }
});

const deliver = (text, extra = {}) => ({ content: null, tool_calls: [toolCall("deliver_result", { text, outcome: "success", ...extra })] });

test("Grad memeriksa hasil: belum sesuai → sesi yang sama disuruh lanjut, chat dikabari jujur lewat dua pesan pendek", withDelegation(async () => {
  background.reset();
  groupAgent.resetHistories();
  const mock = await createMockOpenRouter({
    chat: [
      { content: null, tool_calls: [toolCall("delegate_task", { goal: "potong lembar jadi 12 stiker" })] },
      "oke bentar",
      { content: null, tool_calls: [toolCall("continue_subagent", { instruction: "baru 6 stiker, harus 12", handed_over: "subagent udah nyerahin 6 stiker", problem: "kurang 6 lagi, kusuruh lanjutin dulu" })] },
      deliver("nih 12"),
    ],
    subagent: ["STATUS: sebagian\n6 stiker jadi", "STATUS: berhasil\n12 stiker jadi"],
  }).start();
  try {
    const sock = makeSock();
    await groupAgent.processGroupMessage(args(sock, "@Grad buat ini jadi stiker satu persatu"));
    await until(() => sock.sent.some((s) => s.text === "nih 12"));
    assert.equal(mock.state.subagent.length, 2);
    const second = JSON.stringify(mock.state.subagent[1].messages);
    assert.match(second, /6 stiker jadi[\s\S]*baru 6 stiker, harus 12/, "transkrip putaran pertama ikut");
    assert.deepEqual(sock.sent.map((s) => s.text).filter(Boolean), ["oke bentar", "subagent udah nyerahin 6 stiker", "kurang 6 lagi, kusuruh lanjutin dulu", "nih 12"]);
  } finally {
    await mock.stop();
  }
}));

test("gagal di putaran pertama selalu dicoba lagi walau Grad mau langsung mengabari gagal", withDelegation(async () => {
  background.reset();
  groupAgent.resetHistories();
  const mock = await createMockOpenRouter({
    chat: [
      { content: null, tool_calls: [toolCall("delegate_task", { goal: "potong stiker" })] },
      "oke bentar",
      deliver("gagal nih", { outcome: "failed" }),
      deliver("nih jadi"),
    ],
    subagent: ["STATUS: gagal\ntidak bisa", "STATUS: berhasil\njadi"],
  }).start();
  try {
    const sock = makeSock();
    await groupAgent.processGroupMessage(args(sock, "@Grad potong stiker ini"));
    await until(() => sock.sent.some((s) => s.text === "nih jadi"));
    assert.equal(mock.state.subagent.length, 2);
    assert.ok(!sock.sent.some((s) => /gagal/.test(s.text || "")));
  } finally {
    await mock.stop();
  }
}));

test("'buat ulang' melanjutkan sesi yang sudah selesai: Grad melihat daftar sesi, transkrip lama dipakai lagi", withDelegation(async () => {
  background.reset();
  groupAgent.resetHistories();
  const mock = await createMockOpenRouter({
    chat: [{ content: null, tool_calls: [toolCall("delegate_task", { goal: "bikin poster" })] }, "oke", deliver("nih posternya"), "x"],
    subagent: ["STATUS: berhasil\nposter merah di /work/out/poster.png"],
  }).start();
  try {
    const sock = makeSock();
    await groupAgent.processGroupMessage(args(sock, "@Grad bikin poster"));
    await until(() => background.listForChat(GROUP).length === 0 && sock.sent.some((s) => s.text === "nih posternya"));
    const { id } = background.recentForChat(GROUP)[0];
    mock.script.chat.splice(0, mock.script.chat.length, { content: null, tool_calls: [toolCall("subagents", { action: "send", id, message: "ulang, warnanya biru" })] }, "oke", deliver("nih yg biru"));
    mock.script.subagent.splice(0, mock.script.subagent.length, "STATUS: berhasil\nposter biru");
    await groupAgent.processGroupMessage(args(sock, "@Grad buat ulang, biru"));
    await until(() => sock.sent.some((s) => s.text === "nih yg biru"));
    const gradPrompt = mock.state.chat.find((c) => JSON.stringify(c.messages).includes("Subagent-mu di chat ini"));
    assert.ok(JSON.stringify(gradPrompt.messages).includes(id), "id sesi ada di prompt Grad");
    assert.match(JSON.stringify(mock.state.subagent.at(-1).messages), /poster merah di[\s\S]*ulang, warnanya biru/);
    assert.equal(background.recentForChat(GROUP).length, 1, "satu sesi, bukan tugas baru");
  } finally {
    await mock.stop();
  }
}));

test("restart: sesi yang masih jalan dilanjutkan dari transkrip di disk, hasil tetap me-reply permintaan", withDelegation(async () => {
  background.reset();
  groupAgent.resetHistories();
  const mock = await createMockOpenRouter({
    chat: [deliver("jadi juga")],
    subagent: [{ content: null, tool_calls: [toolCall("write_file", { path: "catatan.txt", content: "langkah 1" })] }, { content: "tidak sampai", delayMs: 800 }],
  }).start();
  try {
    const sock = makeSock();
    const control = groupAgent.makeBackgroundControl({ chatId: GROUP, historyKey: GROUP, isDm: false, latestMessage: { sender: "Bimo", sender_id: "628111", text: "kerjain" }, requestRef: { key: { id: "REQ9", remoteJid: GROUP }, message: { conversation: "kerjain" } }, sock });
    control.start({ goal: "tugas panjang" });
    await until(() => mock.state.subagent.length === 2);
    background.reset({ wipe: false }); // proses mati
    mock.script.subagent.splice(0, mock.script.subagent.length, "STATUS: berhasil\nselesai");
    assert.equal(groupAgent.resumeSubagents(sock), 1);
    await until(() => sock.sent.some((s) => s.text === "jadi juga"));
    assert.match(JSON.stringify(mock.state.subagent.at(-1).messages), /langkah 1[\s\S]*sempat terputus/);
    assert.equal(sock.sent.find((s) => s.text === "jadi juga").options.quoted.key.id, "REQ9");
    assert.equal(sock.sent.filter((s) => s.text).length, 1);
  } finally {
    await mock.stop();
  }
}));

test("arahan saat subagent jalan masuk ke langkah berikutnya; orang lain ditolak", withDelegation(async () => {
  background.reset();
  groupAgent.resetHistories();
  const mock = await createMockOpenRouter({
    chat: [deliver("beres")],
    subagent: [{ content: "STATUS: berhasil\nmerah", delayMs: 200 }, "STATUS: berhasil\nbiru"],
  }).start();
  try {
    const sock = makeSock();
    groupAgent.resumeSubagents(sock); // soket terbaru
    const control = (sender, id) => groupAgent.makeBackgroundControl({ chatId: GROUP, historyKey: GROUP, isDm: false, latestMessage: { sender, sender_id: id, text: "x" }, requestRef: null, sock });
    const { id } = control("Bimo", "628111").start({ goal: "bikin logo" });
    await sleep(60);
    assert.match((await control("Sari", "628222").send({ id, message: "batalin aja" })).error, /milik Bimo/);
    assert.equal(control("Bimo", "628111").send({ id, message: "jadinya biru" }).ok, true);
    await until(() => sock.sent.some((s) => s.text === "beres"));
    assert.match(JSON.stringify(mock.state.subagent[1].messages), /ARAHAN dari Grad[^"]*jadinya biru/);
    assert.equal(mock.state.chat.length, 1, "hasil basi (merah) tidak diperiksa/dikirim");
  } finally {
    await mock.stop();
  }
}));

test("bagi tugas: laporan subagent bantuan masuk ke induk, bukan ke chat; bantuan tidak bisa membagi lagi", withDelegation(async () => {
  background.reset();
  groupAgent.resetHistories();
  const mock = await createMockOpenRouter({
    chat: [deliver("total 3")],
    subagent: [{ content: null, tool_calls: [toolCall("spawn_helper", { goal: "hitung bagian A" })] }, "STATUS: berhasil\nA = 3", "STATUS: berhasil\ntotal 3"],
  }).start();
  try {
    const sock = makeSock();
    groupAgent.resumeSubagents(sock); // soket terbaru
    const control = groupAgent.makeBackgroundControl({ chatId: GROUP, historyKey: GROUP, isDm: false, latestMessage: { sender: "Bimo", sender_id: "628111", text: "hitung" }, requestRef: null, sock });
    control.start({ goal: "hitung semuanya" });
    await until(() => sock.sent.some((s) => s.text === "total 3"));
    const helper = mock.state.subagent.find((c) => /SUBAGENT bantuan/.test(c.messages[0].content));
    for (const name of ["spawn_helper", "submit_file", "message_grad"]) assert.ok(!toolNames(helper).includes(name), name);
    assert.ok(mock.state.subagent.some((c) => /LAPORAN subagent bantuan/.test(JSON.stringify(c.messages))));
    assert.equal(sock.sent.filter((s) => s.text).length, 1);
  } finally {
    await mock.stop();
  }
}));

test("subagent lupa menyerahkan file → Grad mengambil sendiri dari /work/out dan mengirimnya; path di luar daftar diabaikan", { skip: !require("../ai/agent/kandang").isAvailable() && "bubblewrap tidak tersedia" }, withDelegation(async () => {
  background.reset();
  groupAgent.resetHistories();
  const mock = await createMockOpenRouter({
    chat: [deliver("nih", { add_files: ["/work/out/hasil.csv", "/etc/passwd", "/work/../.env"] })],
    subagent: [{ content: null, tool_calls: [toolCall("write_file", { path: "out/hasil.csv", content: "a,b" })] }, "STATUS: berhasil\nada di /work/out/hasil.csv"],
  }).start();
  try {
    const sock = makeSock();
    groupAgent.resumeSubagents(sock);
    groupAgent.makeBackgroundControl({ chatId: GROUP, historyKey: GROUP, isDm: false, latestMessage: { sender: "Bimo", sender_id: "628111", text: "bikin csv" }, requestRef: null, sock }).start({ goal: "bikin csv" });
    await until(() => sock.sent.some((s) => s.document));
    assert.match(JSON.stringify(mock.state.chat[0].messages), /BELUM diserahkan[^"]*\/work\/out\/hasil\.csv/);
    assert.deepEqual(sock.sent.filter((s) => s.document).map((s) => s.fileName), ["hasil.csv"]);
    assert.equal(mock.state.subagent.length, 2, "subagent tidak perlu disuruh lagi");
  } finally {
    await mock.stop();
  }
}));

test("antrean: tugas ke-4 di grup menunggu lalu jalan sendiri; slot bantuan selalu tersisa; antrean penuh ditolak", async () => {
  background.reset();
  const release = [];
  const order = [];
  const run = (task) => { order.push(task.goal); return new Promise((resolve) => release.push(resolve)); };
  const start = (goal, extra = {}) => background.start({ chatId: GROUP, historyKey: GROUP, goal, requesterId: "1", requesterName: "A", run, ...extra });
  const first = start("a"); start("b"); start("c");
  const fourth = start("d");
  assert.equal(fourth.queued, true);
  start("e", { chatId: "lain@g.us" }); // tugas utama ke-4 di seluruh bot
  assert.equal(start("f", { chatId: "lain@g.us" }).queued, true);
  await sleep(10);
  assert.deepEqual(order, ["a", "b", "c", "e"]);
  // Tugas utama mentok, tapi bantuan tetap dapat slot (tidak saling mengunci).
  assert.ok(!start("bantuan", { parent: background.tasks.get(first.id) }).queued);
  release[1]();
  await sleep(10);
  assert.ok(order.includes("d") && !order.includes("f"));
  assert.equal(background.cancel("lain@g.us", background.listForChat("lain@g.us").find((t) => t.goal === "f").id).ok, true, "yang antre bisa dibatalkan");
  for (let i = 0; i < 5; i++) assert.ok(start("x" + i).queued);
  assert.match(start("penuh").error, /penuh/);
  background.reset();
});

test("tugas beres → cara kerjanya disimpan jadi skill setelah hasil terkirim, tugas berikutnya melihatnya", { skip: !require("../ai/agent/kandang").isAvailable() && "bubblewrap tidak tersedia" }, withDelegation(async () => {
  background.reset();
  groupAgent.resetHistories();
  process.env.SKILL_LEARNING = "true";
  const step = (n) => ({ content: null, tool_calls: [toolCall("write_file", { path: `langkah${n}.py`, content: `print(${n})` })] });
  const skill = { name: "hitung_grid", title: "Hitung grid", description: "menghitung isi grid gambar jadi tabel angka", body: "1. Baca gambar.\n2. Deteksi grid dari warna latar.\n3. Tulis tabel.\n".repeat(2) };
  const mock = await createMockOpenRouter({
    chat: [deliver("nih hasilnya"), { content: null, tool_calls: [toolCall("save_skill", skill)] }, deliver("nih lagi")],
    subagent: [step(1), step(2), step(3), "STATUS: berhasil\nselesai", "STATUS: berhasil\nselesai lagi"],
  }).start();
  try {
    const sock = makeSock();
    groupAgent.resumeSubagents(sock);
    const control = groupAgent.makeBackgroundControl({ chatId: GROUP, historyKey: GROUP, isDm: false, latestMessage: { sender: "Bimo", sender_id: "628111", text: "hitung" }, requestRef: null, sock });
    control.start({ goal: "hitung grid" });
    const learned = require("../ai/skills/learned");
    await until(() => learned.list().some((item) => item.name === "hitung_grid"));
    assert.deepEqual(sock.sent.map((s) => s.text).filter(Boolean), ["nih hasilnya"], "belajar tidak mengirim apa pun ke chat");
    control.start({ goal: "hitung grid lain" });
    await until(() => sock.sent.some((s) => s.text === "nih lagi"));
    assert.match(JSON.stringify(mock.state.subagent.at(-1).messages), /hitung_grid: menghitung isi grid[^"]*\[pengalamanmu\]/);
  } finally {
    process.env.SKILL_LEARNING = "false";
    await mock.stop();
  }
}));
