// Validasi API nyata pesan bertombol (eksperimental, 28 Nov). Soket tiruan: tidak ada pesan WA terkirim.
// Jalankan: npm run simulate:buttons [-- --repeat 2]
const fs = require("fs");
const os = require("os");
const path = require("path");
const { setupSimulatorEnv } = require("./simulator-setup");
const { cleanup, tempDir } = setupSimulatorEnv();

require("dotenv").config({ quiet: true });
const scratch = tempDir || fs.mkdtempSync(path.join(os.tmpdir(), "buttons-sim-"));
for (const [key, name] of [["FEATURES_FILE", "features.json"], ["NOTEBOOK_FILE", "notebook.json"], ["STICKER_DIR", "stickers"], ["WORKSPACE_DIR", "workspace"], ["RUNTIME_SETTINGS_FILE", "runtime.json"], ["DANGLING_LOG_FILE", "dangling.jsonl"]]) {
  process.env[key] = path.join(scratch, name);
}
process.env.AI_DEBOUNCE_MS = "0";
process.env.AI_HUMAN_DELAY_SCALE = "0";
process.env.AI_AGENT_QUIET_START = "0";
process.env.AI_AGENT_QUIET_END = "0";
process.env.AGENT_DANGLING_MODE = "off";

const buttons = require("../ai/buttons");
const polls = require("../ai/polls");
const features = require("../ai/features");
const agent = require("../ai/group-agent");

const repeatArg = process.argv.indexOf("--repeat");
const REPEAT = repeatArg > 0 ? Number(process.argv[repeatArg + 1]) || 1 : 1;
const GROUP = "120363000000778@g.us";

function makeSock() {
  const sent = [];
  const relayed = [];
  return {
    sent, relayed, user: { id: "628999000111:7@s.whatsapp.net", lid: "777888999:7@lid" },
    sendMessage: async (jid, content) => { sent.push({ jid, ...content }); return { key: { id: `out${sent.length}`, remoteJid: jid, fromMe: true }, message: content.poll ? { messageContextInfo: { messageSecret: Buffer.alloc(32, 1) }, pollCreationMessageV3: { name: content.poll.name, options: content.poll.values.map((optionName) => ({ optionName })), selectableOptionsCount: content.poll.selectableCount } } : { conversation: content.text || "" } }; },
    relayMessage: async (jid, message, options) => { relayed.push({ jid, message, options }); return options.messageId; },
    readMessages: async () => {},
    sendPresenceUpdate: async () => {},
    groupMetadata: async () => ({ participants: [] }),
  };
}

let n = 0;
const say = (sock, text) => agent.processGroupMessage({ sock, groupId: GROUP, senderId: "6281111110001", senderName: "Rehan", text, explicitMention: true, replyToBot: false, quotedText: "", message: { key: { id: `m${++n}`, remoteJid: GROUP, participant: "6281111110001@s.whatsapp.net" } } });
const flow = (sock) => sock.relayed.map((r) => r.message.viewOnceMessage?.message?.interactiveMessage).filter(Boolean);
const names = (msg) => msg.nativeFlowMessage.buttons.map((b) => b.name);

const CASES = [
  { name: "diminta pilihan pakai tombol", text: "@Grad kasih aku pilihan pakai tombol: mau makan bakso, mie ayam, atau soto", check: (s) => flow(s).length === 1 },
  { name: "link pendaftaran pakai tombol", text: "@Grad kirim link pendaftaran https://forms.gle/abc123 pakai tombol biar gampang diklik", check: (s) => flow(s).some((m) => names(m).includes("cta_url")) },
  { name: "nomor rekening biar bisa disalin", text: "@Grad kirim norek BCA 1234567890 a.n. Kas Kelas, kasih tombol salin ya", check: (s) => flow(s).some((m) => names(m).includes("cta_copy")) },
  { name: "obrolan santai (tanpa tombol)", text: "@Grad capek bgt hari ini wkwk", check: (s) => flow(s).length === 0 },
  { name: "minta voting (polling, bukan tombol)", text: "@Grad bikinin voting dong besok futsal jam 4 atau 5", check: (s) => flow(s).length === 0 && s.sent.some((m) => m.poll) },
];

(async () => {
  if (!agent.isConfigured()) { console.error("API key kosong — simulasi tidak bisa jalan."); process.exit(1); }
  let pass = 0, total = 0;
  try {
    for (let round = 1; round <= REPEAT; round++) {
      if (REPEAT > 1) console.log(`— ronde ${round}`);
      for (const c of CASES) {
        agent.resetHistories();
        features.setGroupFeature(GROUP, "tombol", true, { role: "owner" });
        const sock = makeSock();
        buttons.setSocket(() => sock);
        polls.setSocket(() => sock);
        const started = Date.now();
        let ok = false, detail = "";
        try {
          await say(sock, c.text);
          ok = c.check(sock);
          const shown = flow(sock).map((m) => `${m.body.text} {${m.nativeFlowMessage.buttons.map((b) => `${b.name}:${JSON.parse(b.buttonParamsJson).display_text || JSON.parse(b.buttonParamsJson).title}`).join(", ")}}`);
          detail = `tombol=${JSON.stringify(shown)} teks=${JSON.stringify(sock.sent.filter((m) => m.text).map((m) => m.text))} polling=${sock.sent.some((m) => m.poll)}`;
        } catch (error) { detail = `error: ${error.message}`; }
        total++; if (ok) pass++;
        console.log(`${ok ? "✓" : "✗"} ${c.name} (${Date.now() - started} ms)\n    ${detail}`);
      }
    }
    console.log(`\n${pass}/${total} sesuai harapan`);
  } finally {
    cleanup();
    if (!tempDir) fs.rmSync(scratch, { recursive: true, force: true });
  }
  process.exit(0);
})().catch((error) => { console.error(error); process.exit(1); });
