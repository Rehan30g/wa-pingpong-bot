// Rombak arsitektur Grad 21 Des 2026: duplex, nada serius/main, tanpa saran/debat,
// ingatan jangka panjang (episode), dan kandang subagent. Nama & nomor di tes ini karangan.
const { setupIsolatedTestEnv } = require("./helpers/test-env");
const { cleanup } = setupIsolatedTestEnv("wa-test-rombak-");
process.env.AI_DEBOUNCE_MS = "0";
process.env.AI_DEBOUNCE_DIRECT_MS = "0";
process.env.AI_HUMAN_DELAY_SCALE = "0";

const test = require("node:test");
const assert = require("node:assert");
const { createMockOpenRouter } = require("./helpers/mock-openrouter");
const agent = require("../ai/group-agent");
const { runAgentLoop, DUPLEX_NOTE } = require("../ai/agent/loop");
const episodes = require("../ai/memory/episodes");
const kandang = require("../ai/agent/kandang");

test.after(() => cleanup());

const GROUP = "120363777000111@g.us";

function makeSock() {
  const sent = [];
  return {
    sent,
    sendMessage: async (jid, content, options) => { sent.push({ jid, ...content, options }); return { key: { id: `s${sent.length}` } }; },
    readMessages: async () => {},
    sendPresenceUpdate: async () => {},
  };
}

let seq = 0;
const args = (sock, text, extra = {}) => ({ sock, message: { key: { id: `m${++seq}`, remoteJid: GROUP } }, groupId: GROUP, senderId: "628155500011", senderName: "Dimas", text, explicitMention: true, replyToBot: false, quotedText: "", ...extra });

test("persona baru: tanpa aturan teguran/debat lama, ada aturan nada, tanpa saran, bukan tukang debat", () => {
  const { PERSONA, registerNote } = require("../ai/agent/persona");
  assert.doesNotMatch(PERSONA, /TEMAN YANG JUJUR|NETRAL TAPI TETAP NIMBRUNG/);
  assert.match(PERSONA, /BACA NADA DULU/);
  assert.match(PERSONA, /TANPA SARAN/);
  assert.match(PERSONA, /BUKAN TUKANG DEBAT/);
  assert.match(registerNote("serius"), /SERIUS/);
  assert.match(registerNote("main"), /MAIN-MAIN/);
  assert.equal(registerNote(null), "");
});

test("duplex: pesan baru saat Grad menyusun balasan → draf ditulis ulang sekali, pesan orang yang sama terserap", async () => {
  const handle = {
    chatId: GROUP,
    requesterId: "628155500011",
    injections: [],
    aborted: false,
    signal: new AbortController().signal,
    drain() {
      const taken = this.injections.splice(0);
      for (const entry of taken) if (entry.sender_id === this.requesterId) entry.absorbed = true;
      return taken;
    },
  };
  const injected = { entry_id: 9, sender: "Dimas", sender_id: "628155500011", text: "eh maksudku yg hari sabtu" };
  const calls = [];
  const glm = {
    async chatCompletion({ messages }) {
      calls.push(messages);
      if (calls.length === 1) {
        handle.injections.push(injected); // masuk selagi model menulis draf
        return { text: "jumat jam 7", toolCalls: [] };
      }
      return { text: "sabtu jam 9", toolCalls: [] };
    },
  };
  const result = await runAgentLoop({ messages: [{ role: "system", content: "x" }, { role: "user", content: "kapan rapat?" }], glm, model: "m", handle, toolContext: { toolsDisabled: true } });
  assert.equal(calls.length, 2);
  assert.equal(result.text, "sabtu jam 9");
  const last = JSON.stringify(calls[1]);
  assert.ok(last.includes(DUPLEX_NOTE.slice(0, 40)));
  assert.ok(last.includes("eh maksudku yg hari sabtu") && last.includes("(orang yang sama)"));
  assert.equal(injected.absorbed, true, "pesan orang yang sama tidak dibalas dua kali");

  // Tanpa pesan baru: tetap satu panggilan.
  const glmOnce = { calls: 0, async chatCompletion() { this.calls += 1; return { text: "oke", toolCalls: [] }; } };
  await runAgentLoop({ messages: [{ role: "user", content: "x" }], glm: glmOnce, model: "m", handle: { ...handle, injections: [] }, toolContext: { toolsDisabled: true } });
  assert.equal(glmOnce.calls, 1);
});

test("duplex: draf jadi basi (sudah dijawab orang lain) → Grad boleh diam tanpa 'Maaf…'", async () => {
  const handle = { chatId: GROUP, requesterId: "628155500011", injections: [], aborted: false, signal: new AbortController().signal, drain() { return this.injections.splice(0); } };
  let n = 0;
  const glm = {
    async chatCompletion() {
      n += 1;
      if (n === 1) { handle.injections.push({ entry_id: 3, sender: "Sari", sender_id: "628155500022", text: "jam 7 kok rapatnya" }); return { text: "jam 7", toolCalls: [] }; }
      return { text: "", toolCalls: [] };
    },
  };
  const result = await runAgentLoop({ messages: [{ role: "user", content: "rapat jam berapa?" }], glm, model: "m", handle, toolContext: { toolsDisabled: true } });
  assert.equal(result.text, "");
});

test("nada dari Decider: serius → catatan SERIUS di prompt dan stiker tidak ditawarkan; main → catatan MAIN-MAIN", async () => {
  const mock = await createMockOpenRouter({ chat: ["iya"] }).start();
  try {
    agent.resetHistories();
    mock.script.register = { choice: "serius", confidence: 0.9 };
    await agent.processGroupMessage(args(makeSock(), "@Grad tugas kelompok dikumpul kapan"));
    const serious = JSON.stringify(mock.state.chat.at(-1).messages);
    assert.match(serious, /Nada pesan ini: SERIUS/);
    assert.doesNotMatch(serious, /Koleksi stiker yang boleh kamu pakai/);
    assert.ok(mock.state.decisions.at(-1).questions.register, "Decider ditanya nada");

    mock.script.register = { choice: "main", confidence: 0.9 };
    await agent.processGroupMessage(args(makeSock(), "@Grad kamu bisa terbang ga wkwk"));
    assert.match(JSON.stringify(mock.state.chat.at(-1).messages), /Nada pesan ini: MAIN-MAIN/);
  } finally {
    agent.resetHistories();
    await mock.stop();
  }
});

test("duplex: bubble lanjutan tidak dikirim bila Grad disela pesan baru", async () => {
  const mock = await createMockOpenRouter({ chat: ["bisa kok[[lanjut]]tapi besok ya"] }).start();
  try {
    agent.resetHistories();
    process.env.AI_AUTO_BUBBLES = "true";
    const sock = makeSock();
    const original = sock.sendMessage;
    let interrupted = false;
    sock.sendMessage = async (jid, content, options) => {
      const sent = await original(jid, content, options);
      // Setelah bubble pertama terkirim, orang lain langsung menulis.
      if (!interrupted && content.text === "bisa kok") {
        interrupted = true;
        agent.remember(GROUP, { sender: "Sari", senderId: "628155500022", text: "eh grad tunggu" });
      }
      return sent;
    };
    await agent.processGroupMessage(args(sock, "@Grad bisa bantu ga"));
    const texts = sock.sent.map((item) => item.text).filter(Boolean);
    assert.deepEqual(texts, ["bisa kok"]);
  } finally {
    process.env.AI_AUTO_BUBBLES = "false";
    agent.resetHistories();
    await mock.stop();
  }
});

test("episode: arsip dicari dari kata yang nyambung, episode terbaru dilewati di prompt, recall ikut mencari arsip", () => {
  const chat = "120363777000999@g.us";
  episodes.append({ chatId: chat, text: "Dimas dan Sari sepakat iuran kas kelas Rp20.000 per orang dibayar paling lambat Jumat.", from: Date.UTC(2026, 10, 3), to: Date.UTC(2026, 10, 3) });
  episodes.append({ chatId: chat, text: "Obrolan soal game baru, Bayu pamer skor ranked dan minta tips build hero.", from: Date.UTC(2026, 10, 10), to: Date.UTC(2026, 10, 10) });
  episodes.append({ chatId: chat, text: "Rencana futsal Minggu pagi di lapangan dekat sekolah, Rio yang booking.", from: Date.UTC(2026, 11, 1), to: Date.UTC(2026, 11, 1) });
  const found = episodes.search({ chatId: chat, query: "iuran kas kelas berapa ya", skipLatest: 0 });
  assert.match(found[0].text, /iuran kas kelas Rp20\.000/);
  assert.equal(found[0].when, "2026-11-03");
  assert.deepEqual(episodes.search({ chatId: chat, query: "resep nasi goreng" }), []);
  // Episode terbaru biasanya sudah ada di memori compact → dilewati di prompt.
  assert.equal(episodes.promptBlock({ chatId: chat, query: "futsal minggu booking" }), "");
  assert.match(episodes.promptBlock({ chatId: chat, query: "iuran kas" }), /Ingatan lama.*\n\[2026-11-03\]/);

  const notes = require("../ai/memory/notebook").forChat({ chatId: chat, episodeKey: chat });
  const recalled = notes.recall({ query: "futsal" });
  assert.match(JSON.stringify(recalled.from_archive), /futsal Minggu pagi/);
});

test("kompaksi grup menyimpan episode ke arsip; prompt balasan memuat ingatan lama yang nyambung", async () => {
  const chat = "120363777000555@g.us";
  agent.resetHistories();
  for (let i = 0; i < 20; i++) agent.remember(chat, { sender: "Dimas", senderId: "628155500011", text: `bahas proposal lomba robotik bagian ${i}` });
  const fakeGlm = {
    async chatCompletion(request) {
      assert.ok(request.responseFormat.json_schema.schema.required.includes("episode"));
      return { text: JSON.stringify({ ops: [{ op: "add", id: 0, kind: "fakta", text: "proposal lomba robotik" }], jev_context: "ringkas", episode: "Dimas menyusun proposal lomba robotik, tenggat 30 November, butuh tanda tangan wali kelas.", people: [], relationships: [] }) };
    },
  };
  const before = episodes.count(chat);
  assert.equal(await agent.compactGroupMemory(chat, { glmClient: fakeGlm }), true);
  assert.equal(episodes.count(chat), before + 1);
  // Episode baru = terbaru (dilewati); tambah satu lagi supaya yang robotik jadi "lama".
  episodes.append({ chatId: chat, text: "Obrolan ringan soal liburan akhir tahun ke pantai." });
  assert.match(agent.episodesBlock(chat, [{ text: "proposal robotik yg kemarin gimana" }], { text: "tenggatnya kapan" }), /lomba robotik, tenggat 30 November/);
  agent.resetHistories();
});

test("kandang: rahasia host tidak terlihat, path keluar /work ditolak, file hasil jadi item kirim", { skip: !kandang.isAvailable() && "bubblewrap tidak tersedia" }, async () => {
  const chat = "uji-kandang";
  const run = await kandang.exec({ chatId: chat, command: "ls /home; test -e /home/ubuntu && echo BOCOR; env | grep -ci key; echo halo > /work/out/hasil.txt; echo ok" });
  assert.equal(run.exit_code, 0);
  assert.doesNotMatch(run.stdout, /BOCOR/);
  assert.match(run.stdout, /^0$/m, "tidak ada env berisi key");
  assert.equal(kandang.hostPath(chat, "/work/../../.env"), null);
  assert.equal(kandang.readFile({ chatId: chat, filePath: "/etc/passwd" }).error, "path harus di dalam /work");
  const item = kandang.outboxItem({ chatId: chat, filePath: "out/hasil.txt" });
  assert.equal(item.item.kind, "document");
  const slow = await kandang.exec({ chatId: chat, command: "sleep 20", timeoutSec: 1 });
  assert.equal(slow.timed_out, true);
});

test("rute jawaban ke subagent hanya untuk peminta yang ditunggu atau yang me-reply pesan tugas", () => {
  const bg = require("../ai/agent/background");
  bg.reset();
  const started = bg.start({ chatId: GROUP, historyKey: GROUP, goal: "x", requesterId: "628155500011", requesterName: "Dimas", requestRef: { key: { id: "REQ" } }, run: () => new Promise(() => {}) });
  const task = bg.tasks.get(started.id);
  const entry = (sender) => ({ entry_id: 1, sender: "X", sender_id: sender, text: "biru" });
  assert.equal(bg.routeMessage({ chatId: GROUP, senderId: "628155500011", entry: entry("628155500011") }), null, "tidak menunggu & tidak me-reply → bukan untuk subagent");
  assert.equal(bg.routeMessage({ chatId: GROUP, senderId: "628155500022", entry: entry("628155500022"), quotedId: "REQ" }), null, "orang lain tidak bisa menjawab untuk peminta");
  assert.equal(bg.routeMessage({ chatId: GROUP, senderId: "628155500011", entry: entry("628155500011"), quotedId: "REQ" }), task);
  task.waitingSince = Date.now();
  assert.equal(bg.routeMessage({ chatId: GROUP, senderId: "628155500011", entry: entry("628155500011") }), task);
  assert.equal(task.inbox.length, 2);
  bg.reset();
});

test("subagent melihat hasil gambarnya sendiri lewat view_image; path di luar /work ditolak", { skip: !kandang.isAvailable() && "bubblewrap tidak tersedia" }, async () => {
  const sharp = require("sharp");
  const chat = "uji-lihat";
  const target = kandang.hostPath(chat, "/work/out/potong1.png");
  require("fs").mkdirSync(require("path").dirname(target), { recursive: true });
  await sharp({ create: { width: 64, height: 48, channels: 4, background: { r: 255, g: 0, b: 0, alpha: 0.5 } } }).png().toFile(target);
  const { TOOLS } = require("../ai/agent/tools");
  const ctx = { kandang: { imagePart: (args) => kandang.imagePart({ chatId: chat, ...args }) } };
  const result = await TOOLS.view_image.handler({ paths: ["out/potong1.png", "/etc/passwd", "../../.env"] }, ctx);
  assert.deepEqual(result.shown, ["out/potong1.png"]);
  assert.equal(result.errors.length, 2);
  assert.equal(ctx.attachments.length, 1);
  assert.match(ctx.attachments[0].label, /64×48, transparan/);
  assert.match(ctx.attachments[0].part.image_url.url, /^data:image\/png;base64,/);
});

test("laporan subagent gagal dikenali dari baris STATUS atau status loop tanpa file", () => {
  const { reportFailed } = require("../ai/agent/subagent");
  assert.equal(reportFailed({ text: "STATUS: gagal\nsheet tidak terpotong bersih", status: "done" }), true);
  assert.equal(reportFailed({ text: "STATUS: sebagian\n10 dari 12 jadi", status: "done" }), false);
  assert.equal(reportFailed({ text: "STATUS: gagal", status: "done", files: 2 }), false, "ada file = ada hasil");
  assert.equal(reportFailed({ text: "", status: "stuck" }), true);
  assert.equal(reportFailed({ text: "beres", status: "done" }), false);
});

test("Grad memeriksa: pilihan bentuk kirim & file yang dilewati diterapkan di kode", () => {
  const { selectFiles } = require("../ai/agent/subagent");
  const files = [{ name: "s1.png", kind: "image" }, { name: "s2.webp", kind: "sticker" }, { name: "semua.zip", kind: "document" }];
  assert.deepEqual(selectFiles(files, { imagesAs: "sticker", skip: ["semua.zip"] }).map((f) => `${f.name}:${f.kind}`), ["s1.png:sticker", "s2.webp:sticker"]);
  assert.deepEqual(selectFiles(files).map((f) => f.kind), ["image", "sticker", "document"]);
});

test("transkrip sesi: gambar dibuang, hasil tool lama dipangkas, pasangan tool_calls ⇄ tool tetap utuh", () => {
  const { compactTranscript } = require("../ai/agent/background");
  const messages = [{ role: "system", content: "s" }, { role: "user", content: "tugas" }];
  for (let i = 0; i < 40; i++) {
    messages.push({ role: "assistant", content: "", tool_calls: [{ id: `c${i}`, type: "function", function: { name: "write_file", arguments: JSON.stringify({ path: "a.py", content: "x".repeat(4_000) }) } }] });
    messages.push({ role: "tool", tool_call_id: `c${i}`, content: "y".repeat(4_000) });
  }
  messages.push({ role: "user", content: [{ type: "text", text: "lihat" }, { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } }] });
  const out = compactTranscript(messages, { maxChars: 90_000 });
  const text = JSON.stringify(out);
  assert.ok(text.length < 100_000);
  assert.ok(!text.includes("base64"));
  const calls = new Set();
  for (const message of out) {
    for (const call of message.tool_calls || []) { calls.add(call.id); JSON.parse(call.function.arguments); }
    if (message.role === "tool") assert.ok(calls.has(message.tool_call_id), "hasil tool tanpa pemanggilnya ditolak API");
  }
  assert.equal(out[1].content, "tugas");
});

test("kandang: cache besar dibersihkan otomatis, hasil kerja tetap", async () => {
  const fsx = require("fs");
  const dir = kandang.workdirFor("uji-besar");
  fsx.mkdirSync(`${dir}/.cache`, { recursive: true });
  fsx.writeFileSync(`${dir}/.cache/model.bin`, Buffer.alloc(60 * 1_048_576, 1));
  fsx.writeFileSync(`${dir}/out/hasil.txt`, "penting");
  process.env.KANDANG_MAX_MB = "50";
  try {
    const { after } = await kandang.tidy("uji-besar");
    assert.ok(after < 50);
    assert.ok(fsx.existsSync(`${dir}/out/hasil.txt`) && !fsx.existsSync(`${dir}/.cache`));
  } finally {
    delete process.env.KANDANG_MAX_MB;
  }
});

test("memori butir: hanya yang disebut berubah, penuh → topik lama dibuang duluan, janji bertahan", () => {
  const { applyOps, render } = require("../ai/memory/items");
  let items = applyOps([], [{ op: "add", id: 0, kind: "orang", text: "Dimas alergi udang" }, { op: "add", id: 0, kind: "janji", text: "Sari bawa bola tiap Minggu" }], 1);
  assert.deepEqual(items.map((item) => item.id), [1, 2]);
  items = applyOps(items, [{ op: "update", id: 2, kind: "janji", text: "Sari bawa bola tiap Sabtu" }, { op: "remove", id: 99, kind: "fakta", text: "" }, { op: "ngawur" }], 2);
  assert.equal(render(items), "- (orang) Dimas alergi udang\n- (janji) Sari bawa bola tiap Sabtu");
  items = applyOps(items, Array.from({ length: 90 }, (_, i) => ({ op: "add", id: 0, kind: "topik", text: `topik obrolan nomor ${i} yang agak panjang` })), 3);
  assert.ok(items.length <= 70);
  assert.ok(items.some((item) => /Sari bawa bola/.test(item.text)) && items.some((item) => /alergi udang/.test(item.text)));
});

test("memori lama berbentuk teks dipindah jadi butir sekali; gagal dipindah = teks lama tetap", async () => {
  const chat = "120363777000556@g.us";
  const store = require("../ai/memory-store");
  const run = (ops) => agent.compactGroupMemory(chat, { glmClient: { chatCompletion: async (request) => { seen.push(JSON.parse(request.messages[1].content)); return { text: JSON.stringify({ ops, jev_context: "j", episode: "", people: [], relationships: [] }) }; } } });
  const seen = [];
  const fill = () => { for (let i = 0; i < 10; i++) agent.remember(chat, { sender: "Dimas", senderId: "628155500011", text: `x ${i}` }); };
  store.setGroupMemory(chat, { glm: "Dimas ketua kelas. Kas Rp20.000.", jev: "j", updated_at_wit: "2026-12-01" });
  fill();
  await run([]);
  assert.match(seen[0].legacy_memory, /ketua kelas/);
  assert.match(store.getGroupMemory(chat).glm, /ketua kelas/, "model tidak memindahkan apa pun → jangan hilang");
  fill();
  await run([{ op: "add", id: 0, kind: "orang", text: "Dimas ketua kelas" }]);
  assert.equal(store.getGroupMemory(chat).glm, "- (orang) Dimas ketua kelas");
  assert.match(store.getGroupMemory(chat).legacy_glm, /Kas Rp20\.000/);
  fill();
  await run([]);
  assert.equal(seen[2].legacy_memory, undefined);
  assert.equal(seen[2].memory_items.length, 1);
  agent.resetGroupContext(chat);
});

test("laci percakapan: mencari pesan asli lama, per chat, dan menghapus saat ditarik atau /reset", () => {
  const archive = require("../ai/memory/archive");
  const at = (day, hour) => Date.UTC(2026, 11, day, hour - 9);
  const put = (chat, day, hour, sender, text, id) => archive.add(chat, { at: at(day, hour), sender, sender_id: "628" + sender.length, text, message_key: { id } });
  const A = "120363777000801@g.us";
  put(A, 1, 9, "Dimas", "futsal sabtu jam 4 sore di lapangan dekat sekolah", "a1");
  put(A, 1, 10, "Sari", "aku yang bawa bola ya", "a2");
  put(A, 5, 20, "Dimas", "iuran kasnya jadi 25 ribu", "a3");
  put("dm:62811", 2, 9, "Sari", "rahasia: futsal batal, jangan bilang siapa-siapa", "d1");
  const texts = (args) => archive.search({ chat: A, ...args }).messages.map((m) => m.text);
  assert.deepEqual(texts({ query: "futsal jam berapa" }).slice(0, 1), ["futsal sabtu jam 4 sore di lapangan dekat sekolah"]);
  assert.ok(!JSON.stringify(archive.search({ chat: A, query: "rahasia futsal batal" })).includes("jangan bilang"), "isi DM tidak bisa dicari dari grup");
  assert.deepEqual(texts({ query: "bola lapangan" }).length, 2, "kurang dari 5 yang cocok penuh → dilengkapi yang cocok sebagian");
  assert.deepEqual(texts({ person: "sari" }), ["aku yang bawa bola ya"]);
  assert.deepEqual(texts({ from: "2026-12-05", to: "2026-12-05" }), ["iuran kasnya jadi 25 ribu"]);
  assert.equal(archive.search({ chat: A, query: "iuran" }).messages[0].when, "2026-12-05 20:00", "jam WIT");
  const hit = archive.search({ chat: A, query: "bola" }).messages[0];
  assert.equal(archive.search({ chat: A, around: hit.id }).messages.length, 3);
  assert.match(archive.search({ chat: "lain@g.us", around: hit.id }).error, /tidak ada/, "id chat lain ditolak");
  assert.equal(texts({ query: '"); DROP TABLE messages; --' }).length, 0);
  assert.equal(archive.deleteMessage(A, "a2"), 1);
  archive.reset();
  require("fs").rmSync(require("path").join(process.env.ARCHIVE_DIR, "index.db"));
  assert.deepEqual(texts({ query: "bola" }), [], "indeks dibangun ulang dari JSONL tanpa pesan yang ditarik");
  assert.deepEqual(texts({ query: "iuran" }), ["iuran kasnya jadi 25 ribu"]);
  agent.resetGroupContext(A);
  assert.equal(archive.search({ chat: A }).messages.length, 0);
  assert.equal(archive.search({ chat: "dm:62811" }).messages.length, 1);
});

test("cache: instruksi, alat, memori, fakta, dan riwayat lama persis sama di panggilan berikutnya walau isi obrolan berubah", async () => {
  process.env.AI_HISTORY_LIMIT = "120"; process.env.AI_COMPACT_TRIGGER = "80"; process.env.AI_COMPACT_RETAIN = "30";
  const mock = await createMockOpenRouter({ chat: ["oke"] }).start();
  try {
    agent.resetHistories();
    episodes.append({ chatId: GROUP, text: "Dimas dan Sari membahas futsal dan iuran kas kelas dua minggu lalu." });
    episodes.append({ chatId: GROUP, text: "Obrolan terbaru soal liburan." });
    mock.script.register = { choice: "main", confidence: 0.9 };
    await agent.processGroupMessage(args(makeSock(), "@Grad halo"));
    agent.remember(GROUP, { sender: "Sari", senderId: "628155500022", text: "[mengirim stiker: ngakak]", media: { type: "image", kind: "sticker", format: "webp", dataUrl: "data:image/webp;base64,AAAA" } });
    agent.remember(GROUP, { sender: "Sari", senderId: "628155500022", text: "[voice note 0:05] \"telat\"", audio: { mp3: Buffer.from("x"), seconds: 5 } });
    mock.script.register = { choice: "serius", confidence: 0.9 };
    await agent.processGroupMessage(args(makeSock(), "@Grad iuran kas futsal berapa"));
    const [first, second] = mock.state.chat;
    assert.deepEqual(second.tools, first.tools, "daftar alat");
    assert.equal(second.messages[0].content, first.messages[0].content, "instruksi sistem");
    const text = (call) => (typeof call.messages[1].content === "string" ? call.messages[1].content : call.messages[1].content[0].text);
    const head = text(first).slice(0, text(first).indexOf("Pesan terbaru dari"));
    assert.ok(text(second).startsWith(head.trimEnd()), "memori + riwayat lama hanya bertambah di belakang");
    assert.ok(text(second).indexOf("Ingatan lama") > text(second).indexOf("Pesan terbaru dari"), "yang berubah tiap pesan ada di ekor");
  } finally {
    process.env.AI_HISTORY_LIMIT = "24"; process.env.AI_COMPACT_TRIGGER = "18"; process.env.AI_COMPACT_RETAIN = "6";
    agent.resetHistories();
    await mock.stop();
  }
});

test("provider menetap per chat selama cache hangat; diturunkan/terlalu lama → ikut peringkat", () => {
  const picker = require("../ai/providers/provider-picker");
  picker.reset();
  const now = Date.now();
  picker.noteSticky("m|ttft|A", ["a/fp8", "b", "c"], "B", 500, now);
  assert.deepEqual(picker.stickyOrder("m|ttft|A", ["c", "a/fp8", "b"], now + 60_000), ["b", "c", "a/fp8"]);
  assert.deepEqual(picker.stickyOrder("m|ttft|LAIN", ["c", "a/fp8"], now), ["c", "a/fp8"]);
  assert.deepEqual(picker.stickyOrder("m|ttft|A", ["c", "b"], now + 9 * 60_000), ["c", "b"], "cache sudah dingin");
  picker.noteServed(["b", "c"], "C", now, "m");
  assert.deepEqual(picker.stickyOrder("m|ttft|A", ["c", "b"], now + 1_000), ["c", "b"], "yang baru gagal tidak dipertahankan");
  picker.reset();
});

test("gambar baru jadi acuan: gambar lama tidak ikut terlampir, 'ini/itu' menunjuk ke pesan terbaru", () => {
  const chat = "120363777000888@g.us";
  const picture = (tag) => ({ type: "image", kind: "attachment", format: "image", dataUrl: `data:image/png;base64,${tag}` });
  const now = Date.now();
  const put = (text, media, ago) => agent.remember(chat, { sender: "Dimas", senderId: "628155500011", text, media, hasImage: Boolean(media), at: now - ago });
  put("si biru", picture("BIRU"), 14 * 3_600_000);
  put("barusan", picture("BARU5MENIT"), 5 * 60_000);
  const text = "@Grad karakter ini duduk di kasur, style gambar itu";
  const latest = put(text, picture("PUTIH"), 0);
  const build = (media, message) => agent.buildChatMessages({ groupId: chat, latestMessage: { sender: "Dimas", sender_id: "628155500011", text: message }, quotedText: "", media });
  const sent = JSON.stringify(build(picture("PUTIH"), text)[1].content);
  assert.ok(sent.includes("PUTIH") && sent.includes("BARU5MENIT") && !sent.includes("base64,BIRU"));
  assert.ok(sent.includes(`GAMBAR DARI PESAN TERBARU (#${latest.entry_id})`));
  assert.ok(sent.includes(`SEMUANYA menunjuk ke gambar #${latest.entry_id}`));
  put("halo", null, 0);
  assert.ok(!JSON.stringify(build(null, "halo")[1].content).includes("ACUAN:"), "tanpa gambar baru = tanpa catatan");
  agent.resetGroupContext(chat);
});

test("pesan diedit/dihapus: dicatat di belakang (awalan prompt utuh), yang dihapus tidak masuk memori/ringkasan/laci", async () => {
  const chat = "120363777000889@g.us";
  const put = (id, text) => agent.remember(chat, { sender: "Dimas", senderId: "628155500011", text, messageKey: { id } });
  const prompt = () => agent.buildChatMessages({ groupId: chat, latestMessage: { sender: "Sari", sender_id: "628155500022", text: "hm" }, quotedText: "" })[1].content;
  const first = put("E1", "futsal jam 4");
  const second = put("E2", "aku lagi berantem sama Bayu");
  for (let i = 0; i < 8; i++) put(`F${i}`, `obrolan ${i}`);
  const before = prompt().split("Pesan terbaru dari")[0].trimEnd();
  const change = (type, messageId, text) => agent.noteMessageChange(chat, { type, messageId, senderId: "628155500011", senderName: "Dimas", text });
  assert.equal(change("edit", "E1", "futsal jam 5").text, `[mengedit pesan #${first.entry_id} jadi: "futsal jam 5"]`);
  assert.equal(change("edit", "E1", "futsal jam 4"), null, "tidak berubah = tidak dicatat");
  assert.equal(change("delete", "E2").text, `[menghapus pesan #${second.entry_id}]`);
  assert.equal(change("delete", "E2"), null, "sekali saja");
  assert.equal(change("delete", "TIDAKADA"), null);
  const byAdmin = agent.noteMessageChange(chat, { type: "delete", messageId: "F0", senderId: "628155500099", senderName: "Admin" });
  assert.match(byAdmin.text, /^\[menghapus pesan #\d+ dari Dimas\]$/, "admin menghapus pesan member");
  assert.ok(prompt().startsWith(before), "riwayat lama tidak berubah sedikit pun → cache utuh");
  const seen = [];
  await agent.compactGroupMemory(chat, { glmClient: { chatCompletion: async (request) => { seen.push(request.messages[1].content); return { text: JSON.stringify({ ops: [], jev_context: "j", episode: "", people: [], relationships: [] }) }; } } });
  assert.ok(seen[0].includes("futsal jam 4") && !seen[0].includes("berantem"));
  agent.resetGroupContext(chat);
});

test("pesan dihapus: pengirim yang sama dikenali walau bentuk nomornya beda (LID vs HP)", () => {
  const chat = "120363777000890@g.us";
  agent.remember(chat, { sender: "Dimas", senderId: "628155500011", text: "salah kirim", messageKey: { id: "L1", participant: "7710001@lid" } });
  const noted = agent.noteMessageChange(chat, { type: "delete", messageId: "L1", senderId: "7710001", senderName: "dims", participant: "7710001@lid" });
  assert.match(noted.text, /^\[menghapus pesan #\d+\]$/);
  assert.equal(noted.sender_id, "628155500011");
  agent.resetGroupContext(chat);
});

test("centang biru: pesan beruntun yang digabung debounce ikut dibaca semua, tanpa ganda", async () => {
  const chat = "120363777000891@g.us";
  const mock = await createMockOpenRouter({ decision: { choice: "ignore", confidence: 0.95 } }).start();
  process.env.AI_DEBOUNCE_MS = "60";
  try {
    const read = [];
    const sock = { ...makeSock(), readMessages: async (keys) => { read.push(...keys.map((key) => key.id)); } };
    const send = (id, who, text) => agent.processGroupMessage({ sock, message: { key: { id, remoteJid: chat, participant: `${who}@lid` } }, groupId: chat, senderId: who, senderName: who, text, explicitMention: false, replyToBot: false, quotedText: "" });
    const all = [send("B1", "6281", "ya"), send("B2", "6282", "ok"), send("B3", "6281", "p")];
    await Promise.all(all);
    assert.deepEqual([...read].sort(), ["B1", "B2", "B3"]);
    await send("B4", "6281", "uh");
    assert.deepEqual([...read].sort(), ["B1", "B2", "B3", "B4"], "yang lama tidak ditandai dua kali");
  } finally {
    process.env.AI_DEBOUNCE_MS = "0";
    agent.resetGroupContext(chat);
    await mock.stop();
  }
});

test("stiker: rem hanya untuk inisiatif Grad; diminta orang → boleh banyak dan yang istirahat; nimbrung tidak bisa mengaku diminta", async () => {
  const { TOOLS } = require("../ai/agent/tools");
  const item = (id) => [id, { id, sha: id.repeat(8), label: `kucing ${id}` }];
  const make = (extra = {}) => ({ stickers: { usable: new Map([item("aaaaaaa1")]), visible: new Map([item("aaaaaaa1"), item("aaaaaaa2"), item("aaaaaaa3")]), queue: [] }, ...extra });
  const send = (ctx, args) => TOOLS.send_sticker.handler({ placement: "only", ...args }, ctx);
  const all = ["aaaaaaa1", "aaaaaaa2", "aaaaaaa3"];
  const asked = make();
  assert.equal((await send(asked, { sticker_ids: all, requested: true })).queued.length, 3);
  const own = make();
  assert.match((await send(own, { sticker_id: "aaaaaaa2" })).error, /istirahat/);
  await send(own, { sticker_ids: all });
  assert.equal(own.stickers.queue.length, 1);
  const proactive = make({ stickersOnRequest: false });
  await send(proactive, { sticker_ids: all, requested: true });
  assert.equal(proactive.stickers.queue.length, 1);
});

test("edit: salah ketik dikenali di kode; angka, waktu, dan kata tambahan = isi berubah", () => {
  const { onlyTypo } = require("../ai/agent/edit-correction");
  for (const [a, b] of [["bsok jm 4 futsal", "besok jam 4 futsal"], ["Futsal beosk", "futsal besok!"], ["iyaaa gas", "iya gas 😂"]]) assert.equal(onlyTypo(a, b), true, `${a} → ${b}`);
  for (const [a, b] of [["besok libur ga", "lusa libur ga"], ["jam 4", "jam 5"], ["ada kelas", "ga ada kelas"], ["harga pisang", "harga apel"], ["Bimo bawa bola", "Budi bawa bola"]]) assert.equal(onlyTypo(a, b), false, `${a} → ${b}`);
});

test("edit setelah dijawab: Grad mengedit balasannya sendiri, tidak pernah mengirim pesan baru", async () => {
  const correction = require("../ai/agent/edit-correction");
  correction.reset();
  agent.resetHistories();
  const mock = await createMockOpenRouter({ chat: ["besok masuk kok"] }).start();
  try {
    const sock = makeSock();
    const ask = args(sock, "@Grad besok libur ga");
    await agent.processGroupMessage(ask);
    assert.equal(sock.sent.length, 1);
    const steps = [];
    sock.sendPresenceUpdate = async (state) => { steps.push(state); };
    const editTo = (text) => {
      steps.length = 0;
      const noted = agent.noteMessageChange(GROUP, { type: "edit", messageId: ask.message.key.id, senderId: ask.senderId, senderName: "Dimas", text });
      return agent.correctAfterEdit({ historyKey: GROUP, chatId: GROUP, messageId: ask.message.key.id, noted, sock, onDecided: () => steps.push("dibaca") });
    };
    assert.equal(await editTo("@Grad bsok libur ga"), "salah_ketik");
    mock.script.replyStatus = { choice: "still_ok", confidence: 0.9 };
    assert.equal(await editTo("@Grad besok beneran libur ga sih"), "balasan_masih_benar");
    assert.deepEqual(steps, ["dibaca"], "dinilai → dibaca, tanpa status mengetik");
    assert.equal(sock.sent.length, 1);
    mock.script.replyStatus = { choice: "outdated", confidence: 0.9 };
    mock.script.chat.splice(0, 1, "lusa libur, tanggal merah");
    assert.equal(await editTo("@Grad lusa libur ga"), "dikoreksi");
    assert.deepEqual(steps, ["dibaca", "composing", "paused"], "decider → centang → mengetik → selesai");
    assert.equal(sock.sent.length, 2);
    assert.deepEqual([sock.sent[1].text, sock.sent[1].edit?.id], ["lusa libur, tanggal merah", "s1"], "bubble lama yang diubah");
    assert.match(agent.getHistory(GROUP).at(-1).text, /^\[mengoreksi balasan #\d+ jadi: "lusa libur/);
    const rewrite = mock.state.chat.at(-1);
    assert.deepEqual(rewrite.tools, mock.state.chat[0].tools, "daftar alat sama → cache utuh");
    // Balasan kosong = yang lama masih tepat.
    mock.script.chat.splice(0, 1, "");
    assert.equal(await editTo("@Grad minggu depan libur ga"), "tidak_perlu_diubah");
    // Pesan yang belum pernah dijawab Grad: diam total.
    agent.remember(GROUP, { sender: "Sari", senderId: "628155500022", text: "aku bawa bola", messageKey: { id: "S9" } });
    const noted = agent.noteMessageChange(GROUP, { type: "edit", messageId: "S9", senderId: "628155500022", senderName: "Sari", text: "aku bawa raket" });
    assert.equal(await agent.correctAfterEdit({ historyKey: GROUP, chatId: GROUP, messageId: "S9", noted, sock }), "belum_pernah_dijawab");
    assert.equal(sock.sent.length, 2);
  } finally {
    agent.resetHistories();
    await mock.stop();
  }
});

test("edit saat mengoreksi: alat yang mengirim sesuatu ditolak; edit permintaan yang sedang dikerjakan jadi arahan subagent", async () => {
  const { executeTool } = require("../ai/agent/tools");
  const { ALLOWED_TOOLS } = require("../ai/agent/edit-correction");
  const denied = JSON.parse((await executeTool({ ok: true, name: "react", arguments: { emoji: "👍" } }, { reaction: { emoji: null }, onlyTools: ALLOWED_TOOLS })).content);
  assert.match(denied.result.error, /mengoreksi/);
  const bg = require("../ai/agent/background");
  bg.reset();
  const started = bg.start({ chatId: GROUP, historyKey: GROUP, goal: "poster merah", requesterId: "628155500011", requesterName: "Dimas", requestRef: { key: { id: "REQE" } }, run: () => new Promise(() => {}) });
  agent.resetHistories();
  agent.remember(GROUP, { sender: "Dimas", senderId: "628155500011", text: "@Grad bikin poster merah", messageKey: { id: "REQE" } });
  const noted = agent.noteMessageChange(GROUP, { type: "edit", messageId: "REQE", senderId: "628155500011", senderName: "Dimas", text: "@Grad bikin poster biru" });
  process.env.OPENROUTER_API_KEY = "tes-palsu";
  const sock = makeSock();
  try { assert.equal(await agent.correctAfterEdit({ historyKey: GROUP, chatId: GROUP, messageId: "REQE", noted, sock }), "diteruskan_ke_subagent"); } finally { process.env.OPENROUTER_API_KEY = ""; }
  assert.match(bg.tasks.get(started.id).inbox[0].text, /poster biru/);
  assert.equal(sock.sent.length, 0);
  bg.reset();
  agent.resetHistories();
});

test("'@Grad itu apa' setelah video terpisah: menunjuk video orang itu, dan Grad memegang watch_video walau mendelegasikan", async () => {
  const now = Date.now();
  const item = (entry_id, sender_id, extra) => ({ entry_id, sender: sender_id, sender_id, text: "[kiriman]", at: now - 20_000, ...extra });
  const history = [item(1, "A", { has_video: true }), item(2, "B", { has_video: true }), item(3, "A", { has_image: true, media_kind: "sticker" })];
  const note = agent.nearbyMediaNote(history, { sender_id: "A", text: "@Grad itu apa" });
  assert.match(note, /video #1 dari A \(tonton dulu dengan watch_video\); kiriman lain yang berdekatan: #2/);
  assert.equal(agent.nearbyMediaNote(history, { sender_id: "A", text: "@Grad pagi" }), "");
  assert.equal(agent.nearbyMediaNote([item(1, "A", { has_video: true, at: now - 20 * 60_000 })], { sender_id: "A", text: "itu apa" }), "", "sudah lama");
  const { toolNamesFor } = require("../ai/agent/tools");
  process.env.AGENT_DELEGATE = "true";
  try {
    const names = toolNamesFor({ role: "grad", stableTools: true, background: {}, watchVideo: () => {} });
    assert.ok(names.includes("watch_video") && !names.includes("run_python"));
    assert.ok(!toolNamesFor({ role: "grad", stableTools: true, background: {}, features: new Set(["web"]) }).includes("watch_video"), "fitur media mati");
  } finally { process.env.AGENT_DELEGATE = "false"; }
});

test("penghitung: hanya orang & grup itu, semua variasi, pesan sama tidak dobel, angkanya masuk prompt grup itu saja", () => {
  const counters = require("../ai/memory/counters");
  const chat = "120363777000892@g.us";
  const patterns = JSON.parse(require("fs").readFileSync(require("path").join(__dirname, "../scripts/cases/counter-nama.json"), "utf8"));
  require("fs").writeFileSync(process.env.COUNTERS_FILE, JSON.stringify([{ id: "uji", chat, sender_id: "6281", name: "Bimo", label: "bertanya soal nama", patterns, count: 3, since: Date.now(), seen: [] }]));
  counters.reset();
  const say = (text, id, senderId = "6281", where = chat) => agent.remember(where, { sender: "Bimo", senderId, text, messageKey: { id } });
  const count = () => counters.load()[0].count;
  const yes = ["kenapa nama kamu gitu", "Kenapa kamu nama rio", "Kenapa namamu rio", "Kenapa nama mu dimas", "knp nama lu gitu", "@Grad nama kamu kok gitu sih", "napa namanya begitu"];
  yes.forEach((text, i) => say(text, `Y${i}`));
  assert.equal(count(), 3 + yes.length);
  for (const text of ["nama kucingku oren", "kenapa ga jadi futsal", "kenapa nama filenya aneh", "namanya kesalahan", "kenapa kamu diem"]) say(text, text);
  say("kenapa nama kamu gitu", "Y0");
  say("kenapa nama kamu gitu", "Z1", "6282");
  say("kenapa nama kamu gitu", "Z2", "6281", "120363777000893@g.us");
  assert.equal(count(), 3 + yes.length);
  const prompt = (groupId) => agent.buildChatMessages({ groupId, latestMessage: { sender: "Sari", sender_id: "6283", text: "berapa kali" }, quotedText: "" })[1].content;
  assert.match(prompt(chat), /Bimo bertanya soal nama: 10 kali/);
  assert.doesNotMatch(prompt("120363777000893@g.us"), /HITUNGAN PASTI/);
  require("fs").rmSync(process.env.COUNTERS_FILE);
  counters.reset();
  agent.resetGroupContext(chat);
});
