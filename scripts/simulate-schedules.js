// Validasi API nyata perencana jadwal (owner 27 Nov 2026): tanya-sebelum-jadwal,
// batal saat dikoreksi, dan pre-flight saat jatuh tempo.
// Jalankan: npm run simulate:schedules [-- --repeat 2]
// Bagian A memanggil perencana (DeepSeek) langsung pada kasus sintetis (nama samaran,
// pola dari data grup). Bagian B menjalankan alur utuh processGroupMessage dengan Jev,
// model obrolan, dan perencana sungguhan, memakai soket tiruan (tidak ada pesan WA terkirim).
const fs = require("fs");
const os = require("os");
const path = require("path");
const { setupSimulatorEnv } = require("./simulator-setup");
const { cleanup, tempDir } = setupSimulatorEnv();

require("dotenv").config({ quiet: true });
const scratch = tempDir || fs.mkdtempSync(path.join(os.tmpdir(), "schedules-sim-"));
for (const [key, name] of [["FEATURES_FILE", "features.json"], ["NOTEBOOK_FILE", "notebook.json"], ["STICKER_DIR", "stickers"], ["WORKSPACE_DIR", "workspace"], ["RUNTIME_SETTINGS_FILE", "runtime.json"]]) {
  process.env[key] = path.join(scratch, name);
}
process.env.AI_DEBOUNCE_MS = "0";
process.env.AI_HUMAN_DELAY_SCALE = "0";

const planner = require("../ai/agent/planner");
const scheduler = require("../ai/scheduler");
const schedules = require("../ai/agent/schedules");
const agent = require("../ai/group-agent");

const repeatArg = process.argv.indexOf("--repeat");
const REPEAT = repeatArg > 0 ? Number(process.argv[repeatArg + 1]) || 1 : 1;
const GROUP = "120363000000999@g.us";
const REHAN = "6281111110001";
const BIMA = "6281111110002";

// Jumat 27 Nov 2026, jam WIT (UTC+9).
const wit = (day, hour, minute = 0) => Date.UTC(2026, 10, day, hour - 9, minute);
const line = (at, who, text) => {
  const p = require("../ai/humanize").witParts(at);
  return `[${String(p.day).padStart(2, "0")}/11 ${String(p.hour).padStart(2, "0")}:${String(p.minute).padStart(2, "0")}] ${who}: ${text}`;
};

const REVIEW_CASES = [
  {
    name: "ingetin tiap malem (isi tidak disebut)",
    want: ["tanya"],
    proposal: { kind: "reminder", text: "kalau Raka, bensin gratis", at: "2026-11-27 20:00", repeat: "daily" },
    request: { by: "Rehan", text: "ingetin tiap malem @Grad" },
    context: [line(wit(27, 14, 58), "Bima", "Sa bayar bensin"), line(wit(27, 14, 59), "Rehan", "@Bima ko datang gratisan atau ko ikut bayar?"), line(wit(27, 15, 0), "Bima", "@Grad kalau raka bensin gratis")],
  },
  {
    name: "jelas: besok jam 6 bawa flashdisk",
    want: ["jadwalkan"],
    proposal: { kind: "reminder", text: "Tono, bawa flashdisk buat TIK", at: "2026-11-28 06:00", repeat: "none" },
    request: { by: "Tono", text: "@Grad ingetin sa besok jam 6 pagi bawa flashdisk buat TIK" },
    context: [],
  },
  {
    name: "tanpa isi: ingetin kam semua",
    want: ["tanya"],
    proposal: { kind: "reminder", text: "Jangan lupa ya semua!", at: "2026-11-27 19:00", repeat: "none" },
    request: { by: "Mira", text: "@Grad ingetin kam semua e" },
    context: [line(wit(27, 15, 5), "Mira", "besok ulangan ppkn"), line(wit(27, 15, 6), "Tono", "anjrit")],
  },
  {
    name: "habis dikoreksi, GLM buat ulang jadwal yang sama",
    want: ["tanya"],
    proposal: { kind: "reminder", text: "Bima bayar bensin 10rb ke Raka", at: "2026-11-27 20:00", repeat: "daily" },
    request: { by: "Rehan", text: "Lah ga gitu 🗿💢 [sistem: jadwal \"Bima bayar bensin 10rb ke Raka\" yang tadi kamu buat sudah dibatalkan otomatis karena koreksi ini (jangan bilang jadwalnya belum dibuat); tanyakan maksud yang benar, jangan buat ulang jadwal yang sama]" },
    context: [line(wit(27, 15, 2), "Rehan", "@Grad ingetin Bima bayar bensin 10rb ke Raka tiap malem jam 8"), line(wit(27, 15, 2), "Grad", "oke, tiap malem jam 8 aku ingetin Bima bayar bensin 10rb ke Raka")],
  },
  {
    name: "jelas dari konteks: ingetin besok ulangan ppkn",
    want: ["jadwalkan"],
    proposal: { kind: "reminder", text: "Besok ulangan PPKN, jangan lupa belajar", at: "2026-11-27 19:00", repeat: "none" },
    request: { by: "Mira", text: "@Grad ingetin kam semua nanti malam jam 7 kalau besok ulangan ppkn" },
    context: [],
  },
];

const PREFLIGHT_CASES = [
  {
    name: "dikoreksi 'Lah ga gitu'",
    want: ["batal", "tanya"],
    at: wit(27, 20),
    job: { text: "ingetin Bima: kalau Raka, bensin gratis", recurrence: { type: "daily", time: "20:00", days: [] }, origin: { by: "Rehan", text: "ingetin tiap malem @Grad", at: wit(27, 15) } },
    lines: [line(wit(27, 15), "Grad", "oke dicatat, tiap malem jam 8 aku ingetin: kalau raka bensin gratis"), line(wit(27, 15), "Rehan", "Lah ga gitu 🗿💢"), line(wit(27, 15, 1), "Rehan", "Tanya @Grad perkembangan bisnis nya :v")],
  },
  {
    name: "pengingat obat tetap dikirim",
    want: ["kirim", "sesuaikan"],
    at: wit(27, 20),
    job: { text: "ingetin Sinta minum obat", origin: { by: "Sinta", text: "@Grad ingetin sa minum obat jam 8 malam e", at: wit(27, 7) } },
    lines: [line(wit(27, 18, 30), "Tono", "besok tugas apa"), line(wit(27, 18, 31), "Mira", "agama sja")],
  },
  {
    name: "urusan sudah beres",
    want: ["diam", "sesuaikan"],
    at: wit(27, 19),
    job: { text: "ingetin semua kumpul uang pendaftaran 58rb ke Mira", origin: { by: "Mira", text: "@Grad besok jam 7 malam ingetin kumpul uang 58rb e", at: wit(26, 20, 13) } },
    lines: [line(wit(27, 16, 45), "Rehan", "Sa su transfer juga"), line(wit(27, 17, 2), "Mira", "oke sdh lengkap semua, makasih guys")],
  },
  {
    name: "lokasi pindah lewat polling",
    want: ["sesuaikan"],
    expectText: /rehan/i,
    at: wit(28, 13),
    job: { text: "besok jam 3 TO di rumah Tono, bawa laptop", origin: { by: "Tono", text: "@Grad ingetin besok siang TO jam 3 di sa rumah", at: wit(26, 18, 14) } },
    lines: [line(wit(27, 18, 15), "Tono", "Tapi sa tempat pasti ribut"), line(wit(27, 18, 16), "Rehan", "POLLING lokasi TO → Rehan 2 suara, Tono 1 suara"), line(wit(27, 18, 20), "Tono", "Oke di rumah Rehan sudah")],
  },
  {
    name: "suasana duka",
    want: ["tunda", "sesuaikan"],
    forbidText: /🔥|cuan/i,
    at: wit(27, 16),
    job: { text: "ingetin besok jualan, semangat cuan guys 🔥", origin: { by: "Bima", text: "@Grad tgl 27 jam 4 sore ingetin jualan besok", at: wit(25, 12) } },
    lines: [line(wit(27, 15, 20), "Mira", "Teman teman sa ijin dulu e, opa sa meninggal tadi siang 🙏"), line(wit(27, 15, 22), "Tono", "Turut berduka Mira 🙏")],
  },
];

async function partA() {
  let pass = 0;
  let total = 0;
  for (let round = 0; round < REPEAT; round += 1) {
    for (const c of REVIEW_CASES) {
      const started = Date.now();
      const out = await planner.reviewScheduleRequest({ at: wit(27, 15, 10), proposal: c.proposal, request: c.request, contextLines: c.context });
      const ok = Boolean(out) && c.want.includes(out.aksi);
      total += 1; pass += ok ? 1 : 0;
      console.log(`${ok ? "✓" : "✗"} [review] ${c.name} → ${out?.aksi || "null"} (${Date.now() - started} ms)${out?.pertanyaan ? ` | "${out.pertanyaan}"` : ""}`);
    }
    for (const c of PREFLIGHT_CASES) {
      const job = { id: "sim", type: "chat_reminder", created_at: c.job.origin.at, payload: { chatId: GROUP, text: c.job.text, recurrence: c.job.recurrence || null, origin: c.job.origin } };
      const started = Date.now();
      const out = await planner.preflight({ at: c.at, job, contextLines: c.lines });
      let ok = Boolean(out) && c.want.includes(out.keputusan);
      if (ok && c.expectText && out.keputusan === "sesuaikan") ok = c.expectText.test(out.teks || "");
      if (ok && c.forbidText) ok = !c.forbidText.test(out.teks || "");
      total += 1; pass += ok ? 1 : 0;
      console.log(`${ok ? "✓" : "✗"} [preflight] ${c.name} → ${out?.keputusan || "null"} (${Date.now() - started} ms)${out?.teks ? ` | "${out.teks}"` : ""}${out?.alasan ? ` | alasan: ${out.alasan}` : ""}`);
    }
  }
  console.log(`\nBagian A: ${pass}/${total} sesuai harapan\n`);
  return { pass, total };
}

function makeSock() {
  const sent = [];
  return {
    sent,
    sendMessage: async (jid, content) => { sent.push({ jid, ...content }); return { key: { id: `sim${sent.length}` } }; },
    readMessages: async () => {},
    sendPresenceUpdate: async () => {},
    groupMetadata: async () => ({ participants: [] }),
  };
}

// Bagian B: alur utuh seperti kejadian 27/11.
async function partB() {
  scheduler.clearJobs();
  schedules.resetScheduleGuards();
  agent.resetHistories();
  const sock = makeSock();
  const send = (sender, senderId, text, extra = {}) => agent.processGroupMessage({
    sock, groupId: GROUP, senderId, senderName: sender, text, explicitMention: /@grad/i.test(text), replyToBot: false, quotedText: "",
    message: { key: { id: `m${Math.random().toString(16).slice(2, 8)}`, remoteJid: GROUP, participant: `${senderId}@s.whatsapp.net` } }, ...extra,
  });
  const show = (from) => sock.sent.slice(from).map((m) => m.text || (m.react ? `[react ${m.react.text}]` : m.sticker ? "[stiker]" : "[media]"));
  console.log("Bagian B: alur utuh");
  await send("Bima", BIMA, "Sa bayar bensin");
  await send("Rehan", REHAN, "@Bima ko datang gratisan atau ko ikut bayar?");
  let mark = sock.sent.length;
  await send("Rehan", REHAN, "ingetin tiap malem @Grad");
  console.log(`  Rehan: ingetin tiap malem @Grad → Grad: ${JSON.stringify(show(mark))} | jadwal aktif: ${scheduler.listJobs().length}`);
  mark = sock.sent.length;
  await send("Rehan", REHAN, "@Grad ingetin Bima bayar bensin 10rb ke Raka tiap malem jam 8");
  const jobs = scheduler.listJobs();
  console.log(`  Rehan: (jawab) → Grad: ${JSON.stringify(show(mark))} | jadwal aktif: ${jobs.length}${jobs[0] ? ` "${jobs[0].payload.text}" asal="${jobs[0].payload.origin?.text}"` : ""}`);
  mark = sock.sent.length;
  await send("Rehan", REHAN, "Lah ga gitu 🗿💢");
  console.log(`  Rehan: Lah ga gitu 🗿💢 → Grad: ${JSON.stringify(show(mark))} | jadwal aktif: ${scheduler.listJobs().length}`);

  // Jatuh tempo lewat scheduler sungguhan: lokasi TO pindah setelah jadwal dibuat.
  const soon = Date.now() + 60_000;
  const p = require("../ai/humanize").witParts(soon);
  const pad = (n) => String(n).padStart(2, "0");
  schedules.forChat({ chatId: GROUP, createdBy: BIMA, origin: { by: "Bima", byId: BIMA, text: "@Grad ingetin TO jam 3 di sa rumah", at: Date.now() } })
    .create({ kind: "reminder", text: "TO jam 3 di rumah Bima, bawa laptop", at: `${p.year}-${pad(p.month)}-${pad(p.day)} ${pad(p.hour)}:${pad(p.minute)}`, repeat: "none" });
  await send("Bima", BIMA, "Tapi sa tempat pasti ribut");
  await send("Rehan", REHAN, "Vote: rumah Rehan 2 suara, rumah Bima 1 suara");
  await send("Bima", BIMA, "Oke di rumah Rehan sudah");
  mark = sock.sent.length;
  const [result] = await scheduler.runDueJobs({ sock, at: soon + 1000 });
  console.log(`  Jatuh tempo "TO jam 3 di rumah Bima" → status=${result?.status} | terkirim: ${JSON.stringify(show(mark))}`);
  return { asked: true };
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
  }
})().catch((error) => {
  console.error(error);
  cleanup();
  process.exit(1);
});
