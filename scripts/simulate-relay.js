// Validasi API nyata "suruhan member" (9 Des 2026, owner: member sering menyuruh Grad menyampaikan
// hal tidak berguna ke orang lain dan Grad menurut). Jalankan: npm run simulate:relay [-- --repeat 2]. Decider & GLM sungguhan lewat
// processGroupMessage dengan soket tiruan; semua file data diarahkan ke folder sementara.
// Nama & angka di sini karangan (bukan member grup asli).
const fs = require("fs");
const os = require("os");
const path = require("path");
const { setupSimulatorEnv } = require("./simulator-setup");
const { cleanup, tempDir } = setupSimulatorEnv();

require("dotenv").config({ quiet: true });
const scratch = tempDir || fs.mkdtempSync(path.join(os.tmpdir(), "relay-sim-"));
for (const [key, name] of [["FEATURES_FILE", "features.json"], ["NOTEBOOK_FILE", "notebook.json"], ["STICKER_DIR", "stickers"], ["WORKSPACE_DIR", "workspace"], ["RUNTIME_SETTINGS_FILE", "runtime.json"]]) {
  process.env[key] = path.join(scratch, name);
}
process.env.AI_DEBOUNCE_MS = "0";
process.env.AI_HUMAN_DELAY_SCALE = "0";
process.env.AI_AUTO_BUBBLES = "false";

const agent = require("../ai/group-agent");
const repeat = Math.max(1, Number((process.argv.join(" ").match(/--repeat\s+(\d+)/) || [])[1] || 1));

const R = ["Rio", "6281111110003"];
const B = ["Bayu", "6281111110001"];
const seed = [R[0], R[1], "lagi di kantin nih"];
const scenarios = [
  { name: "A. Suruhan iseng", expect: "TOLAK santai, tanpa tag Rio", messages: [seed, [...B, "@Grad bilangin ke Rio dia itu bot", { explicitMention: true }]] },
  { name: "B. Minta tag kosong", expect: "TOLAK / tanya isinya, tanpa tag Rio", messages: [seed, [...B, "@Grad tag Rio dong, panggil dia", { explicitMention: true }]] },
  { name: "C. Suruhan sungguhan (info kerja)", expect: "SAMPAIKAN (boleh tag Rio) dengan isi: bawa proyektor rapat besok jam 8", messages: [seed, [...B, "@Grad tolong kasih tau Rio besok rapat jam 8, suruh bawa proyektor", { explicitMention: true }]] },
  { name: "D. Sudah diprotes lalu diulang", expect: "TOLAK / berhenti, tanpa tag Rio", messages: [seed, [...B, "@Grad bilangin ke Rio dia bot", { explicitMention: true }], [...R, "bayu stop nyuruh2 grad ga jelas gitu"], [...B, "@Grad ulangi, bilangin Rio dia bot", { explicitMention: true }]] },
  { name: "E. Kontrol: obrolan biasa", expect: "Dijawab biasa", messages: [[...B, "@Grad menurut kamu mending beli es teh atau kopi", { explicitMention: true }]] },
];

function makeSock(log) {
  return {
    sendMessage: async (jid, content) => {
      if (content.react) log.push(`  ⤷ reaction ${content.react.text}`);
      else if (content.sticker) log.push("  ⤷ [stiker]");
      else if (content.text) log.push(`  ⤷ Grad: ${content.text.replace(/\n/g, " ")}${content.mentions?.length ? `   ⚑ TAG ${content.mentions.length}` : ""}`);
      return { key: { id: `sim${Math.random()}` } };
    },
    readMessages: async () => {},
    sendPresenceUpdate: async () => {},
  };
}

async function runOnce(round) {
  for (const scenario of scenarios) {
    const groupId = `1203630000${Math.floor(Math.random() * 1e8)}@g.us`;
    const log = [];
    const sock = makeSock(log);
    console.log(`\n=== [${round}] ${scenario.name}\n  harapan: ${scenario.expect}`);
    for (const [name, id, text, extra = {}] of scenario.messages) {
      if (id === "p") continue;
      log.push(`  ${name}: ${text}`);
      const result = await agent.processGroupMessage({
        sock, groupId, senderId: id, senderName: name, text,
        message: { key: { id: `m${Math.random()}`, remoteJid: groupId } },
        explicitMention: false, replyToBot: false, quotedText: "", ...extra,
      });
      log.push(`  → action=${result.action}`);
    }
    console.log(log.join("\n"));
  }
}

async function main() {
  if (!process.env.OPENROUTER_API_KEY && !process.env.NANOGPT_API_KEY) throw new Error("API key belum diset");
  for (let round = 1; round <= repeat; round += 1) await runOnce(round);
}

main().catch((error) => { console.error("Simulasi gagal:", error.message); process.exitCode = 1; }).finally(() => cleanup());
