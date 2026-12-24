// Validasi API nyata: pesan diedit setelah dijawab → Grad mengedit balasannya diam-diam (23 Des).
// Nama & nomor karangan. npm run simulate:edit
const { setupSimulatorEnv } = require("./simulator-setup");
const { cleanup } = setupSimulatorEnv();
require("dotenv").config({ quiet: true });
Object.assign(process.env, { AI_DEBOUNCE_MS: "0", AI_DEBOUNCE_DIRECT_MS: "0", AI_HUMAN_DELAY_SCALE: "0", AGENT_DANGLING_MODE: "off", EDIT_SETTLE_MS: "0" });
const agent = require("../ai/group-agent");
const log = console.log;
const cache = [];
console.log = (...parts) => { const m = /\[AGENT\].*cache=(\d+)%/.exec(parts.join(" ")); if (m) cache.push(+m[1]); };
let n = 0;
async function run([name, before, after, expected, check = null]) {
  const G = `1203630001${String(++n).padStart(5, "0")}@g.us`;
  const bubbles = new Map();
  let fresh = 0;
  const sock = { sendMessage: async (_jid, content) => {
    if (content.edit) { bubbles.set(content.edit.id, content.text); return { key: content.edit }; }
    if (content.delete) { bubbles.delete(content.delete.id); return { key: { id: "d" } }; }
    fresh += 1; const id = `b${n}-${fresh}`; bubbles.set(id, content.text || Object.keys(content)[0]); return { key: { id, fromMe: true, remoteJid: G } };
  }, readMessages: async () => {}, sendPresenceUpdate: async () => {}, groupMetadata: async () => ({ participants: [] }) };
  const who = { senderId: "6281200000001", senderName: "Dimas" };
  agent.remember(G, { sender: "Sari", senderId: "6281200000002", text: "info: Kamis 24 Des libur, Senin 28 Des masuk lagi. Ujian matematika Selasa 29 Des, ujian fisika Rabu 30 Des" });
  await agent.processGroupMessage({ sock, message: { key: { id: `q${n}`, remoteJid: G } }, groupId: G, ...who, text: before, explicitMention: true, replyToBot: false, quotedText: "" });
  const first = [...bubbles.values()].join(" / ");
  const sentBefore = fresh;
  const noted = agent.noteMessageChange(G, { type: "edit", messageId: `q${n}`, senderId: who.senderId, senderName: who.senderName, text: after });
  const started = Date.now();
  const result = await agent.correctAfterEdit({ historyKey: G, chatId: G, messageId: `q${n}`, noted, sock });
  const last = [...bubbles.values()].join(" / ");
  const ok = fresh === sentBefore && (expected === "ubah" ? result === "dikoreksi" : result !== "dikoreksi") && (!check || check(last, G));
  log(`[${ok ? "OK" : "GAGAL"}] ${name}: "${before}" → "${after}"\n   ${result} (${Date.now() - started} ms, pesan baru: ${fresh - sentBefore})\n   dulu: ${first}\n   jadi: ${last}`);
  return ok;
}
(async () => {
  const jobs = (chat) => require("../ai/scheduler").listJobs?.().filter((job) => JSON.stringify(job).includes(chat)) || [];
  const cases = [
    ["ganti mata pelajaran", "@Grad ujian matematika kapan?", "@Grad ujian fisika kapan?", "ubah", (text) => /rabu|30/i.test(text) && !/selasa/i.test(text)],
    ["ganti hitungan", "@Grad 25rb kali 30 berapa", "@Grad 25rb kali 40 berapa", "ubah", (text) => /1\.000\.000|1 ?jt|1 ?juta|sejuta/i.test(text)],
    ["ganti jam pengingat", "@Grad ingetin aku besok jam 7 pagi bawa buku", "@Grad ingetin aku besok jam 8 pagi bawa buku", "ubah", (text, chat) => { const list = jobs(chat); log(`   jadwal tersisa: ${list.length} ${list.map((job) => { const at = Object.entries(job).find(([key, value]) => /run|due|_at$|At$/.test(key) && Number(new Date(value)) > Date.now()); return at ? new Date(Number(new Date(at[1])) + 9 * 36e5).toISOString().slice(11, 16) : "?"; }).join(",")}`); return /8/.test(text) && list.length === 1; }],
    ["salah ketik", "@Grad ujian fisika kpan?", "@Grad ujian fisika kapan?", "biar"],
    ["tambah basa-basi", "@Grad ujian fisika kapan?", "@Grad ujian fisika kapan sih? lupa aku", "biar"],
    ["obrolan santai", "@Grad pagi", "@Grad pagi semua", "biar"],
  ];
  let ok = 0;
  for (const item of cases) if (await run(item)) ok += 1;
  log(`Ringkasan: ${ok}/${cases.length}; cache ${cache.join(",")}`);
  cleanup();
  process.exit(0);
})().catch((error) => { log(error); process.exit(1); });
