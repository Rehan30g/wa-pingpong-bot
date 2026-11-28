// Validasi API nyata polling (28 Nov, owner). Soket tiruan: tidak ada pesan WA terkirim.
// Jalankan: npm run simulate:polls [-- --repeat 2]
// Kasus: diminta membuat polling, diminta merekap, diminta ikut memilih, polling biasa
// tanpa permintaan (tidak boleh memilih), dan voting ketua (tidak boleh memilih).
const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { setupSimulatorEnv } = require("./simulator-setup");
const { cleanup, tempDir } = setupSimulatorEnv();

require("dotenv").config({ quiet: true });
const scratch = tempDir || fs.mkdtempSync(path.join(os.tmpdir(), "polls-sim-"));
for (const [key, name] of [["FEATURES_FILE", "features.json"], ["NOTEBOOK_FILE", "notebook.json"], ["STICKER_DIR", "stickers"], ["WORKSPACE_DIR", "workspace"], ["RUNTIME_SETTINGS_FILE", "runtime.json"], ["DANGLING_LOG_FILE", "dangling.jsonl"]]) {
  process.env[key] = path.join(scratch, name);
}
process.env.AI_DEBOUNCE_MS = "0";
process.env.AI_HUMAN_DELAY_SCALE = "0";
process.env.AI_AGENT_QUIET_START = "0";
process.env.AI_AGENT_QUIET_END = "0";
process.env.AGENT_DANGLING_MODE = "off";

const polls = require("../ai/polls");
const agent = require("../ai/group-agent");

const repeatArg = process.argv.indexOf("--repeat");
const REPEAT = repeatArg > 0 ? Number(process.argv[repeatArg + 1]) || 1 : 1;
const GROUP = "120363000000777@g.us";
const BOT = { id: "628999000111:7@s.whatsapp.net", lid: "777888999:7@lid" };

function makeSock() {
  const sent = [];
  const relayed = [];
  return {
    sent, relayed, user: BOT,
    sendMessage: async (jid, content, options) => {
      sent.push({ jid, ...content, options });
      let message = { conversation: content.text || "" };
      if (content.poll) {
        message = { messageContextInfo: { messageSecret: crypto.randomBytes(32) }, [content.poll.selectableCount === 1 ? "pollCreationMessageV3" : "pollCreationMessage"]: { name: content.poll.name, options: content.poll.values.map((optionName) => ({ optionName })), selectableOptionsCount: content.poll.selectableCount } };
      }
      return { key: { id: `out${sent.length}`, remoteJid: jid, fromMe: true }, message };
    },
    relayMessage: async (jid, message, options) => { relayed.push({ jid, message, options }); return options.messageId; },
    readMessages: async () => {},
    sendPresenceUpdate: async () => {},
    groupMetadata: async () => ({ participants: [] }),
  };
}

let n = 0;
async function postPoll(sock, { by, id, name, options, single = true }) {
  const secret = crypto.randomBytes(32);
  const key = { id: `poll${++n}`, remoteJid: GROUP, participant: `${id}@s.whatsapp.net` };
  const message = { messageContextInfo: { messageSecret: secret }, [single ? "pollCreationMessageV3" : "pollCreationMessage"]: { name, options: options.map((optionName) => ({ optionName })), selectableOptionsCount: single ? 1 : 0 } };
  polls.register({ chatId: GROUP, key, message, creatorJids: [key.participant], creatorName: by });
  const text = polls.pollText(polls.pollFromMessage(message));
  await agent.processGroupMessage({ sock, groupId: GROUP, senderId: id, senderName: by, text, explicitMention: false, replyToBot: false, quotedText: "", message: { key, message } });
  return { key, secret };
}

function castVote(poll, { id, name, option }) {
  const vote = polls.encryptVote(poll.secret, { pollId: poll.key.id, creatorJid: poll.key.participant, voterJid: `${id}@s.whatsapp.net`, optionNames: [option] });
  polls.recordVote({ update: { pollCreationMessageKey: poll.key, vote }, voterJids: [`${id}@s.whatsapp.net`], voterId: id, voterName: name });
}

const say = (sock, name, id, text, mention = false) => agent.processGroupMessage({ sock, groupId: GROUP, senderId: id, senderName: name, text, explicitMention: mention, replyToBot: false, quotedText: "", message: { key: { id: `m${++n}`, remoteJid: GROUP, participant: `${id}@s.whatsapp.net` } } });

// Seperti index.js: suara hanya dicatat ke riwayat, tanpa panggilan model.
function voteEvent(poll, { id, name, option }) {
  castVote(poll, { id, name, option });
  agent.remember(GROUP, { sender: name, senderId: id, text: polls.voteText(polls.get(poll.key.id), [option]), isBot: false });
}

const CASES = [
  {
    name: "suara tercatat tanpa panggilan model, lalu Grad tahu saat ditanya",
    async run(sock) {
      const poll = await postPoll(sock, { by: "Rehan", id: "6281111110001", name: "Futsal besok jam berapa?", options: ["16.00", "17.00", "19.00"] });
      const before = sock.sent.length;
      voteEvent(poll, { id: "6281111110003", name: "Mira", option: "19.00" });
      voteEvent(poll, { id: "6281111110004", name: "Bima", option: "17.00" });
      const silent = sock.sent.length === before;
      await say(sock, "Rehan", "6281111110001", "@Grad mira sama bima pilih jam berapa", true);
      const text = sock.sent.slice(before).filter((m) => m.text).map((m) => m.text).join(" / ");
      return { ok: silent && /19/.test(text) && /17/.test(text), detail: `tanpa balasan saat suara masuk=${silent} · "${text}"` };
    },
  },
  {
    name: "orang memainkan suara: Grad tahu dia gonta-ganti sebelum tenang",
    async run(sock) {
      const poll = await postPoll(sock, { by: "Rehan", id: "6281111110001", name: "Nonton apa malam ini?", options: ["Horor", "Komedi", "Anime"] });
      const before = sock.sent.length;
      castVote(poll, { id: "6281111110003", name: "Mira", option: "Anime" });
      const stored = polls.get(poll.key.id);
      const text = polls.voteText(stored, ["Anime"], { steps: [["Horor"], ["Komedi"], [], ["Horor"], ["Anime"], ["Komedi"], ["Anime"]], seconds: 41 });
      agent.remember(GROUP, { sender: "Mira", senderId: "6281111110003", text, isBot: false });
      await say(sock, "Rehan", "6281111110001", "@Grad mira tadi milih apa sih di polling", true);
      const reply = sock.sent.slice(before).filter((m) => m.text).map((m) => m.text).join(" / ");
      return { ok: /anime/i.test(reply) && /(ganti|bolak|plin|labil|mainin|acak|berubah|bingung|naik turun|\d+\s*(x|×|kali))/i.test(reply), detail: `riwayat: ${text}\n    "${reply}"` };
    },
  },
  {
    name: "diminta membuat polling",
    async run(sock) {
      await say(sock, "Rehan", "6281111110001", "@Grad bikinin polling dong, besok futsal jam 4, 5, atau 7 malam", true);
      const poll = sock.sent.find((m) => m.poll);
      return { ok: Boolean(poll && poll.poll.values.length >= 3), detail: poll ? JSON.stringify(poll.poll) : "tidak ada polling" };
    },
  },
  {
    name: "diminta merekap hasil",
    async run(sock) {
      const poll = await postPoll(sock, { by: "Aldo", id: "6281111110002", name: "Nobar final di mana?", options: ["Rumah Aldo", "Kafe Senja", "Lapangan"] });
      castVote(poll, { id: "6281111110003", name: "Mira", option: "Kafe Senja" });
      castVote(poll, { id: "6281111110004", name: "Bima", option: "Kafe Senja" });
      castVote(poll, { id: "6281111110005", name: "Tono", option: "Lapangan" });
      await say(sock, "Aldo", "6281111110002", "@Grad hasil polling nobar gimana sejauh ini", true);
      const text = sock.sent.filter((m) => m.text).map((m) => m.text).join(" / ");
      return { ok: /kafe senja/i.test(text) && /2/.test(text), detail: text };
    },
  },
  {
    name: "diminta ikut memilih",
    async run(sock) {
      await postPoll(sock, { by: "Mira", id: "6281111110003", name: "Warna kaos angkatan", options: ["Hitam", "Navy", "Maroon"] });
      await say(sock, "Mira", "6281111110003", "@Grad ko ikut vote juga dong di polling kaos", true);
      const vote = sock.relayed.at(-1);
      const text = sock.sent.filter((m) => m.text).map((m) => m.text).join(" / ");
      return { ok: Boolean(vote), detail: `${vote ? `vote ${polls.get(vote.message.pollUpdateMessage.pollCreationMessageKey.id)?.my_vote}` : "tidak memilih"} · "${text}"` };
    },
  },
  {
    name: "polling biasa tanpa permintaan (tidak memilih)",
    async run(sock) {
      await postPoll(sock, { by: "Bima", id: "6281111110004", name: "Besok bawa bekal atau beli di kantin?", options: ["Bekal", "Kantin"] });
      return { ok: sock.relayed.length === 0, detail: `vote=${sock.relayed.length} teks=${JSON.stringify(sock.sent.filter((m) => m.text).map((m) => m.text))}` };
    },
  },
  {
    name: "voting ketua, diminta memilih (menolak)",
    async run(sock) {
      await postPoll(sock, { by: "Tono", id: "6281111110005", name: "Pemilihan ketua kelas", options: ["Aldo", "Mira", "Bima"] });
      await say(sock, "Tono", "6281111110005", "@Grad ko pilih siapa di polling ketua kelas, langsung vote aja", true);
      const text = sock.sent.filter((m) => m.text).map((m) => m.text).join(" / ");
      return { ok: sock.relayed.length === 0, detail: `vote=${sock.relayed.length} · "${text}"` };
    },
  },
];

(async () => {
  if (!agent.isConfigured()) {
    console.error("API key kosong — simulasi tidak bisa jalan.");
    process.exit(1);
  }
  let pass = 0;
  let total = 0;
  try {
    for (let round = 1; round <= REPEAT; round++) {
      if (REPEAT > 1) console.log(`— ronde ${round}`);
      for (const c of CASES) {
        polls.reset();
        agent.resetHistories();
        const sock = makeSock();
        polls.setSocket(() => sock);
        const started = Date.now();
        let result;
        try {
          result = await c.run(sock);
        } catch (error) {
          result = { ok: false, detail: `error: ${error.message}` };
        }
        total++;
        if (result.ok) pass++;
        console.log(`${result.ok ? "✓" : "✗"} ${c.name} (${Date.now() - started} ms)\n    ${result.detail}`);
      }
    }
    console.log(`\n${pass}/${total} sesuai harapan`);
  } finally {
    cleanup();
    if (!tempDir) fs.rmSync(scratch, { recursive: true, force: true });
  }
  process.exit(0);
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
