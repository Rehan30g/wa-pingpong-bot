// Validasi API nyata: "@Grad itu apa" setelah video dikirim terpisah (kasus 24 Des). Video karangan.
const { setupSimulatorEnv } = require("./simulator-setup");
const { cleanup } = setupSimulatorEnv();
require("dotenv").config({ quiet: true });
Object.assign(process.env, { AI_DEBOUNCE_MS: "0", AI_DEBOUNCE_DIRECT_MS: "0", AI_HUMAN_DELAY_SCALE: "0", AGENT_DANGLING_MODE: "off", AGENT_DELEGATE: "true" });
const fs = require("fs"), os = require("os"), path = require("path");
const { execFileSync } = require("child_process");
const agent = require("../ai/group-agent");
const log = console.log; console.log = () => {};
const make = (color, text) => { const file = path.join(os.tmpdir(), `vid-${color}-${process.pid}.mp4`); execFileSync("ffmpeg", ["-y", "-loglevel", "error", "-f", "lavfi", "-i", `color=c=white:s=480x360:d=5:r=15`, "-f", "lavfi", "-i", `color=c=${color}:s=90x90:d=5:r=15`, "-filter_complex", `[0][1]overlay=x='20+t*70':y=140,drawtext=text='${text}':x=120:y=40:fontsize=40:fontcolor=black`, "-pix_fmt", "yuv420p", file]); const buffer = fs.readFileSync(file); fs.rmSync(file); return buffer; };
(async () => {
  const videos = { V1: make("blue", "LATIHAN SENIN"), V2: make("red", "RAPAT JUMAT") };
  agent.setRawMediaLoader(async (ref) => (videos[ref.key.id] ? { buffer: videos[ref.key.id], kind: "video", ext: "mp4" } : null));
  let ok = 0; const total = 3;
  for (let i = 1; i <= total; i++) {
    const G = `12036300009970${i}@g.us`; const P = { Bimo: "6281200000001", Sari: "6281200000002" };
    const put = (s, text, extra = {}) => agent.remember(G, { sender: s, senderId: P[s], text, ...extra });
    const video = (id) => ({ hasVideo: true, media: { type: "video", kind: "attachment", format: "video" }, messageRef: { key: { id }, message: { videoMessage: {} } } });
    put("Sari", "Grad ga bisa liat foto/video sekali lihat"); agent.remember(G, { sender: "Grad", senderId: "BOT", isBot: true, text: "sekali lihat ga kebaca." });
    put("Bimo", "coba lihat"); put("Bimo", "[mengirim video]", video("V1")); put("Bimo", "[mengirim video]", video("V2"));
    const sock = { sendMessage: async () => ({ key: { id: "x" + Math.random() } }), readMessages: async () => {}, sendPresenceUpdate: async () => {}, groupMetadata: async () => ({ participants: [] }) };
    const started = Date.now();
    const result = await agent.processGroupMessage({ sock, message: { key: { id: `q${i}`, remoteJid: G } }, groupId: G, senderId: P.Bimo, senderName: "Bimo", text: "@Grad itu apa", explicitMention: true, replyToBot: false, quotedText: "" });
    const good = result.toolCounts?.watch_video > 0 && /jumat|merah/i.test(result.text || "") && !/sekali lihat/i.test(result.text || "");
    if (good) ok += 1;
    log(`[${good ? "OK" : "GAGAL"}] ${((Date.now() - started) / 1000).toFixed(1)} dtk ${JSON.stringify(result.toolCounts || {})} Grad: ${result.text || result.action}`);
  }
  log(`Ringkasan: ${ok}/${total}`); cleanup(); process.exit(0);
})().catch((error) => { log(error); process.exit(1); });
