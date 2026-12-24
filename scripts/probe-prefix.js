// Berapa banyak awalan prompt yang sama dengan panggilan sebelumnya (= bisa dibaca dari cache)?
// Tanpa API nyata: server tiruan, obrolan karangan. npm run probe:prefix [-- 40]
const { setupIsolatedTestEnv } = require("../test/helpers/test-env");
const { cleanup } = setupIsolatedTestEnv("probe-prefix-");
Object.assign(process.env, { AI_DEBOUNCE_MS: "0", AI_DEBOUNCE_DIRECT_MS: "0", AI_HUMAN_DELAY_SCALE: "0", AGENT_DELEGATE: "true", AGENT_DANGLING_MODE: "off" });
for (const key of ["AI_HISTORY_LIMIT", "AI_COMPACT_TRIGGER", "AI_COMPACT_RETAIN"]) if (process.env[`P_${key}`]) process.env[key] = process.env[`P_${key}`];
const { createMockOpenRouter } = require("../test/helpers/mock-openrouter");
const agent = require("../ai/group-agent");
const GROUP = "120363000000779@g.us";
const N = Number(process.argv[2]) || 40;
const PEOPLE = [["Bimo", "628111000001"], ["Sari", "628111000002"], ["Dimas", "628111000003"]];
const LINES = ["jadwal futsal minggu jam berapa", "aku bawa bola ya", "yang iuran kas belum siapa", "besok ujian matematika bab 3", "tadi siapa yang bawa kunci lapangan", "wkwk lupa mulu", "ntar sore kumpul di taman ga", "makalah sejarah udah dikumpul", "@Grad kapan futsal", "@Grad siapa yg bawa bola"];
const registers = ["main", "serius"];
const serialize = (body) => JSON.stringify(body.tools || []) + "\u0001" + body.messages.map((m) => `${m.role}:${typeof m.content === "string" ? m.content : JSON.stringify(m.content)}`).join("\u0001");
(async () => {
  const mock = await createMockOpenRouter({ chat: ["oke"] }).start();
  let version = 0;
  mock.script.compact = () => { version += 1; return JSON.stringify({ ops: [{ op: "add", id: 0, kind: "fakta", text: `fakta baru nomor ${version} soal futsal dan iuran kas` }], glm_memory: `Memori versi ${version}. ` + "Fakta grup futsal dan iuran kas. ".repeat(60), jev_context: "topik futsal", episode: `Episode ${version}: futsal, iuran kas, ujian matematika, dan makalah sejarah dibahas.`, people: [], relationships: [] }); };
  const sock = { sendMessage: async () => ({ key: { id: `o${Math.random()}` } }), readMessages: async () => {}, sendPresenceUpdate: async () => {} };
  const rows = [];
  let previous = null;
  try {
    for (let i = 0; i < N; i++) {
      const [name, phone] = PEOPLE[i % 3];
      const text = LINES[(i * 7) % LINES.length] + (i % 4 ? "" : ` ${i}`);
      const mention = i % 2 === 1;
      mock.script.register = { choice: registers[Math.floor(i / 3) % 2], confidence: 0.9 };
      mock.script.decision = { choice: mention ? "reply" : "ignore", confidence: 0.95 };
      const before = mock.state.chat.length;
      if (i % 7 === 3) agent.remember(GROUP, { sender: "Sari", senderId: "628111000002", text: "[mengirim stiker: ngakak]", media: { type: "image", kind: "sticker", format: "webp", dataUrl: "data:image/webp;base64,AAAA" } });
      if (i % 11 === 5) agent.remember(GROUP, { sender: "Dimas", senderId: "628111000003", text: '[voice note 0:05] "nanti aku telat"', audio: { mp3: Buffer.from("x"), seconds: 5 } });
      await agent.processGroupMessage({ sock, message: { key: { id: `m${i}`, remoteJid: GROUP } }, groupId: GROUP, senderId: phone, senderName: name, text: mention && !/@Grad/.test(text) ? `@Grad ${text}` : text, explicitMention: mention, replyToBot: false, quotedText: "" });
      await new Promise((resolve) => setTimeout(resolve, 5));
      for (const body of mock.state.chat.slice(before)) {
        if (body.response_format) { rows.push({ i, compact: true }); continue; }
        const now = serialize(body);
        let same = 0;
        if (previous) while (same < Math.min(now.length, previous.length) && now[same] === previous[same]) same += 1;
        rows.push({ i, total: now.length, same, at: now.slice(Math.max(0, same - 40), same + 50).replace(/\s+/g, " "), was: previous?.slice(same, same + 50).replace(/\s+/g, " ") });
        previous = now;
      }
    }
  } finally { await mock.stop(); cleanup(); }
  const calls = rows.filter((row) => !row.compact).slice(1);
  if (process.env.VERBOSE) for (const row of calls) console.log(`#${row.i} ${Math.round((row.same / row.total) * 100)}% dari ${row.total} | …${row.at}  ⟵ dulu: ${row.was}`);
  const sum = (key) => calls.reduce((total, row) => total + row[key], 0);
  console.log(`panggilan=${calls.length} pemadatan=${rows.filter((row) => row.compact).length} prompt rata2=${Math.round(sum("total") / calls.length)} karakter, awalan sama=${Math.round((sum("same") / sum("total")) * 100)}%, harus dibaca baru rata2=${Math.round((sum("total") - sum("same")) / calls.length)} karakter`);
  process.exit(0);
})().catch((error) => { console.error(error); process.exit(1); });
