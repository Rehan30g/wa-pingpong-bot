// Polling WhatsApp (28 Nov, owner): Grad bisa membaca polling, membuat polling, merekap
// suara, dan ikut memilih. Suara polling di WA terenkripsi end-to-end dengan kunci rahasia
// milik pesan polling (messageContextInfo.messageSecret), jadi kunci itu disimpan di sini
// (data/polls.json, chmod 600) saat polling pertama kali terlihat atau dibuat Grad.
// Turunan kunci = HKDF-SHA256(secret, info = id + pembuat + pemilih + "Poll Vote"), AES-256-GCM
// dengan AAD "id\0pemilih" — sama dengan Baileys (decryptPollVote) dan whatsmeow (EncryptPollVote).
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const MAX_POLLS = 300;
const MAX_AGE_MS = 30 * 24 * 60 * 60_000;
const SAVE_DELAY_MS = 1_000;

let store = null;
let storeFile = null;
let saveTimer = null;
let socketGetter = null;

function pollsFile() {
  return path.resolve(process.env.POLLS_FILE || "./data/polls.json");
}

function load() {
  const file = pollsFile();
  if (store && storeFile === file) return store;
  store = { polls: {} };
  storeFile = file;
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf8"));
    if (raw?.polls && typeof raw.polls === "object") store.polls = raw.polls;
  } catch (error) {
    if (error.code !== "ENOENT") console.warn("[POLLING] polls.json tidak terbaca, mulai kosong:", error.message);
  }
  return store;
}

function writeNow() {
  if (!store) return;
  const file = pollsFile();
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(store), { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch (error) {
    console.warn("[POLLING] gagal disimpan:", error.message);
  }
}

function scheduleSave() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => { saveTimer = null; writeNow(); }, SAVE_DELAY_MS);
  saveTimer.unref?.();
}
process.on("exit", () => { if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; writeNow(); } });

function prune() {
  const polls = load().polls;
  const now = Date.now();
  const entries = Object.entries(polls).filter(([, poll]) => now - (poll.at || 0) <= MAX_AGE_MS)
    .sort((a, b) => (b[1].at || 0) - (a[1].at || 0)).slice(0, MAX_POLLS);
  store.polls = Object.fromEntries(entries);
}

/** Soket aktif (dipasang index.js) — dipakai untuk mengirim polling & suara. */
function setSocket(getter) {
  socketGetter = typeof getter === "function" ? getter : null;
}

// "628xx:12@s.whatsapp.net" → "628xx@s.whatsapp.net" (whatsmeow ToNonAD).
function bareJid(jid) {
  const value = String(jid || "");
  const at = value.indexOf("@");
  if (at < 0) return "";
  return `${value.slice(0, at).split(":")[0]}${value.slice(at)}`;
}

function toBuffer(value) {
  if (!value) return null;
  if (Buffer.isBuffer(value)) return value;
  if (value instanceof Uint8Array) return Buffer.from(value);
  if (typeof value === "string") return Buffer.from(value, "base64");
  if (value.type === "Buffer" && Array.isArray(value.data)) return Buffer.from(value.data);
  return null;
}

function unwrap(message) {
  let current = message || null;
  for (let i = 0; i < 4 && current; i++) {
    // pollCreationMessageV4/V5 = FutureProofMessage { message } (HP terbaru, 28 Nov: polling
    // "Vote biru" tidak pernah tercatat).
    const inner = current.ephemeralMessage?.message || current.viewOnceMessage?.message || current.viewOnceMessageV2?.message
      || current.pollCreationMessageV4?.message || current.pollCreationMessageV5?.message;
    if (!inner) break;
    current = inner;
  }
  return current;
}

/** Isi polling dari pesan WA (creation v1/v2/v3), atau null. */
function pollFromMessage(message) {
  const content = unwrap(message);
  const creation = content?.pollCreationMessage || content?.pollCreationMessageV2 || content?.pollCreationMessageV3;
  if (!creation) return null;
  const options = (creation.options || []).map((option) => String(option.optionName || "")).filter(Boolean);
  const secret = toBuffer(content.messageContextInfo?.messageSecret || message?.messageContextInfo?.messageSecret
    || message?.pollCreationMessageV4?.message?.messageContextInfo?.messageSecret || message?.pollCreationMessageV5?.message?.messageContextInfo?.messageSecret);
  const selectable = Number(creation.selectableOptionsCount) || 0;
  // HP terbaru mengirim pollCreationMessageV3 juga untuk "pilih satu atau lebih" (count 0),
  // jadi aturan pilih diambil dari selectableOptionsCount, bukan dari versinya (28 Nov).
  return { name: String(creation.name || "").slice(0, 300), options, selectable, secret };
}

/** Teks riwayat untuk polling: dibaca Grad seperti pesan biasa. */
function pollText(poll) {
  if (!poll) return "";
  const rule = poll.selectable === 1 ? "pilih satu" : poll.selectable > 1 ? `pilih maks ${poll.selectable}` : "boleh pilih lebih dari satu";
  return `[polling: "${poll.name}" · pilihan: ${poll.options.join(" | ")} · ${rule}]`;
}

function hashOption(name) {
  return crypto.createHash("sha256").update(Buffer.from(String(name))).digest();
}

function voteKey(secret, { pollId, creatorJid, voterJid }) {
  const info = Buffer.concat([Buffer.from(pollId), Buffer.from(bareJid(creatorJid)), Buffer.from(bareJid(voterJid)), Buffer.from("Poll Vote")]);
  return Buffer.from(crypto.hkdfSync("sha256", secret, Buffer.alloc(32), info, 32));
}

function voteAad(pollId, voterJid) {
  return Buffer.from(`${pollId}\u0000${bareJid(voterJid)}`);
}

function proto() {
  return require("@whiskeysockets/baileys").proto;
}

function encryptVote(secret, { pollId, creatorJid, voterJid, optionNames }) {
  const plain = proto().Message.PollVoteMessage.encode({ selectedOptions: optionNames.map(hashOption) }).finish();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", voteKey(secret, { pollId, creatorJid, voterJid }), iv);
  cipher.setAAD(voteAad(pollId, voterJid));
  const encPayload = Buffer.concat([cipher.update(plain), cipher.final(), cipher.getAuthTag()]);
  return { encPayload, encIv: iv };
}

function decryptVote(secret, { pollId, creatorJid, voterJid, encPayload, encIv }) {
  const payload = toBuffer(encPayload);
  const iv = toBuffer(encIv);
  const decipher = crypto.createDecipheriv("aes-256-gcm", voteKey(secret, { pollId, creatorJid, voterJid }), iv);
  decipher.setAAD(voteAad(pollId, voterJid));
  decipher.setAuthTag(payload.subarray(payload.length - 16));
  const plain = Buffer.concat([decipher.update(payload.subarray(0, payload.length - 16)), decipher.final()]);
  return proto().Message.PollVoteMessage.decode(plain);
}

const uniq = (values) => [...new Set(values.map(bareJid).filter(Boolean))];

/**
 * Catat polling (dari orang lain atau buatan Grad).
 * creatorJids: semua bentuk JID pembuat (PN/LID); keyCreator: JID pembuat seperti di key pesan.
 */
function register({ chatId, scope = chatId, key, message, creatorJids = [], creatorName = "", fromMe = false, at = Date.now() }) {
  const poll = pollFromMessage(message);
  if (!poll || !key?.id || !chatId) return null;
  const polls = load().polls;
  const existing = polls[key.id];
  polls[key.id] = {
    id: key.id,
    chat: chatId,
    // Kunci pencarian: DM bisa beralamat LID, sedangkan agen memakai <nomor>@s.whatsapp.net.
    scope: scope || chatId,
    name: poll.name,
    options: poll.options,
    selectable: poll.selectable,
    secret: poll.secret ? poll.secret.toString("base64") : existing?.secret || null,
    from_me: Boolean(fromMe),
    key_creator: fromMe ? null : bareJid(key.participant || key.remoteJid),
    creators: uniq([...(existing?.creators || []), ...creatorJids]),
    creator_name: creatorName || existing?.creator_name || "",
    at: existing?.at || at,
    votes: existing?.votes || {},
    my_vote: existing?.my_vote || null,
  };
  prune();
  scheduleSave();
  return polls[key.id];
}

function get(pollId) {
  return load().polls[pollId] || null;
}

function latestInChat(chatId) {
  return Object.values(load().polls).filter((poll) => (poll.scope || poll.chat) === chatId).sort((a, b) => b.at - a.at)[0] || null;
}

/**
 * Suara masuk (pollUpdateMessage). voterJids: bentuk JID pemilih (PN/LID), voterId = nomor
 * untuk kunci & nama. Mengembalikan { poll, options } bila berhasil dibuka.
 */
function recordVote({ update, voterJids = [], voterId, voterName = "", at = Date.now(), messageId = null, ownJids = [] }) {
  const pollId = update?.pollCreationMessageKey?.id;
  const poll = pollId && get(pollId);
  if (!poll?.secret || !update?.vote?.encPayload) return null;
  const secret = Buffer.from(poll.secret, "base64");
  const creators = uniq([poll.key_creator, ...(poll.creators || []), update.pollCreationMessageKey.participant, update.pollCreationMessageKey.remoteJid]);
  for (const creatorJid of creators) {
    for (const voterJid of uniq(voterJids)) {
      let vote;
      try {
        vote = decryptVote(secret, { pollId, creatorJid, voterJid, encPayload: update.vote.encPayload, encIv: update.vote.encIv });
      } catch {
        continue;
      }
      const byHash = new Map(poll.options.map((name) => [hashOption(name).toString("hex"), name]));
      const options = (vote.selectedOptions || []).map((hash) => byHash.get(toBuffer(hash).toString("hex"))).filter(Boolean);
      // Suara Grad sendiri yang dipantulkan WhatsApp (key.fromMe bisa false di grup LID):
      // jangan dihitung sebagai suara member.
      if (poll.from_me && poll.creator_form !== creatorJid.split("@")[1]) poll.creator_form = creatorJid.split("@")[1];
      const ownVote = uniq(ownJids).includes(bareJid(voterJid));
      const id = String(voterId || bareJid(voterJid));
      if (ownVote) {
        console.log(`[POLLING] suara masuk poll=${pollId} pesan=${messageId || "-"} pembuat=${creatorJid.split("@")[1]} pemilih=${bareJid(voterJid).split("@")[1]} hash=${(vote.selectedOptions || []).length} cocok=${options.length} grad=ya`);
        return { poll, options, own: true };
      }
      // Pilihan kosong = suara dicabut.
      if (options.length) poll.votes[id] = { name: voterName || poll.votes[id]?.name || "", options, at };
      else delete poll.votes[id];
      scheduleSave();
      // Diagnosis: bentuk JID yang cocok untuk membuka suara (tanpa nomor).
      console.log(`[POLLING] suara masuk poll=${pollId} pesan=${messageId || "-"} pembuat=${creatorJid.split("@")[1]} pemilih=${bareJid(voterJid).split("@")[1]} hash=${(vote.selectedOptions || []).length} cocok=${options.length} grad=${ownVote ? "ya" : "tidak"}`);
      return { poll, options };
    }
  }
  return null;
}

const optionLabel = (options) => (options.length ? options.map((name) => `"${name}"`).join(" + ") : "(kosong)");

/**
 * Teks riwayat untuk suara member, plus hasil sementara (Grad tidak perlu memanggil tool).
 * steps = urutan pilihan sejak orang itu mulai mengklik (lihat noteVoteActivity).
 */
function voteText(poll, options, { steps = null, seconds = 0 } = {}) {
  const tally = summary(poll).results.map((row) => `${row.option} ${row.votes}`).join(", ");
  const where = `di polling "${poll.name}"${poll.from_me ? " buatanmu" : ""}`;
  const final = options.length ? `berhenti di ${optionLabel(options)}` : "akhirnya mencabut pilihannya";
  let action;
  if (steps && steps.length > 1) {
    const shown = steps.length > 8 ? [...steps.slice(0, 3).map(optionLabel), "…", ...steps.slice(-4).map(optionLabel)] : steps.map(optionLabel);
    action = `gonta-ganti pilihan ${steps.length}× dalam ${Math.max(1, Math.round(seconds))} dtk ${where} (${shown.join(" → ")}), lalu ${final}`;
  } else {
    action = `${options.length ? `memilih ${optionLabel(options)}` : "mencabut pilihannya"} ${where}`;
  }
  return `[${action} · hasil sementara: ${tally}]`;
}

// Suara beruntun per orang dikumpulkan sampai orang itu berhenti mengklik selama
// POLL_VOTE_SETTLE_MS (owner 28 Nov: Grad harus tahu kalau orang memainkan vote — naik
// turun, acak — sampai tenang di satu pilihan). Satu baris riwayat per "sesi klik", tanpa model.
const activity = new Map();
let settleHandler = null;

function setSettleHandler(fn) {
  settleHandler = typeof fn === "function" ? fn : null;
}

function settleMs() {
  const value = Number(process.env.POLL_VOTE_SETTLE_MS);
  return Number.isFinite(value) && value >= 0 ? value : 20_000;
}

function noteVoteActivity({ poll, voterId, options, at = Date.now(), context = {} }) {
  const key = `${poll.id}|${voterId}`;
  const current = activity.get(key) || { poll, voterId, steps: [], firstAt: at, context };
  clearTimeout(current.timer);
  current.steps.push(options);
  current.lastAt = at;
  current.context = { ...current.context, ...context };
  current.timer = setTimeout(() => settle(key), settleMs());
  current.timer.unref?.();
  activity.set(key, current);
}

function settle(key) {
  const current = activity.get(key);
  if (!current) return null;
  activity.delete(key);
  clearTimeout(current.timer);
  const final = current.steps.at(-1) || [];
  const seconds = ((current.lastAt || current.firstAt) - current.firstAt) / 1000;
  const text = voteText(current.poll, final, { steps: current.steps, seconds });
  try {
    settleHandler?.({ poll: current.poll, voterId: current.voterId, final, steps: current.steps, text, context: current.context });
  } catch (error) {
    console.warn("[POLLING] gagal mencatat sesi suara:", error.message);
  }
  return text;
}

/** Selesaikan semua sesi klik yang masih menunggu (tes / saat bot berhenti). */
function settleAll() {
  return [...activity.keys()].map(settle);
}
process.on("exit", () => { if (activity.size) settleAll(); });

/** Rekap untuk Grad: jumlah & siapa memilih apa. */
function summary(poll, { resolveName } = {}) {
  const tally = poll.options.map((name) => ({ option: name, votes: 0, voters: [] }));
  for (const [id, vote] of Object.entries(poll.votes || {})) {
    const who = resolveName?.(id) || vote.name || id;
    for (const option of vote.options) {
      const row = tally.find((item) => item.option === option);
      if (row) { row.votes++; row.voters.push(who); }
    }
  }
  if (poll.my_vote?.length) {
    for (const option of poll.my_vote) {
      const row = tally.find((item) => item.option === option);
      if (row) { row.votes++; row.voters.push("kamu (Grad)"); }
    }
  }
  return {
    question: poll.name,
    rule: poll.selectable === 1 ? "pilih satu" : "boleh lebih dari satu",
    made_by: poll.from_me ? "kamu (Grad)" : poll.creator_name || "member",
    total_voters: Object.keys(poll.votes || {}).length + (poll.my_vote?.length ? 1 : 0),
    results: tally,
    your_vote: poll.my_vote || null,
    note: "Suara yang masuk sebelum polling tercatat Grad (mis. sebelum bot menyala) tidak terhitung.",
  };
}

function matchOptions(poll, wanted) {
  const fold = (value) => String(value || "").toLowerCase().replace(/\s+/g, " ").trim();
  const picked = [];
  for (const name of wanted) {
    const hit = poll.options.find((option) => fold(option) === fold(name))
      || poll.options.find((option) => fold(option).includes(fold(name)) && fold(name).length >= 2);
    if (!hit) return { error: `pilihan "${name}" tidak ada. Pilihan: ${poll.options.join(" | ")}` };
    if (!picked.includes(hit)) picked.push(hit);
  }
  return { picked };
}

// Polling serius (pemilihan orang, uang bersama) bukan tempat suara bot, walau diminta:
// simulasi 28 Nov, GLM tetap memilih "Aldo" di "Pemilihan ketua kelas" 2/2 kali.
const SERIOUS_POLL = /\b(ketua|wakil|pemilihan|pilih(?:an)? (?:ketua|pengurus|calon)|pengurus|bendahara|sekretaris|ketos|osis|calon|kandidat|capres|cawapres|pilkada|pemilu|presiden|gubernur|bupati|walikota|iuran|kas|denda|uang|bayar|transfer|pecat|keluarkan|kick)\b/i;

function isSeriousPoll(poll) {
  return SERIOUS_POLL.test(String(poll?.name || ""));
}

/** Kirim suara Grad. optionNames kosong = cabut suara. */
async function vote(poll, optionNames, { sock = socketGetter?.() } = {}) {
  if (!sock?.relayMessage || !sock.user?.id) return { error: "WhatsApp belum tersambung" };
  if (!poll.secret) return { error: "kunci polling ini tidak tersimpan, jadi tidak bisa ikut memilih" };
  if (isSeriousPoll(poll) && optionNames.length) return { error: "polling ini menyangkut pemilihan orang atau uang bersama; kamu tidak ikut memilih di polling seperti ini (bilang saja dengan santai bahwa itu keputusan mereka)" };
  const matched = matchOptions(poll, optionNames);
  if (matched.error) return matched;
  if (poll.selectable >= 1 && matched.picked.length > poll.selectable) return { error: `polling ini hanya boleh memilih ${poll.selectable}` };
  // Satu identitas, sejenis dengan pembuat (Baileys PR #2870, diuji sampai tampil di HP):
  // chat/grup LID → LID pembuat + LID kita; selain itu → nomor HP keduanya. Uji 28 Nov:
  // suara cadangan berkunci jenis lain tidak membantu dan bisa jadi "suara terakhir" yang gagal.
  const ownPn = bareJid(sock.user.id);
  const ownLid = bareJid(sock.user.lid);
  // Polling buatan Grad sendiri (owner 28 Nov: "aslinya bisa"): pembuat = Grad. Bentuknya
  // diambil dari suara member yang sudah terbuka (creator_form), lalu dari alamat chat;
  // grup tanpa petunjuk → LID (log 28 Nov: suara HP di polling Grad terbuka dengan pembuat=LID).
  const ownForm = poll.creator_form || (poll.chat.endsWith("@s.whatsapp.net") ? "s.whatsapp.net" : ownLid ? "lid" : "s.whatsapp.net");
  const creatorJid = poll.from_me ? (ownForm === "lid" ? ownLid : ownPn) : poll.key_creator;
  const voterJid = creatorJid?.endsWith("@lid") ? ownLid : ownPn;
  if (!voterJid) return { error: "identitas LID Grad tidak diketahui, tidak bisa ikut memilih di sini" };
  const isGroup = poll.chat.endsWith("@g.us");
  const { generateMessageIDV2 } = require("@whiskeysockets/baileys");
  const message = {
    pollUpdateMessage: {
      // Kunci dari sudut pandang Grad: polling sendiri = fromMe tanpa participant (whatsmeow BuildMessageKey).
      pollCreationMessageKey: poll.from_me
        ? { remoteJid: poll.chat, fromMe: true, id: poll.id }
        : { remoteJid: poll.chat, fromMe: false, id: poll.id, ...(isGroup ? { participant: creatorJid } : {}) },
      vote: encryptVote(Buffer.from(poll.secret, "base64"), { pollId: poll.id, creatorJid, voterJid, optionNames: matched.picked }),
      // Suara dari HP membawa metadata kosong.
      metadata: {},
      senderTimestampMs: Date.now(),
    },
  };
  const messageId = generateMessageIDV2(sock.user.id);
  const sentIds = [`${messageId}:${voterJid.split("@")[1]}`];
  // Tipe stanza "poll" + <meta polltype="vote" content_type="add_on"/>: tanpa meta, server
  // menerima suara tapi tidak pernah meneruskannya (PR #2870).
  await sock.relayMessage(poll.chat, message, {
    messageId,
    additionalAttributes: { type: "poll" },
    additionalNodes: [{ tag: "meta", attrs: { polltype: "vote", content_type: "add_on" } }],
  });
  console.log(`[POLLING] suara terkirim poll=${poll.id} pilihan=${matched.picked.length} pesan=${sentIds.join(",")} pembuat=${String(creatorJid || "").split("@")[1] || "-"}`);
  poll.my_vote = matched.picked.length ? matched.picked : null;
  scheduleSave();
  return { ok: true, voted: matched.picked };
}

/** Kirim polling baru ke chat; dicatat supaya suaranya bisa direkap. */
async function create(chatId, { question, options, multiple = false }, { sock = socketGetter?.() } = {}) {
  if (!sock?.sendMessage) return { error: "WhatsApp belum tersambung" };
  const values = [...new Set(options.map((value) => String(value).trim()).filter(Boolean))];
  if (values.length < 2) return { error: "polling butuh minimal 2 pilihan berbeda" };
  const sent = await sock.sendMessage(chatId, { poll: { name: String(question).trim(), values, selectableCount: multiple ? 0 : 1 } });
  const poll = sent?.key ? register({ chatId: sent.key.remoteJid || chatId, scope: chatId, key: sent.key, message: sent.message, creatorJids: [sock.user?.id, sock.user?.lid], fromMe: true }) : null;
  return { ok: true, sent, poll };
}

function reset() {
  for (const item of activity.values()) clearTimeout(item.timer);
  activity.clear();
  store = { polls: {} };
  storeFile = pollsFile();
  if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
}

module.exports = { voteText, noteVoteActivity, setSettleHandler, settleAll, bareJid, isSeriousPoll, create, decryptVote, encryptVote, get, hashOption, latestInChat, load, matchOptions, pollFromMessage, pollText, recordVote, register, reset, setSocket, summary, vote, writeNow };
