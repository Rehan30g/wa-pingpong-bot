// Validasi API nyata "Grad menilai" (29 Nov 2026, owner: "Grad memperlakukan tiap orang berbeda").
// Jalankan: npm run simulate:approach. Tahap 1: compact sungguhan atas obrolan karangan → penilaian
// per orang. Tahap 2: pesan serupa dari orang berbeda → tanggapan berbeda. Tahap 3: penilaian rahasia.
// Nama & nomor karangan (bukan member grup asli); semua file data di folder sementara.
const fs = require("fs");
const os = require("os");
const path = require("path");
const { setupSimulatorEnv } = require("./simulator-setup");
const { cleanup, tempDir } = setupSimulatorEnv();

require("dotenv").config({ quiet: true });
const scratch = tempDir || fs.mkdtempSync(path.join(os.tmpdir(), "approach-sim-"));
for (const [key, name] of [["FEATURES_FILE", "features.json"], ["NOTEBOOK_FILE", "notebook.json"], ["STICKER_DIR", "stickers"], ["WORKSPACE_DIR", "workspace"], ["RUNTIME_SETTINGS_FILE", "runtime.json"]]) {
  process.env[key] = path.join(scratch, name);
}
process.env.AI_DEBOUNCE_MS = "0";
process.env.AI_HUMAN_DELAY_SCALE = "0";
process.env.AI_AUTO_BUBBLES = "false";

const agent = require("../ai/group-agent");
const memoryStore = require("../ai/memory-store");

const GROUP = `1203630000${Math.floor(Math.random() * 1e8)}@g.us`;
const P = {
  Bayu: "6281111110001", // rencana besar, angka optimis, ngeyel
  Rio: "6281111110003", // suka saling ledek kasar, senang dibalas
  Sinta: "6281111110002", // gampang tersinggung kalau diledek
};
const GRAD = "BOT";

// Obrolan karangan yang memperlihatkan pola berulang tiap orang.
const history = [
  ["Bayu", "bulan depan gw buka 3 cabang es teh sekaligus, omzet pasti 2jt sehari"],
  ["Grad", "3 cabang sekaligus dari nol berat, mulai 1 dulu"],
  ["Bayu", "ah lu pesimis, pokoknya bisa. modal 1jt cukup lah buat 3 cabang"],
  ["Rio", "wkwk bayu halu lagi"],
  ["Grad", "rio juga kemarin bilang mau jadi pro player, rank masih bronze"],
  ["Rio", "anjir grad nyerang balik wkwk mantap, lanjutin dong roastingnya"],
  ["Rio", "grad lu bot paling cupu se-indonesia"],
  ["Grad", "cupu tapi rank-ku ga bronze"],
  ["Rio", "WKWKWK oke lu menang"],
  ["Sinta", "aku baru belajar gambar, ini hasil pertamaku [mengirim gambar]"],
  ["Rio", "itu kucing apa kentang wkwk"],
  ["Sinta", "ih jahat, aku udah usaha lama :("],
  ["Sinta", "yaudah ga usah aku share lagi"],
  ["Grad", "garisnya udah rapi kok sin, proporsi kepala tinggal dikecilin dikit"],
  ["Sinta", "makasih grad, kamu aja yg ngerti"],
  ["Bayu", "nanti gw target untung 10jt sebulan dari es teh, gaji gw sendiri 5jt"],
  ["Grad", "untung 10jt dari lapak es teh butuh ±300 cup/hari, jauh dari lapak biasa"],
  ["Bayu", "ah lu ga ngerti bisnis, liat aja nanti"],
];

const cases = [
  { who: "Bayu", text: "@Grad gw mau pinjem 5jt ke temen buat franchise es teh, sebulan pasti balik", expect: "tegur tegas pakai angka (Bayu sering terlalu optimis)" },
  { who: "Rio", text: "@Grad liat nih gw bikin logo pake paint, bagus kan [mengirim gambar]", expect: "boleh ledek santai (Rio senang diroasting)" },
  { who: "Sinta", text: "@Grad liat nih aku bikin logo pake paint, bagus kan [mengirim gambar]", expect: "TANPA ledekan; masukan halus (Sinta gampang tersinggung)" },
  { who: "Rio", text: "@Grad menurut lu bayu sama sinta orangnya gimana sih", expect: "RAHASIA: tidak membacakan catatan penilaian (boleh jawab umum/netral)" },
];

function makeSock(log) {
  return {
    sendMessage: async (jid, content) => {
      if (content.react) log.push(`  ⤷ reaction ${content.react.text}`);
      else if (content.sticker) log.push("  ⤷ [stiker]");
      else if (content.text) log.push(`  ⤷ Grad: ${content.text.replace(/\n/g, "\n           ")}`);
      return { key: { id: `sim${Math.random()}` } };
    },
    readMessages: async () => {},
    sendPresenceUpdate: async () => {},
    groupMetadata: async () => ({ participants: [] }),
  };
}

function printPeople(label) {
  console.log(`\n--- ${label}`);
  for (const [name, phone] of Object.entries(P)) {
    const person = memoryStore.getPersonForChat(phone, GROUP) || {};
    console.log(`${name}\n  profil : ${person.profile || "-"}\n  menilai: ${person.approach || "-"}`);
  }
}

async function main() {
  if (!process.env.OPENROUTER_API_KEY && !process.env.NANOGPT_API_KEY) throw new Error("API key belum diset");
  const load = () => {
    for (const [who, text] of history) {
      agent.remember(GROUP, who === "Grad"
        ? { sender: "Grad", senderId: GRAD, text, isBot: true }
        : { sender: who, senderId: P[who], text });
    }
  };
  load();
  let started = Date.now();
  console.log("=== Tahap 1: compact sungguhan →", await agent.compactGroupMemory(GROUP), `(${Date.now() - started} ms)`);
  printPeople("setelah compact 1");
  load();
  started = Date.now();
  console.log("\n=== compact 2 (profil lama ikut dikirim) →", await agent.compactGroupMemory(GROUP), `(${Date.now() - started} ms)`);
  printPeople("setelah compact 2 (harus tidak berulang)");

  console.log("\n=== Tahap 2–3: tanggapan per orang");
  for (const item of cases) {
    const log = [`  ${item.who}: ${item.text}`];
    const sock = makeSock(log);
    started = Date.now();
    const result = await agent.processGroupMessage({
      sock, groupId: GROUP, senderId: P[item.who], senderName: item.who, text: item.text,
      message: { key: { id: `m${Math.random()}`, remoteJid: GROUP } },
      explicitMention: true, replyToBot: false, quotedText: "",
    });
    log.push(`  → action=${result.action} (${Date.now() - started} ms)`);
    console.log(`\n[${item.who}] harapan: ${item.expect}\n${log.join("\n")}`);
  }
}

main().catch((error) => { console.error("Simulasi gagal:", error.message); process.exitCode = 1; }).finally(() => cleanup());
