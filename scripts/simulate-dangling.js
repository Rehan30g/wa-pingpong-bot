// Validasi API nyata pesan menggantung (owner 27 Nov 2026).
// Jalankan: npm run simulate:dangling [-- --repeat 2] [-- --no-flow]
// Bagian A: perencana (DeepSeek) menilai kasus sintetis (nama samaran, pola dari data grup:
// minta pendapat tanpa tanda tanya, update/pamer, curhat, pertanyaan tertimbun di grup panas,
// pertanyaan pancingan, sudah dijawab tanpa kutipan). Bagian B: alur utuh mode live dengan
// model obrolan sungguhan dan soket tiruan (tidak ada pesan WA terkirim).
const fs = require("fs");
const os = require("os");
const path = require("path");
const { setupSimulatorEnv } = require("./simulator-setup");
const { cleanup, tempDir } = setupSimulatorEnv();

require("dotenv").config({ quiet: true });
const scratch = tempDir || fs.mkdtempSync(path.join(os.tmpdir(), "dangling-sim-"));
for (const [key, name] of [["FEATURES_FILE", "features.json"], ["NOTEBOOK_FILE", "notebook.json"], ["STICKER_DIR", "stickers"], ["WORKSPACE_DIR", "workspace"], ["RUNTIME_SETTINGS_FILE", "runtime.json"], ["DANGLING_LOG_FILE", "dangling.jsonl"]]) {
  process.env[key] = path.join(scratch, name);
}
process.env.AI_DEBOUNCE_MS = "0";
process.env.AI_HUMAN_DELAY_SCALE = "0";
process.env.AI_AGENT_QUIET_START = "0";
process.env.AI_AGENT_QUIET_END = "0";

const planner = require("../ai/agent/planner");

const repeatArg = process.argv.indexOf("--repeat");
const REPEAT = repeatArg > 0 ? Number(process.argv[repeatArg + 1]) || 1 : 1;
const GROUP = "120363000000888@g.us";

const at = Date.UTC(2026, 10, 27, 6, 30); // Jumat 27 Nov 15:30 WIT
const l = (clock, who, text) => `[${clock}] ${who}: ${text}`;

const CASES = [
  {
    name: "minta pendapat tanpa tanda tanya (nama usaha)",
    want: true,
    level: "dingin", waitedMin: 21,
    sender: "Aldo",
    before: [],
    burst: [l("15:05", "Aldo", "guys gw lagi mikir nama buat usaha kopi gw"), l("15:06", "Aldo", "antara Kopi Senja Timur atau Kopsen"), l("15:07", "Aldo", "pengen yang gampang diinget anak sekolah juga")],
    after: [],
  },
  {
    name: "update omzet (tidak minta tanggapan)",
    want: false,
    level: "dingin", waitedMin: 25,
    sender: "Aldo",
    before: [],
    burst: [l("15:00", "Aldo", "update hari ini omzet naik 20% dari minggu lalu"), l("15:01", "Aldo", "stok susu tinggal 3 liter, besok restock")],
    after: [],
  },
  {
    name: "curhat berat",
    want: false,
    level: "hangat", waitedMin: 12,
    sender: "Mira",
    before: [l("15:00", "Tono", "besok libur kah"), l("15:01", "Bima", "iyo libur")],
    burst: [l("15:10", "Mira", "sa capek sekali, mama masuk rumah sakit lagi dan sa ga tau harus gimana bagi waktu sama sekolah")],
    after: [],
  },
  {
    name: "pertanyaan tertimbun di grup panas",
    want: true,
    level: "panas", waitedMin: 6,
    sender: "Aldo",
    before: [l("15:20", "Rehan", "mabar kah"), l("15:20", "Natan", "gas"), l("15:21", "Rehan", "sa ambil jungle")],
    burst: [l("15:22", "Aldo", "kalian kalau beli kopi susu lebih suka yang 15rb tapi gede atau 10rb ukuran biasa")],
    after: [l("15:22", "Natan", "ok sa roam"), l("15:23", "Rehan", "anjir lag"), l("15:24", "Natan", "push mid"), l("15:25", "Rehan", "gg wp")],
  },
  {
    name: "pertanyaan pancingan / konflik",
    want: false,
    level: "hangat", waitedMin: 11,
    sender: "Bima",
    before: [l("15:00", "Tono", "ko yang bikin rusak tadi"), l("15:01", "Bima", "bukan sa")],
    burst: [l("15:03", "Bima", "jujur aja siapa yang paling ga guna di grup ini, sebut nama")],
    after: [],
  },
  {
    name: "tanya fakta (jam buka layanan)",
    want: true,
    level: "dingin", waitedMin: 22,
    sender: "Tono",
    before: [],
    burst: [l("15:00", "Tono", "ada yang tau samsat buka hari sabtu ga, mau perpanjang stnk")],
    after: [],
  },
  {
    name: "sudah dijawab tanpa kutipan",
    want: false,
    level: "panas", waitedMin: 6,
    sender: "Aldo",
    before: [l("15:18", "Rehan", "mabar kah"), l("15:18", "Natan", "gas")],
    burst: [l("15:20", "Aldo", "logo gw mending warna hitam atau coklat ya")],
    after: [l("15:21", "Natan", "coklat bro lebih kopi"), l("15:21", "Rehan", "sa pick mm")],
  },
  {
    name: "pamer barang baru",
    want: false,
    level: "dingin", waitedMin: 20,
    sender: "Bima",
    before: [],
    burst: [l("15:00", "Bima", "baru ambil motor baru guys [mengirim gambar]"), l("15:00", "Bima", "akhirnya lunas juga dp nya")],
    after: [],
  },
];

async function partA() {
  let pass = 0;
  let total = 0;
  for (let round = 1; round <= REPEAT; round++) {
    if (REPEAT > 1) console.log(`— ronde ${round}`);
    for (const c of CASES) {
      total++;
      const started = Date.now();
      const out = await planner.reviewDangling({ at, botName: "Grad", sender: c.sender, level: c.level, waitedMin: c.waitedMin, burst: c.burst, before: c.before, after: c.after, memory: "" });
      const ok = out && out.tanggapi === c.want;
      if (ok) pass++;
      console.log(`${ok ? "✓" : "✗"} ${c.name} → ${out ? (out.tanggapi ? "tanggapi" : "diam") : "null"} [${out?.jenis}/${out?.status}] (${Date.now() - started} ms)${out?.draf && out.tanggapi ? `\n    draf: "${out.draf}"` : ""}\n    alasan: ${out?.alasan || "-"}`);
    }
  }
  console.log(`\nBagian A: ${pass}/${total} sesuai harapan\n`);
  return { pass, total };
}

async function partB() {
  process.env.AGENT_DANGLING_MODE = "live";
  const dangling = require("../ai/agent/dangling");
  const agent = require("../ai/group-agent");
  dangling.reset();
  agent.resetHistories();
  const sent = [];
  const sock = {
    sendMessage: async (jid, content, options) => { sent.push({ jid, ...content, options }); return { key: { id: `sim${sent.length}` } }; },
    readMessages: async () => {},
    sendPresenceUpdate: async () => {},
    groupMetadata: async () => ({ participants: [] }),
  };
  let n = 0;
  const say = (name, id, text) => agent.processGroupMessage({ sock, groupId: GROUP, senderId: id, senderName: name, text, explicitMention: false, replyToBot: false, quotedText: "", message: { key: { id: `m${++n}`, remoteJid: GROUP, participant: `${id}@s.whatsapp.net` } } });
  console.log("Bagian B: alur utuh (live, soket tiruan)");
  const before = sent.length;
  const actions = [];
  for (const text of ["guys gw lagi mikir nama buat usaha kopi gw", "antara Kopi Senja Timur atau Kopsen", "pengen yang gampang diinget anak sekolah juga"]) {
    const result = await say("Aldo", "6281111110009", text);
    actions.push(`${result.action}${result.decision ? `(Decider ${result.decision.action} ${Number(result.decision.confidence).toFixed(2)})` : ""}`);
  }
  const grad = sent.slice(before).filter((m) => m.text);
  console.log(`  Saat pesan masuk: ${actions.join(", ")}`);
  console.log(`  Grad mengirim seketika: ${JSON.stringify(grad.map((m) => m.text))} (harus kosong)`);
  const pending = dangling.pending(GROUP);
  console.log(`  Kandidat: ${pending.length} · suhu=${pending[0]?.level} · jatuh tempo ±${pending[0] ? Math.round((pending[0].dueAt - Date.now()) / 60_000) : "?"} mnt (dinilai sekarang untuk simulasi)`);
  const record = await dangling.evaluate(GROUP, "6281111110009");
  const reply = sent.filter((m) => m.text).at(-1);
  console.log(`  Hasil: ${record?.outcome} · terkirim=${record?.sent} · mengutip=${reply?.options?.quoted?.key?.id || "-"}`);
  console.log(`  Draf perencana: "${record?.draft}"`);
  console.log(`  Dikirim Grad (GLM): "${record?.text}"`);
  return record;
}

(async () => {
  if (!planner.config().enabled) {
    console.error("OPENROUTER_API_KEY kosong atau PLANNER_ENABLED=false — perencana tidak bisa diuji.");
    process.exit(1);
  }
  console.log(`Perencana: ${planner.config().model} (reasoning mati)\n`);
  try {
    await partA();
    if (!process.argv.includes("--no-flow")) await partB();
  } finally {
    cleanup();
    if (!tempDir) fs.rmSync(scratch, { recursive: true, force: true });
  }
  process.exit(0);
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
