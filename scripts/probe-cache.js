// Ukur prompt cache di obrolan beruntun (API nyata, soket tiruan). npm run probe:cache [-- 6]
const fs = require("fs");
const os = require("os");
const path = require("path");
const { setupSimulatorEnv } = require("./simulator-setup");
const { cleanup, tempDir } = setupSimulatorEnv();
require("dotenv").config({ quiet: true });
const scratch = tempDir || fs.mkdtempSync(path.join(os.tmpdir(), "cache-probe-"));
for (const [key, name] of [["FEATURES_FILE", "features.json"], ["NOTEBOOK_FILE", "notebook.json"], ["STICKER_DIR", "stickers"], ["WORKSPACE_DIR", "workspace"], ["RUNTIME_SETTINGS_FILE", "runtime.json"], ["DANGLING_LOG_FILE", "dangling.jsonl"]]) process.env[key] = path.join(scratch, name);
Object.assign(process.env, { AI_DEBOUNCE_MS: "0", AI_HUMAN_DELAY_SCALE: "0", AI_AGENT_QUIET_START: "0", AI_AGENT_QUIET_END: "0", AGENT_DANGLING_MODE: "off" });
const agent = require("../ai/group-agent");
const usage = require("../ai/agent/usage");
const GROUP = "120363000000779@g.us";
const N = Number(process.argv[2]) || 6;
const LINES = process.env.PROBE_LINES ? JSON.parse(process.env.PROBE_LINES) : ["@Grad pagi", "@Grad hari ini enaknya makan apa ya", "@Grad kalau soto gimana", "@Grad oke deh, makasih", "@Grad btw 17 x 23 berapa", "@Grad sip", "@Grad kamu suka hujan ga", "@Grad wkwk oke"];
const replies = [];
const sock = { sendMessage: async (jid, c) => (c.text && replies.push(c.text), { key: { id: `o${Math.random()}`, remoteJid: jid, fromMe: true }, message: { conversation: c.text || "" } }), readMessages: async () => {}, sendPresenceUpdate: async () => {}, groupMetadata: async () => ({ participants: [] }) };
(async () => {
  const seen = [];
  const orig = usage.logTask || null;
  const log = console.log;
  console.log = (...a) => { const t = a.join(" "); const m = t.match(/\[AGENT\].*token=(\d+) cache=(\S+)/); if (m) seen.push(`token=${m[1]} cache=${m[2]}`); };
  try {
    for (let i = 0; i < N; i++) {
      await agent.processGroupMessage({ sock, groupId: GROUP, senderId: "6281111110001", senderName: "Rehan", text: LINES[i % LINES.length], explicitMention: true, replyToBot: false, quotedText: "", message: { key: { id: `c${i}`, remoteJid: GROUP, participant: "6281111110001@s.whatsapp.net" } } });
      log(`pesan ${i + 1}: ${seen.at(-1) || "(tanpa panggilan GLM)"}${process.env.PROBE_LINES ? ` · "${replies.splice(0).join(" / ")}"` : ""}`);
    }
  } finally { console.log = log; cleanup(); if (!tempDir) fs.rmSync(scratch, { recursive: true, force: true }); }
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
