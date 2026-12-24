require("dotenv").config({ quiet: true });
// Pengaturan runtime dari dashboard owner menimpa nilai .env (bukan secret).
require("./ai/runtime-settings").applySavedSettings();

const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
} = require("@whiskeysockets/baileys");
const { Boom } = require("@hapi/boom");
const qrcode = require("qrcode-terminal");
const { downloadContentFromMessage, getContentType } = require("@whiskeysockets/baileys");

// Stiker beraudio WA baru dibungkus field protobuf yang tidak dikenal Baileys; lihat ai/wa-compat.js.
require("./ai/wa-compat").installMessageDecodeCompat(require("@whiskeysockets/baileys").proto);

const polls = require("./ai/polls");
const messageEdits = require("./ai/message-edits");
const typing = require("./ai/typing");
const buttons = require("./ai/buttons");
const memberTag = require("./ai/member-tag");
const tagStatus = require("./ai/tag-status");
const commands = require("fs")
  .readdirSync("./commands")
  .filter((f) => f.endsWith(".js"))
  .map((f) => require(`./commands/${f}`));
const pino = require("pino");
const readline = require("readline");
const childProcess = require("child_process");
const fs = require("fs");
const groupAgent = require("./ai/group-agent");
const directAgent = require("./ai/direct-agent");
const memoryStore = require("./ai/memory-store");
const identity = require("./ai/agent/identity");
const scheduler = require("./ai/scheduler");
const { extractVideoFrame } = require("./ai/media/video-frame");
const { initGlobalLifecycle, getGlobalLifecycle } = require("./ai/runtime/lifecycle");
const { getStickerCollector, stickerSha } = require("./ai/stickers/collector");
const { getStickerLibrary } = require("./ai/stickers/library");
const { handleStickerCommand } = require("./ai/stickers/commands");
const { denyCommand } = require("./ai/command-deny");
const stickerCurator = require("./ai/stickers/curator");
const ownerBridge = require("./ai/owner-bridge");
const moderation = require("./ai/moderation");
const { processVoiceNote } = require("./ai/audio/voice-notes");
const agentUsage = require("./ai/agent/usage");
const featureSettings = require("./ai/features");
const proactiveState = require("./ai/agent/proactive");
const { handleFeatureCommand } = require("./ai/features-commands");
const { formatDuration } = require("./ai/audio/ears");
const motion = require("./ai/media/motion");

const DATA_FILE = process.env.BOT_DATA_FILE || "./data.json";
let data = { owner: null, allowedGroups: [], vetoAccess: {} };
if (fs.existsSync(DATA_FILE)) {
  try { data = JSON.parse(fs.readFileSync(DATA_FILE, "utf8")); } catch {}
}
function normalizeDataShape(value = {}) {
  return {
    ...value,
    owner: value.owner || null,
    allowedGroups: Array.isArray(value.allowedGroups) ? value.allowedGroups : [],
    vetoAccess: value.vetoAccess && typeof value.vetoAccess === "object" && !Array.isArray(value.vetoAccess)
      ? value.vetoAccess
      : {},
  };
}
data = normalizeDataShape(data);
const saveData = () => fs.writeFileSync(DATA_FILE, JSON.stringify(data, null, 2));

// ---- state game per grup ----
const games = new Map(); // groupId -> { ball, rally, scores: {jid: {name, score}} }

// ---- verifikasi: kode menunggu input di terminal ----
let pendingVerify = null; // { code, userJid (nomor), sendJid (jid utk kirim), userName, expires }

// ---- reboot: respawn proses (untuk memuat kode yang diubah) ----
function realReboot() {
  console.log("[*] Restarting bot...");
  const respawn = childProcess.spawn(process.execPath, process.argv.slice(1), {
    detached: true,
    stdio: ["ignore", "inherit", "inherit"],
    env: process.env,
  });
  respawn.unref();
  process.exit(0);
}
let rebootFn = realReboot;
let rebootDelay = 1500;

function handleCodeInput(val) {
  val = (val || "").trim();
  if (!pendingVerify) {
    return "[!] Tidak ada permintaan verifikasi. Ketik /verify di WhatsApp dulu.";
  }
  if (Date.now() > pendingVerify.expires) {
    pendingVerify = null;
    return "[!] Kode sudah kedaluwarsa. Minta user kirim /verify lagi.";
  }
  if (val === pendingVerify.code) {
    data.owner = pendingVerify.userJid;
    saveData();
    const msg = `[+] Berhasil! ${pendingVerify.userName} sekarang adalah OWNER.`;
    if (sock) {
      sock.sendMessage(pendingVerify.sendJid, { text: "✅ Verifikasi berhasil! Kamu sekarang OWNER. Kirim /allow di grup untuk mengaktifkan bot." })
        .catch((e) => console.error("[!] Gagal kirim pesan konfirmasi:", e.message));
    }
    pendingVerify = null;
    return msg;
  }
  return "[x] Kode salah! Coba lagi.";
}

let rl = null;
function initReadline() {
  rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const askCode = () => {
    rl.question(">> Masukkan kode verifikasi: ", (input) => {
      console.log(handleCodeInput(input));
      askCode();
    });
  };
  askCode();
}

let sock = null;
let connectionOpen = false;
const startedAt = Date.now();
let presenceKeepAlive = null;
const groupMetadataCache = new Map();
const GROUP_METADATA_TTL_MS = 60_000;

// Jaga status bot tetap "online": presence available dikirim ulang berkala.
function startPresenceKeepAlive() {
  clearInterval(presenceKeepAlive);
  presenceKeepAlive = setInterval(async () => {
    try {
      await sock?.sendPresenceUpdate("available");
    } catch (error) {
      console.warn("[i] Gagal kirim presence available:", error.message);
    }
  }, 4 * 60_000);
}

function stopPresenceKeepAlive() {
  clearInterval(presenceKeepAlive);
  presenceKeepAlive = null;
}

async function initRuntime(options = {}) {
  return initGlobalLifecycle({ sock, ...options });
}

async function shutdownRuntime() {
  const lifecycle = getGlobalLifecycle();
  if (lifecycle) {
    await lifecycle.shutdown();
  }
}

// ---------- Kirim ulang untuk penerima yang gagal dekripsi (27 Sep) ----------
// Tanpa getMessage, permintaan kirim ulang dari HP penerima tidak bisa dilayani dan
// pesan bot tertahan "Menunggu pesan ini" (terlihat di DM teman owner).
const SENT_STORE_MAX = 2_000;
const SENT_STORE_TTL_MS = 24 * 3_600_000;
const sentMessages = new Map(); // id → { message, at }

function rememberSentMessage(sent) {
  const id = sent?.key?.id;
  if (!id || !sent.message) return;
  sentMessages.set(id, { message: sent.message, at: Date.now() });
  while (sentMessages.size > SENT_STORE_MAX) sentMessages.delete(sentMessages.keys().next().value);
}

async function getStoredMessage(key) {
  const item = key?.id ? sentMessages.get(key.id) : null;
  if (!item || Date.now() - item.at > SENT_STORE_TTL_MS) return undefined;
  return item.message;
}

// ---------- Alamat DM: LID vs nomor HP (27 Sep) ----------
// WhatsApp memindahkan chat ke LID. Kalau orang chat lewat LID tapi bot membalas ke
// nomor@s.whatsapp.net, dua sesi enkripsi bentrok: log "Closing session" tiap balasan,
// "Bad MAC", dan di HP penerima "Menunggu pesan ini" (kasus DM teman owner).
function rememberDmRoute(phone, chatJid) {
  const key = memoryStore.normalizePhone(phone);
  const route = String(chatJid || "");
  if (!/^\d{8,15}$/.test(key) || !/@(lid|s\.whatsapp\.net)$/.test(route)) return;
  if (memoryStore.getDmMemory(key).chat_jid !== route) memoryStore.setDmMemory(key, { chat_jid: route });
}

function routeDmJid(jid) {
  const value = String(jid || "");
  const match = value.match(/^(\d{8,15})@s\.whatsapp\.net$/);
  if (!match) return jid;
  const person = memoryStore.getPerson(match[1]);
  return person?.dm?.chat_jid || jid;
}

// CacheStore sederhana (get/set/del/flushAll) untuk penghitung retry Baileys.
function simpleCacheStore(max = 5_000) {
  const map = new Map();
  return {
    get: (key) => map.get(key),
    set: (key, value) => {
      map.set(key, value);
      while (map.size > max) map.delete(map.keys().next().value);
    },
    del: (key) => map.delete(key),
    flushAll: () => map.clear(),
  };
}
const msgRetryCounterCache = simpleCacheStore();

async function startBot() {
  await initRuntime({ sock });
  const { state, saveCreds } = await useMultiFileAuthState("./auth");
  // Proxy khusus WhatsApp (WA_PROXY_URL, mis. socks5h://127.0.0.1:40000 lewat WARP): dipakai bila
  // IP VPS ditolak WA (code=405 berulang). Kosong = langsung. Hanya soket & unduhan media WA.
  let waAgent;
  if (process.env.WA_PROXY_URL) {
    const { SocksProxyAgent } = require("socks-proxy-agent");
    waAgent = new SocksProxyAgent(process.env.WA_PROXY_URL);
    console.log("[WA] Memakai proxy WhatsApp");
  }
  // Versi klien WA: revisi WhatsApp Web terbaru bila Baileys tertinggal (kalau tidak, server menolak
  // dengan code=405); WA_VERSION="2.3000.NNN" mengunci manual. Lihat ai/wa-version.js.
  const version = await require("./ai/wa-version").resolveWaVersion({
    baileysVersion: async () => (await fetchLatestBaileysVersion()).version,
  });

  sock = makeWASocket({
    version,
    ...(waAgent ? { agent: waAgent, fetchAgent: waAgent } : {}),
    auth: state,
    printQRInTerminal: false,
    logger: pino({ level: "silent" }),
    browser: ["PingPong Bot", "Chrome", "1.0.0"],
    // Bot terlihat online supaya receipt "delivered" aktif:
    // pesan pengguna mendapat centang abu-abu begitu diterima bot.
    markOnlineOnConnect: true,
    getMessage: getStoredMessage,
    msgRetryCounterCache,
    cachedGroupMetadata: async (jid) => groupMetadataCache.get(jid)?.value,
  });
  // Simpan setiap pesan keluar supaya bisa dikirim ulang bila penerima gagal dekripsi.
  const rawSendMessage = sock.sendMessage.bind(sock);
  sock.sendMessage = async (jid, ...rest) => {
    const sent = await rawSendMessage(routeDmJid(jid), ...rest);
    rememberSentMessage(sent);
    return sent;
  };

  sock.ev.on("creds.update", saveCreds);
  sock.ev.on("groups.update", (updates) => {
    for (const update of updates || []) groupMetadataCache.delete(update.id);
  });
  sock.ev.on("group-participants.update", ({ id }) => groupMetadataCache.delete(id));
  // Status mengetik orang lain: Grad menunggu pengirim yang pesannya sedang ditampung (ai/typing.js).
  sock.ev.on("presence.update", (update) => typing.notePresence(update));
  typing.setSubscriber((chatJid) => sock?.presenceSubscribe?.(chatJid));

  sock.ev.on("connection.update", async (update) => {
    const { connection, lastDisconnect, qr } = update;
    if (qr) {
      console.log("\n[*] Scan QR ini dengan WhatsApp (Perangkat Tertaut):\n");
      qrcode.generate(qr, { small: true });
    }
    if (connection === "open") {
      connectionOpen = true;
      console.log("[+] Bot terhubung!");
      ownerBridge.startOwnerBridge(() => (connectionOpen ? { sock, owner: data.owner } : null));
      tagStatus.restoreAfterRestart(); // tag yang tertinggal di status tugas/diam → tag dasar
      console.log("[i] Kirim /verify dari WhatsApp untuk menjadi owner.");
      startPresenceKeepAlive();
      require("./ai/providers/provider-probe").start([process.env.CHAT_MODEL, process.env.SUBAGENT_MODEL]);
      groupAgent.resumeSubagents(sock); // tugas subagent yang terputus restart dilanjutkan
      stickerCurator.startCurationScheduler();
      const lifecycle = getGlobalLifecycle();
      if (lifecycle) {
        await lifecycle.onTransportReady({ sock });
      } else {
        scheduler.start({ sock });
      }
    }
    if (connection === "close") {
      connectionOpen = false;
      stopPresenceKeepAlive();
      stickerCurator.stopCurationScheduler();
      const lifecycle = getGlobalLifecycle();
      if (lifecycle) {
        await lifecycle.onTransportClosed();
      } else {
        scheduler.stop();
      }
      const code = new Boom(lastDisconnect?.error)?.output?.statusCode;
      console.log(`[!] Koneksi terputus (code=${code}, reason=${DisconnectReason[code] ?? lastDisconnect?.error?.message})`);
      if (code === DisconnectReason.loggedOut) {
        console.log("[!] Ter-logout. Hapus folder auth dan scan ulang.");
        await shutdownRuntime();
        process.exit(0);
      }
      console.log("[!] Koneksi terputus, menyambung ulang...");
      startBot();
    }
  });

  sock.ev.on("messages.upsert", async ({ messages, type }) => {
    if (type !== "notify") return;
    // Dimulai berurutan tapi tidak saling menunggu: dulu pesan ke-2 dalam satu batch baru dilihat setelah
    // pesan ke-1 selesai diproses Grad (bisa puluhan detik bila itu tugas panjang), termasuk command.
    await Promise.all(messages.filter((m) => m.message && !m.key.fromMe).map(async (m) => {
      try {
        await dispatchInboundMessage(m, { sock });
      } catch (e) {
        console.error("[E]", e);
      }
    }));
  });
}

// Buka pembungkus viewOnceMessage/viewOnceMessageV2 (foto/video "sekali lihat").
function unwrapMediaWrappers(message) {
  let current = message;
  while (current) {
    // Dokumen dengan caption dibungkus documentWithCaptionMessage,
    // stiker animasi Lottie dibungkus lottieStickerMessage.
    const wrapper = current.viewOnceMessage || current.viewOnceMessageV2 || current.documentWithCaptionMessage || current.lottieStickerMessage;
    if (!wrapper?.message || wrapper.message === current) break;
    current = wrapper.message;
  }
  return current || message;
}

function getText(m) {
  const content = unwrapMediaWrappers(m.message) || {};
  return (
    content.conversation ||
    content.extendedTextMessage?.text ||
    content.imageMessage?.caption ||
    content.videoMessage?.caption ||
    content.documentMessage?.caption ||
    polls.pollText(polls.pollFromMessage(m.message)) ||
    buttons.responseText(m.message) ||
    buttons.interactiveText(m.message) ||
    ""
  ).trim();
}

function isPhoneJid(value) {
  return /@(s\.whatsapp\.net|c\.us)$/i.test(String(value || ""));
}

function normalizeJid(jid = "") {
  return String(jid).split(":")[0].split("@")[0];
}

function normalizePhoneNumber(value = "") {
  const digits = normalizeJid(value).replace(/\D/g, "");
  if (digits.startsWith("0")) return `62${digits.slice(1)}`;
  return digits;
}

function identitiesMatch(left, right) {
  const a = normalizeJid(left);
  const b = normalizeJid(right);
  if (!a || !b) return false;
  return a === b || normalizePhoneNumber(a) === normalizePhoneNumber(b);
}

function messageSenderIdentities(m, isGroup, chatJid) {
  const candidates = isGroup
    ? [
      m.key?.participantPn,
      m.key?.senderPn,
      m.key?.participantAlt,
      m.key?.senderAlt,
      m.key?.participant,
    ]
    : [m.key?.senderPn, m.key?.senderAlt, m.key?.remoteJidAlt, chatJid];
  return [...new Set(candidates.map(normalizeJid).filter(Boolean))];
}

function getSenderNumber(m, isGroup, chatJid) {
  const candidates = isGroup
    ? [m.key?.participantPn, m.key?.senderPn, m.key?.participantAlt, m.key?.senderAlt, m.key?.participant, chatJid]
    : [m.key?.senderPn, m.key?.senderAlt, m.key?.remoteJidAlt, chatJid];
  const phoneJid = candidates.find((value) => /@(s\.whatsapp\.net|c\.us)$/i.test(String(value || "")));
  return normalizeJid(phoneJid || candidates.find(Boolean) || "");
}

function phoneIdentity(number) {
  const digits = String(number || "").replace(/\D/g, "");
  if (digits.startsWith("62")) return `+${digits} (0${digits.slice(2)})`;
  return digits ? `+${digits}` : "nomor-tidak-diketahui";
}

async function sendTextChunks(jid, text, maxLength = 3_500) {
  const value = String(text || "");
  for (let offset = 0; offset < value.length; offset += maxLength) {
    await sock.sendMessage(jid, { text: value.slice(offset, offset + maxLength) });
  }
}

function getContextInfo(m) {
  return (
    m.message?.extendedTextMessage?.contextInfo ||
    m.message?.imageMessage?.contextInfo ||
    m.message?.videoMessage?.contextInfo ||
    m.message?.audioMessage?.contextInfo ||
    m.message?.documentMessage?.contextInfo ||
    m.message?.documentWithCaptionMessage?.message?.documentMessage?.contextInfo ||
    m.message?.stickerMessage?.contextInfo ||
    buttons.responseContext(m.message) ||
    {}
  );
}

function getQuotedText(m) {
  const quoted = unwrapMediaWrappers(getContextInfo(m).quotedMessage);
  if (!quoted) return "";
  return (
    quoted.conversation ||
    quoted.extendedTextMessage?.text ||
    quoted.imageMessage?.caption ||
    quoted.videoMessage?.caption ||
    quoted.documentMessage?.caption ||
    (quoted.documentMessage ? documentLabel(documentMeta(quoted.documentMessage)) : "") ||
    polls.pollText(polls.pollFromMessage(quoted)) ||
    buttons.interactiveText(quoted) ||
    ""
  ).trim();
}

// Dokumen (PDF/Word/PPT/Excel/teks) — bukan dokumen yang sebenarnya gambar/video/audio.
function documentMeta(doc) {
  if (!doc || /^(video|audio|image)\//.test(doc.mimetype || "")) return null;
  return {
    name: String(doc.fileName || doc.title || "dokumen").slice(0, 120),
    mime: doc.mimetype || null,
    size: mediaFileLength(doc),
    pages: Number(doc.pageCount) || null,
  };
}

function documentLabel(meta) {
  if (!meta) return "";
  const size = meta.size ? ` · ${meta.size >= 1_048_576 ? `${(meta.size / 1_048_576).toFixed(1)} MB` : `${Math.max(1, Math.round(meta.size / 1024))} KB`}` : "";
  return `[dokumen: ${meta.name}${meta.pages ? ` · ${meta.pages} hlm` : ""}${size}]`;
}

// Dokumen di pesan ini atau di pesan yang di-reply (untuk read_document).
function messageDocument(m) {
  const direct = documentMeta(unwrapMediaWrappers(m?.message)?.documentMessage);
  if (direct) return { ...direct, quoted: false };
  const quoted = documentMeta(unwrapMediaWrappers(getContextInfo(m || {})?.quotedMessage)?.documentMessage);
  return quoted ? { ...quoted, quoted: true } : null;
}

async function getRawDocument(m, { maxBytes = Math.max(1, Number(process.env.DOC_MAX_MB || 20)) * 1_048_576 } = {}) {
  const direct = unwrapMediaWrappers(m?.message)?.documentMessage;
  const quoted = unwrapMediaWrappers(getContextInfo(m || {})?.quotedMessage)?.documentMessage;
  const doc = documentMeta(direct) ? direct : documentMeta(quoted) ? quoted : null;
  if (!doc || !(doc.url || doc.directPath)) return null;
  const declared = mediaFileLength(doc);
  if (declared != null && declared > maxBytes) throw new Error("dokumen terlalu besar");
  const buffer = await downloadMedia({ message: { documentMessage: doc } }, { maxBytes });
  return buffer?.length ? { buffer, fileName: doc.fileName || "dokumen", mime: doc.mimetype || null } : null;
}

// WhatsApp menulis tag di teks sebagai nomor (mis. "@628xxx" atau "@<lid>").
// Ubah menjadi nama dengan "@" agar AI mengenali tag bot sebagai nama bot.
// Nomor di teks bisa berupa PN sedangkan mentionedJid berupa LID, jadi semua
// alias peserta dicoba.
function mentionTokens(jid, metadata) {
  const normalized = normalizeJid(jid);
  if (!normalized) return null;
  if (botIdentities().includes(normalized)) {
    return { aliases: botIdentities(), display: groupAgent.config().botName };
  }
  const participant = metadata ? participantForIdentity(metadata, jid) : null;
  const aliases = participant ? participantIdentities(participant) : [normalized];
  // Metadata grup WA jarang membawa nama peserta; tanpa ini tag ke LID member tetap
  // "@7710…" mentah di riwayat dan Grad tidak tahu siapa yang di-tag (kasus 21 Des).
  const known = participant ? memoryStore.getPerson(canonicalParticipantIdentity(participant, jid))?.name : null;
  const display = participant?.name || participant?.notify || known || aliases[0] || normalized;
  return { aliases: [...new Set([normalized, ...aliases].filter(Boolean))], display };
}

function decorateMentions(text, contextInfo, metadata) {
  let value = String(text || "");
  for (const jid of contextInfo?.mentionedJid || []) {
    const tokens = mentionTokens(jid, metadata);
    if (!tokens?.display) continue;
    for (const alias of tokens.aliases) {
      const escaped = String(alias).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      value = value.replace(new RegExp(`@${escaped}(?::\\d+)?(?![\\d])`, "g"), `@${tokens.display}`);
    }
  }
  return value;
}

function botIdentities() {
  return [...new Set([normalizeJid(sock?.user?.id), normalizeJid(sock?.user?.lid)].filter(Boolean))];
}

function isReplyToBot(contextInfo) {
  if (!contextInfo?.quotedMessage) return false;
  const quotedParticipant = normalizeJid(contextInfo.participant);
  return Boolean(quotedParticipant && botIdentities().includes(quotedParticipant));
}

// ---- helper download media (untuk stiker dll) ----
function mediaFileLength(message) {
  const value = message?.fileLength;
  if (value == null) return null;
  try {
    const bytes = typeof value?.toNumber === "function" ? value.toNumber() : Number(value);
    return Number.isFinite(bytes) && bytes >= 0 ? bytes : null;
  } catch {
    return null;
  }
}

function participantIdentities(participant = {}) {
  return [...new Set([
    participant.id,
    participant.lid,
    participant.jid,
    participant.phoneNumber,
    participant.pn,
  ].map(normalizeJid).filter(Boolean))];
}

async function getGroupMetadataSafe(groupId, customSock = null) {
  const cached = groupMetadataCache.get(groupId);
  if (cached && Date.now() - cached.at < GROUP_METADATA_TTL_MS) return cached.value;
  const active = customSock || sock;
  if (!active || typeof active.groupMetadata !== "function") return null;
  try {
    const value = await active.groupMetadata(groupId);
    groupMetadataCache.set(groupId, { at: Date.now(), value });
    return value;
  } catch (error) {
    console.warn("[i] Gagal membaca admin grup:", error.message);
    return null;
  }
}

function participantForIdentity(metadata, identity) {
  const normalized = normalizeJid(identity);
  return metadata?.participants?.find((participant) => participantIdentities(participant).includes(normalized));
}

function participantForIdentities(metadata, identities) {
  return metadata?.participants?.find((participant) => {
    const aliases = participantIdentities(participant);
    return identities.some((identity) => aliases.some((alias) => identitiesMatch(alias, identity)));
  });
}

function canonicalParticipantIdentity(participant, fallback = "") {
  if (!participant) return normalizeJid(fallback);
  const phone = [participant.jid, participant.phoneNumber, participant.pn, participant.id]
    .find((value) => /@(s\.whatsapp\.net|c\.us)$/i.test(String(value || "")) || /^\+?\d{8,15}$/.test(String(value || "")));
  return normalizeJid(phone || fallback || participant.id || participant.lid);
}

function isAdminParticipant(metadata, senderId) {
  const participant = participantForIdentity(metadata, senderId);
  return participant?.admin === "admin" || participant?.admin === "superadmin";
}

// Moderasi: owner & admin grup dilindungi; metadata tidak terbaca = anggap dilindungi.
moderation.configure({
  getSock: () => sock,
  async isProtected(groupId, identities) {
    const ids = identities.filter(Boolean);
    if (data.owner && ids.some((id) => identitiesMatch(id, data.owner))) return true;
    const metadata = await getGroupMetadataSafe(groupId);
    if (!metadata) return true;
    const participant = participantForIdentities(metadata, ids);
    return participant?.admin === "admin" || participant?.admin === "superadmin";
  },
  async botIsAdmin(groupId) {
    const participant = participantForIdentities(await getGroupMetadataSafe(groupId), botIdentities());
    return participant?.admin === "admin" || participant?.admin === "superadmin";
  },
});

function groupVetoUsers(groupId) {
  const users = data.vetoAccess?.[groupId];
  return Array.isArray(users) ? users : [];
}

function resolveVetoTarget(m, commandText, metadata) {
  const context = getContextInfo(m);
  const argument = commandText.split(/\s+/).slice(1).join("").replace(/^@/, "");
  const numericArgument = /^\+?\d{8,15}$/.test(argument) ? argument : "";
  const candidates = [
    context.participantPn,
    context.senderPn,
    context.participant,
    ...(context.mentionedJid || []),
    numericArgument,
  ].filter(Boolean);
  for (const candidate of candidates) {
    const participant = participantForIdentity(metadata, candidate);
    const resolved = canonicalParticipantIdentity(participant, candidate);
    if (resolved) return resolved;
  }
  return "";
}

async function collectMediaStream(stream, { maxBytes = Infinity } = {}) {
  const chunks = [];
  let total = 0;
  for await (const chunk of stream) {
    const buffer = Buffer.from(chunk);
    total += buffer.length;
    if (total > maxBytes) {
      const error = new Error(`Media melebihi batas ${(maxBytes / 1_048_576).toFixed(1)}MB`);
      error.code = "AI_MEDIA_TOO_LARGE";
      throw error;
    }
    chunks.push(buffer);
  }
  return Buffer.concat(chunks, total);
}

async function downloadMedia(m, { maxBytes = Infinity } = {}) {
  const msg = unwrapMediaWrappers(m.message) || {};
  const type = getContentType(msg);
  if (!msg[type] || !(msg[type].url || msg[type].directPath)) return null;
  const stream = await downloadContentFromMessage(msg[type], type.replace("Message", "").replace("DocumentWithCaption", "document"));
  return collectMediaStream(stream, { maxBytes });
}

// Unduh media langsung atau kutipan; video dikonversi menjadi satu frame gambar.
function maxMediaBytes() {
  return Math.max(1, Number(process.env.AI_MAX_MEDIA_MB || 20)) * 1_048_576;
}

function classifyAiMedia({ type, kind, format, msg } = {}) {
  const isGif = type === "video" && Boolean(msg?.gifPlayback);
  return {
    kind: kind || (isGif ? "sticker" : "attachment"),
    format: format || (isGif ? "gif" : type),
  };
}

// Media asli (bukan frame) dari pesan atau pesan yang di-reply, untuk media_edit.
async function getRawMedia(m, { maxBytes = 64 * 1_048_576 } = {}) {
  const direct = unwrapMediaWrappers(m?.message) || {};
  const quoted = unwrapMediaWrappers(getContextInfo(m || {})?.quotedMessage) || {};
  const pick = (content) => {
    if (content.videoMessage) return { type: "videoMessage", msg: content.videoMessage, kind: content.videoMessage.gifPlayback ? "gif" : "video", ext: "mp4" };
    if (content.stickerMessage) return { type: "stickerMessage", msg: content.stickerMessage, kind: "sticker", ext: "webp" };
    if (content.imageMessage) return { type: "imageMessage", msg: content.imageMessage, kind: "image", ext: "jpg" };
    if (content.audioMessage) return { type: "audioMessage", msg: content.audioMessage, kind: "audio", ext: "ogg" };
    const doc = content.documentMessage;
    if (doc && /^(video|audio|image)\//.test(doc.mimetype || "")) return { type: "documentMessage", msg: doc, kind: doc.mimetype.split("/")[0], ext: (doc.fileName || "").split(".").pop() || "bin" };
    return null;
  };
  const media = pick(direct) || pick(quoted);
  if (!media || !(media.msg.url || media.msg.directPath)) return null;
  const declared = mediaFileLength(media.msg);
  if (declared != null && declared > maxBytes) throw new Error("media lebih dari 64 MB");
  const buffer = await downloadMedia({ message: { [media.type]: media.msg } }, { maxBytes });
  return buffer?.length ? { buffer, kind: media.kind, ext: media.ext.replace(/[^a-z0-9]/gi, "").slice(0, 5) || "bin" } : null;
}

async function getAiMedia(m) {
  try {
    const direct = unwrapMediaWrappers(m.message) || {};
    const quoted = unwrapMediaWrappers(getContextInfo(m)?.quotedMessage) || {};
    const candidates = [
      direct.imageMessage && { type: "image", msg: direct.imageMessage, source: m },
      direct.videoMessage && { type: "video", msg: direct.videoMessage, source: m },
      direct.stickerMessage && { type: "image", kind: "sticker", format: "webp", msg: direct.stickerMessage, source: m },
      quoted?.imageMessage && { type: "image", msg: quoted.imageMessage, source: { message: { imageMessage: quoted.imageMessage } } },
      quoted?.videoMessage && { type: "video", msg: quoted.videoMessage, source: { message: { videoMessage: quoted.videoMessage } } },
      quoted?.stickerMessage && { type: "image", kind: "sticker", format: "webp", msg: quoted.stickerMessage, source: { message: { stickerMessage: quoted.stickerMessage } } },
    ].filter(Boolean);
    // WhatsApp modern kadang hanya mengirim directPath tanpa url; keduanya bisa diunduh.
    const media = candidates.find((candidate) => candidate.msg?.url || candidate.msg?.directPath);
    if (!media) return null;
    // Stiker Lottie berupa arsip .was, bukan gambar: model hanya bisa melihat
    // thumbnail bawaannya (kalau ada). Arsipnya sendiri jangan dikirim ke model.
    if (media.msg.mimetype === "application/was") {
      const thumbnail = media.msg.pngThumbnail;
      return thumbnail?.length ? { type: "image", kind: "sticker", format: "png", dataUrl: `data:image/png;base64,${Buffer.from(thumbnail).toString("base64")}` } : null;
    }
    const limit = maxMediaBytes();
    const declaredLength = mediaFileLength(media.msg);
    if (declaredLength != null && declaredLength > limit) {
      console.warn(`[AI] Media ${(declaredLength / 1_048_576).toFixed(1)}MB melebihi batas, tidak diunduh`);
      return null;
    }
    const buffer = await downloadMedia(media.source, { maxBytes: limit });
    if (!buffer?.length) return null;
    const { kind, format } = classifyAiMedia(media);
    if (media.type === "video") {
      const frame = await extractVideoFrame(buffer);
      const result = {
        type: "video", kind, format,
        durationSeconds: Number(media.msg.seconds) || null,
        frameDataUrl: frame ? `data:image/jpeg;base64,${frame.toString("base64")}` : null,
      };
      // GIF ditonton "mata gerak" setelah lolos gerbang izin (addMediaMotion), lalu buffernya dibuang.
      if (format === "gif" && buffer.length <= motion.motionConfig().maxInputBytes) {
        Object.defineProperty(result, "motionSource", { value: { buffer, key: stickerSha(media.msg.fileSha256) }, enumerable: false, configurable: true, writable: true });
      }
      return result;
    }
    const mime = media.type === "video"
      ? (String(media.msg.mimetype || "").startsWith("video/") ? media.msg.mimetype : "video/mp4")
      : (media.msg.mimetype || (kind === "sticker" ? "image/webp" : "image/jpeg"));
    return { type: media.type, kind, format, dataUrl: `data:${mime};base64,${buffer.toString("base64")}` };
  } catch (error) {
    console.warn("[AI] Gagal mengunduh media:", error.message);
    return null;
  }
}

/**
 * "Mata gerak": stiker animasi/GIF ditonton Gemini sebagai video diperlambat,
 * hasilnya (media.motion) menjadi teks riwayat untuk Jev & GLM. Panggil hanya
 * untuk grup diizinkan / DM whitelist dengan fitur media aktif (ada biaya API).
 */
async function addMediaMotion(media, m) {
  if (!media) return media;
  const source = media.motionSource;
  delete media.motionSource;
  try {
    if (media.kind === "sticker" && media.format !== "png" && typeof media.dataUrl === "string") {
      const direct = unwrapMediaWrappers(m?.message)?.stickerMessage;
      const quoted = unwrapMediaWrappers(getContextInfo(m || {})?.quotedMessage)?.stickerMessage;
      const buffer = Buffer.from(media.dataUrl.split(",")[1] || "", "base64");
      const result = await motion.motionFor({ key: stickerSha((direct || quoted)?.fileSha256), buffer, kind: "sticker", store: getStickerCollector() });
      if (result) media.motion = result;
    } else if (source) {
      const result = await motion.motionFor({ key: source.key, buffer: source.buffer, kind: "gif" });
      if (result) media.motion = result;
    }
  } catch (error) {
    console.warn("[MOTION] Dilewati:", error.message);
  }
  return media;
}

function dropMotionSource(media) {
  if (media) delete media.motionSource;
  return media;
}

// get_chat_media mengunduh ulang media pesan lama yang sudah dibuang dari riwayat.
groupAgent.setMediaLoader(async (ref) => addMediaMotion(await getAiMedia(ref), ref));
groupAgent.setRawMediaLoader(getRawMedia);
groupAgent.setDocumentLoader(getRawDocument);
// save_sticker mengunduh stiker yang di-reply bila belum pernah terkumpul.
// Membuang stiker lewat chat memengaruhi koleksi lintas grup: hanya owner,
// admin WA grup itu, atau pemegang veto grup itu. Di DM hanya owner.
groupAgent.setStickerManagerCheck(async ({ chatId, senderId, isDm }) => {
  if (data.owner && identitiesMatch(senderId, data.owner)) return true;
  if (isDm || !senderId || !data.allowedGroups.includes(chatId)) return false;
  if (groupVetoUsers(chatId).some((allowed) => identitiesMatch(allowed, senderId))) return true;
  const metadata = await getGroupMetadataSafe(chatId);
  return Boolean(metadata && isAdminParticipant(metadata, senderId));
});
// DM ⇄ grup: daftar grup aktif beserta namanya (untuk konteks DM & titip pesan).
groupAgent.setGroupDirectory(async () => Promise.all(data.allowedGroups.map(async (id) => ({
  id,
  subject: (await getGroupMetadataSafe(id))?.subject || id,
}))));
// Tag orang: nomor → JID anggota di grup itu (grup LID memakai id LID).
require("./ai/agent/mentions").setMentionJidResolver(async (groupId, phone) => {
  const metadata = await getGroupMetadataSafe(groupId);
  const participant = participantForIdentity(metadata, `${phone}@s.whatsapp.net`);
  if (metadata && !participant) return null;
  return participant?.id || `${phone}@s.whatsapp.net`;
});
groupAgent.setStickerDownloader((stickerMessage) => downloadMedia({ message: { stickerMessage } }, { maxBytes: 2 * 1_048_576 }));
polls.setSocket(() => sock);
// Pesan bertombol (fitur eksperimental `tombol`): relay langsung dengan node <biz>,
// lewat rute DM yang sama dengan sendMessage dan disimpan untuk permintaan kirim ulang.
buttons.setSocket(() => sock);
tagStatus.setSocket(() => sock);
buttons.setSender(async (jid, message) => {
  const sent = await buttons.relayDirect(sock, routeDmJid(jid), message);
  rememberSentMessage(sent);
  return sent;
});
// Sesi klik polling yang sudah tenang → satu baris riwayat atas nama pemilih (tanpa model).
polls.setSettleHandler(({ voterId, text, context }) => {
  if (!context?.historyKey) return;
  groupAgent.remember(context.historyKey, { sender: context.sender, senderId: voterId, text, isBot: false });
});

// Voice note langsung dan yang di-reply → teks transkrip + mp3 untuk listen_audio.
async function readVoiceNotes(m, { jid, isGroup, senderJid }) {
  if (!groupAgent.isConfigured()) return null;
  const directContent = unwrapMediaWrappers(m.message);
  const contextInfo = getContextInfo(m);
  const quotedContent = unwrapMediaWrappers(contextInfo.quotedMessage);
  // Stiker beraudio: audio menempel di stiker; ptt=false supaya diberi label "audio", bukan "voice note".
  const stickerAudio = (content) => (content?.stickerMessage?.embeddedAudio ? Object.assign(content.stickerMessage.embeddedAudio, { ptt: false, isStickerAudio: true }) : null);
  const directIsSticker = !directContent?.audioMessage && Boolean(stickerAudio(directContent));
  const direct = directContent?.audioMessage || stickerAudio(directContent) || null;
  const quoted = quotedContent?.audioMessage || stickerAudio(quotedContent) || null;
  if (!direct && !quoted) return null;
  // Fitur "audio" mati: voice note tidak dikirim ke model audio sama sekali.
  if (!featureSettings.isEnabled(isGroup ? jid : `${memoryStore.normalizePhone(senderJid)}@s.whatsapp.net`, "audio")) {
    const label = (audio) => (audio.isStickerAudio ? "[stiker bersuara]" : `[${audio.ptt === false ? "audio" : "voice note"} ${formatDuration(audio.seconds)}]`);
    return { direct: direct ? { text: label(direct), audio: null } : null, quoted: quoted ? { text: label(quoted), audio: null } : null };
  }
  const chatKey = isGroup ? jid : directAgent.dmKey(senderJid);
  const recentHistory = groupAgent.getHistory(chatKey);
  const context = {
    botName: groupAgent.config().botName,
    participants: [...new Set(recentHistory.filter((item) => !item.is_bot).map((item) => item.sender))],
    recent: recentHistory.slice(-5).map((item) => `[${item.sender}] ${item.text}`),
  };
  const read = (audioMessage, messageId) => processVoiceNote({
    audioMessage,
    messageId,
    context,
    kind: audioMessage.isStickerAudio ? "sticker" : undefined,
    download: () => downloadMedia({ message: { audioMessage } }, { maxBytes: Math.max(1, Number(process.env.AI_MAX_AUDIO_MB) || 16) * 1_048_576 }),
  });
  return {
    direct: direct ? await read(direct, m.key?.id) : null,
    quoted: quoted ? await read(quoted, contextInfo.stanzaId) : null,
    directIsSticker,
  };
}

// Grup aktif bot beserta status admin pengirim, dibaca langsung dari WhatsApp
// (tanpa cache) supaya admin yang baru dicabut tidak bisa mengubah fitur.
async function adminGroupsFor(identities, activeSock = sock) {
  const groups = [];
  for (const groupId of data.allowedGroups) {
    let metadata = null;
    try {
      metadata = await activeSock?.groupMetadata?.(groupId);
    } catch (error) {
      console.warn("[FITUR] Gagal membaca metadata grup:", error.message);
    }
    if (metadata) groupMetadataCache.set(groupId, { at: Date.now(), value: metadata });
    const participant = participantForIdentities(metadata, identities);
    groups.push({
      id: groupId,
      subject: metadata?.subject || groupId,
      admin: participant?.admin === "admin" || participant?.admin === "superadmin",
    });
  }
  return groups;
}

// Pengumpulan stiker (Plan v2 §4a): hanya grup yang diizinkan dan DM yang
// di-whitelist. Berjalan di latar supaya tidak menunda balasan.
function observeStickerTraffic({ m, jid, isGroup, isAllowedGroup, text, senderJid, senderTag, senderPhoneVerified }) {
  if (isGroup ? !isAllowedGroup : !memoryStore.canDirectMessage(senderJid)) return;
  // DM dicatat memakai JID nomor (bukan LID) agar cocok dengan tujuan kirim Grad.
  const chatId = isGroup || !senderPhoneVerified ? jid : `${memoryStore.normalizePhone(senderJid)}@s.whatsapp.net`;
  if (!featureSettings.isEnabled(chatId, "stiker")) return;
  const sticker = unwrapMediaWrappers(m.message)?.stickerMessage || null;
  // Koleksi Grad hanya menyimpan webp; stiker Lottie (.was) tidak bisa dikirim ulang.
  if (sticker?.mimetype === "application/was") return;
  if (!sticker && (!text || /^[/!]/.test(text))) return;
  getStickerCollector().observe({
    chatId,
    isDm: !isGroup,
    senderId: senderPhoneVerified ? senderJid : null,
    senderName: m.pushName || senderTag,
    text,
    sticker,
    download: sticker ? () => downloadMedia({ message: { stickerMessage: sticker } }, { maxBytes: 2 * 1_048_576 }) : null,
  }).catch((error) => console.warn("[STIKER] Gagal mencatat stiker:", error.message));
}

// Penanda teks untuk gambar/video/stiker saat fitur "media" mati.
function visualPlaceholder(m) {
  const content = unwrapMediaWrappers(m.message) || {};
  if (content.stickerMessage) return "[mengirim stiker]";
  if (content.videoMessage) return "[mengirim video]";
  if (content.imageMessage) return "[mengirim gambar]";
  return "";
}

// Teks riwayat untuk stiker manusia; stiker yang ada di koleksi Grad diberi maknanya,
// stiker animasi diberi deskripsi gerakan dari "mata gerak".
async function stickerHistoryText(m, media = null) {
  const sticker = unwrapMediaWrappers(m.message)?.stickerMessage;
  const sha = sticker ? stickerSha(sticker.fileSha256) : null;
  let label = null;
  if (sha) {
    try {
      label = await getStickerLibrary().labelFor(sha);
    } catch {}
  }
  if (media?.motion) return motion.motionHistoryText({ kind: "sticker", label, motion: media.motion });
  if (label) return `[mengirim stiker: ${label}]`;
  return sticker?.mimetype === "application/was" ? "[mengirim stiker animasi]" : "[mengirim stiker]";
}

function videoHistoryText(media) {
  if (media?.format === "gif" && media.motion) return motion.motionHistoryText({ kind: "gif", motion: media.motion });
  return media?.format === "gif" ? "[mengirim GIF]" : "[mengirim video]";
}

// Command yang dikenali; dipakai untuk mencatatnya di riwayat Grad. /claude sengaja tidak ada
// (isinya percakapan owner dengan Claude, bukan urusan Grad).
const KNOWN_COMMANDS = new Set(["agent", "allow", "deny", "clear", "debug", "fitur", "grup", "memory", "menu", "owner", "qr", "react", "reboot", "reset", "s", "score", "skill", "spicy", "start", "stiker", "sticker", "stop", "unveto", "verify", "veto"].map((name) => `/${name}`));

/**
 * Owner 23 Des: Grad tahu siapa memakai command apa dan mana yang ditolak, tapi tidak menanggapi
 * kecuali dipanggil. Hanya satu baris di belakang riwayat: decider dan model tidak dipanggil.
 */
function noteCommand({ m, jid, isGroup, isAllowedGroup, text, cmd, senderJid, senderTag, senderPhoneVerified, fromOwner }, outcome) {
  const word = cmd.split(/\s+/)[0];
  if (!KNOWN_COMMANDS.has(word) || outcome.denied === "diabaikan") return;
  if (isGroup ? !isAllowedGroup : !(fromOwner || memoryStore.canDirectMessage(senderJid))) return;
  // Riwayat baru saja dikosongkan: jangan diisi lagi oleh command pengosongnya.
  if ((word === "/clear" || word === "/reset") && !outcome.denied) return;
  const shown = text.replace(/\s+/g, " ").trim().slice(0, 80);
  groupAgent.remember(isGroup ? jid : `dm:${memoryStore.normalizePhone(senderJid)}`, {
    sender: m.pushName || senderTag,
    senderId: senderPhoneVerified ? senderJid : "nomor-tidak-diketahui",
    text: `[memakai command "${shown}"${outcome.denied ? " → DITOLAK, bukan haknya" : ""}]`,
    messageKey: m.key,
  });
}

async function runLegacyMessageFlow(args) {
  const commandOutcome = {};
  try {
    return await processLegacyMessage({ ...args, commandOutcome });
  } finally {
    if (args.cmd.startsWith("/")) {
      try { noteCommand(args, commandOutcome); } catch (error) { console.warn("[COMMAND] gagal dicatat:", error.message); }
    }
  }
}

async function processLegacyMessage({
  m,
  jid,
  isGroup,
  isAllowedGroup,
  text,
  cmd,
  senderJid,
  senderTag,
  senderIdentities,
  senderPhoneVerified,
  fromOwner,
  loadSenderMetadata,
  earlyMedia,
  metadataCache,
  senderParticipant,
  activeSock,
  commandOutcome = {},
}) {
  const currentSock = activeSock || sock;
  // Command yang bukan haknya: ⛔ di grup, penjelasan ke DM (ai/command-deny.js).
  const deny = async (message) => {
    commandOutcome.denied = await denyCommand({ sock: currentSock, jid, isGroup, key: m.key, senderId: senderJid, phoneVerified: senderPhoneVerified, text: message });
  };

  // ===== MODERASI (hapus spam/seksual/blacklist) sebelum pesan diproses apa pun =====
  let senderProtected = true;
  if (isGroup && isAllowedGroup && moderation.enabled(jid)) {
    const metadata = await loadSenderMetadata();
    senderProtected = fromOwner || !metadata || isAdminParticipant(metadata, senderJid)
      || ["admin", "superadmin"].includes(participantForIdentities(metadata, senderIdentities)?.admin);
    const context = getContextInfo(m);
    const quoted = context?.stanzaId ? {
      id: context.stanzaId,
      key: { remoteJid: jid, id: context.stanzaId, participant: context.participant, fromMe: botIdentities().includes(normalizeJid(context.participant)) },
      mark: moderation.fingerprint(unwrapMediaWrappers(context.quotedMessage) || {}, getQuotedText(m)),
    } : null;
    if (await moderation.handle({ chatId: jid, key: m.key, content: unwrapMediaWrappers(m.message) || {}, text, identities: [senderJid, ...senderIdentities], quoted, sock: currentSock, isProtected: senderProtected })) return;
  }

  observeStickerTraffic({ m, jid, isGroup, isAllowedGroup, text, senderJid, senderTag, senderPhoneVerified });

  // Ketukan pada pertanyaan sekali-jawab (/debug userask): jawaban pertama menang,
  // pesan TOMBOL-nya dihapus untuk semua (pertanyaan tetap ada) supaya tidak ada yang memilih dobel.
  const askHit = buttons.askTap(m.message);
  if (askHit) {
    const who = m.pushName || senderTag;
    const claim = buttons.claimAsk(askHit.token, askHit.index, who);
    if (claim.first) {
      console.log(`[TOMBOL] userask dijawab token=${askHit.token} pilihan=${askHit.index + 1}`);
      try {
        await currentSock.sendMessage(claim.ask.key.remoteJid, { delete: claim.ask.key });
      } catch (error) {
        console.warn("[TOMBOL] gagal menghapus pertanyaan:", error.message);
      }
      // Pesan tombol sudah dihapus; jawaban mengutip pesan pertanyaan yang tetap ada.
      const quoted = claim.ask.questionSent?.key ? { quoted: claim.ask.questionSent } : undefined;
      await currentSock.sendMessage(jid, { text: `✅ ${who} memilih: *${claim.option}*` }, quoted);
    } else if (claim.duplicate) {
      console.log(`[TOMBOL] userask ketukan dobel ditolak token=${askHit.token}`);
      await currentSock.sendMessage(jid, { text: `⏱️ ${who}, pertanyaan itu sudah dijawab ${claim.ask.answered.by} (${claim.ask.answered.option}).` });
    }
    return;
  }

  // /task hanyalah alias: isinya diperlakukan sebagai pesan yang ditujukan ke
  // bot dan masuk agent loop seperti mention biasa (Plan v2 M1).
  let forceAddressed = false;
  const taskAlias = text.match(/^[/!]task(?:\s+([\s\S]*))?$/i);
  if (taskAlias) {
    const permitted = (!isGroup && (fromOwner || memoryStore.canDirectMessage(senderJid))) || (isGroup && isAllowedGroup);
    if (!permitted) return;
    if (!taskAlias[1]?.trim()) {
      await currentSock.sendMessage(jid, { text: "Tulis permintaannya setelah /task, atau langsung mention aku aja." });
      return;
    }
    text = taskAlias[1].trim();
    cmd = text.toLowerCase();
    forceAddressed = true;
  }

  // ===== VERIFIKASI OWNER =====
  if (cmd === "/verify") {
    const code = Math.floor(100000 + Math.random() * 900000).toString();
    const sendJid = isGroup ? m.key.participant : jid; // jid penuh untuk kirim balasan
    pendingVerify = { code, userJid: senderJid, sendJid, userName: senderTag, expires: Date.now() + 3 * 60 * 1000 };
    console.log("\n========================================");
    console.log(`[!] PERMINTAAN VERIFIKASI OWNER`);
    console.log(`    Dari   : ${senderTag}`);
    console.log(`    Kode   : ${code} (berlaku 3 menit)`);
    console.log(`    Ketik kode di bawah untuk konfirmasi:`);
    console.log("========================================");
    await sock.sendMessage(jid, { text: `🔐 Kode verifikasi kamu: *${code}*\n\nMasukkan kode ini di terminal server untuk konfirmasi.\nBerlaku 3 menit.` });
    return;
  }

  if (cmd === "/owner") {
    await sock.sendMessage(jid, {
      text: data.owner
        ? (fromOwner ? "👑 Kamu adalah owner." : `Owner bot: +${data.owner}`)
        : "Belum ada owner. Kirim /verify untuk mendaftar.",
    });
    return;
  }

  // ===== RESTART BOT (khusus owner, dari mana saja) =====
  if (cmd === "/reboot") {
    if (!fromOwner) {
      await deny("❌ Hanya owner yang bisa me-restart bot.");
      return;
    }
    await sock.sendMessage(jid, { text: "♻️ Bot sedang di-restart...\nKode terbaru akan dimuat setelah bot kembali online." });
    setTimeout(() => rebootFn(), rebootDelay);
    return;
  }

  // ===== DEBUG (khusus owner) =====
  // /debug ngetik [off]: Grad melaporkan status mengetik owner di chat ini secara realtime
  // (cek apakah WA benar mengirim presence ke bot; dasar fitur tunggu-yang-mengetik).
  if (cmd === "/debug" || cmd.startsWith("/debug ")) {
    if (!fromOwner) return void await deny("❌ Hanya owner yang bisa menggunakan perintah ini.");
    const [, what, flag] = cmd.split(/\s+/);
    if (what === "tombol") {
      // Semua format native_flow, satu pesan per format (tidak tergantung fitur `tombol`).
      await sock.sendMessage(jid, { text: `🔧 Kirim ${buttons.DEMO_FORMATS.length} format pesan bertombol (native_flow). Lihat mana yang tampil di HP-mu.` });
      const { results = [], error } = await buttons.sendDemo(jid, { sock: activeSock || sock });
      const lines = error ? [`❌ ${error}`] : results.map((r) => `${r.ok ? "✅" : "❌"} #${r.index} ${r.title}${r.ok ? "" : ` — ${r.error}`}`);
      await sock.sendMessage(jid, { text: ["🔧 Hasil kirim (✅ = diterima server; tampil/tidaknya cek di HP):", ...lines].join("\n") });
      return;
    }
    if (what === "userask") {
      // /debug userask [Pertanyaan? | A | B | C] — tanpa isi = contoh bawaan.
      const raw = text.replace(/^[/!]debug\s+userask\s*/i, "");
      const parts = raw.split("|").map((part) => part.trim()).filter(Boolean);
      const spec = parts.length >= 3
        ? { question: parts[0], options: parts.slice(1) }
        : { question: "Grad mau traktir, enaknya makan apa?", options: ["Bakso", "Mie ayam", "Soto"] };
      const result = await buttons.sendAsk(jid, spec, { sock: activeSock || sock });
      if (result.error) await sock.sendMessage(jid, { text: `❌ ${result.error}. Format: /debug userask Pertanyaan? | Pilihan A | Pilihan B` });
      return;
    }
    if (what === "tag" || what === "taglive") {
      // Tag anggota Grad sendiri di grup ini (ai/member-tag.js). /debug tag <teks>|hapus;
      // /debug taglive [teks akhir] = tag berhitung 1–9 lalu berhenti di teks akhir (default "AI").
      if (!jid.endsWith("@g.us")) {
        await sock.sendMessage(jid, { text: "🔧 Tag anggota hanya ada di grup. Pakai di grupnya: /debug tag <teks>|hapus atau /debug taglive [teks akhir]" });
        return;
      }
      const raw = text.replace(/^[/!]debug\s+(?:taglive|tag)\s*/i, "").trim();
      if (what === "taglive") {
        const finalLabel = raw || "AI";
        await sock.sendMessage(jid, { text: `🔧 taglive mulai: tag Grad berhitung 1–9 lalu berhenti di "${finalLabel}". Lihat di atas nama Grad.` });
        const result = await memberTag.countdown(() => activeSock || sock, jid, { finalLabel });
        if (result.ok) tagStatus.noteManual(jid, result.finalLabel);
        await sock.sendMessage(jid, { text: result.ok ? `✅ taglive selesai: ${result.sent.length} perubahan, tag sekarang "${result.finalLabel}".` : `❌ taglive berhenti: ${result.error}${result.sent?.length ? ` (terakhir terkirim "${result.sent.at(-1)}")` : ""}` });
        return;
      }
      if (!raw) {
        await sock.sendMessage(jid, { text: "🔧 Format: /debug tag <teks, maks 30 karakter> · hapus tag: /debug tag hapus" });
        return;
      }
      const checked = memberTag.validateLabel(raw);
      if (checked.error) {
        await sock.sendMessage(jid, { text: `❌ Tag tidak dikirim: ${checked.error}` });
        return;
      }
      try {
        await memberTag.sendMemberLabel(activeSock || sock, jid, checked.label);
        tagStatus.noteManual(jid, checked.label); // tag owner = tag dasar grup ini
        await sock.sendMessage(jid, { text: checked.label ? `🔧 Tag anggota Grad diubah jadi "${checked.label}". Cek di info grup / di atas nama Grad.` : "🔧 Tag anggota Grad dihapus." });
      } catch (error) {
        await sock.sendMessage(jid, { text: `❌ Gagal ubah tag: ${error.message}` });
      }
      return;
    }
    if (what !== "ngetik") {
      await sock.sendMessage(jid, { text: "Debug yang ada: /debug ngetik [off] (lapor status mengetikmu realtime), /debug tombol (semua format pesan bertombol), /debug userask [Pertanyaan? | A | B] (pertanyaan sekali jawab), /debug tag <teks>|hapus (tag anggota Grad di grup ini), /debug taglive [teks akhir] (tag hitung 1–9 lalu berhenti, default AI)" });
      return;
    }
    if (flag === "off") {
      const was = typing.stopDebug(jid);
      await sock.sendMessage(jid, { text: was ? "🔧 debug ngetik dimatikan." : "🔧 debug ngetik memang belum nyala di chat ini." });
      return;
    }
    const target = jid;
    typing.startDebug(jid, typing.actorJids(m, jid), (line) => (activeSock || sock).sendMessage(target, { text: line }));
    await sock.sendMessage(jid, { text: "🔧 debug ngetik nyala. Coba mulai mengetik — tiap statusmu berubah aku kabari. Matikan: /debug ngetik off (mati sendiri setelah 30 menit)." });
    return;
  }

  // ===== MODE SPICY (owner, per grup) =====
  if (cmd === "/spicy" || cmd.startsWith("/spicy ")) {
    if (!fromOwner) return void await deny("❌ Hanya owner yang bisa menggunakan perintah ini.");
    const spicy = require("./ai/spicy");
    const parts = cmd.split(/\s+/);
    const arg = parts[1] || "status";
    if (!isGroup) {
      await sock.sendMessage(jid, { text: "Pakai di dalam grup: /spicy on [menit], /spicy off, atau /spicy status" });
      return;
    }
    if (arg === "on" || arg === "off") spicy.set(jid, arg === "on", Number(parts[2]) || undefined);
    if (arg === "status") {
      const left = Math.ceil(spicy.remainingMs(jid) / 60_000);
      await sock.sendMessage(jid, { text: left ? `🌶️ spicy aktif, padam sendiri ${left} menit lagi` : "spicy mati" });
      return;
    }
    // Senyap: cukup reaksi pada perintahnya (🌶️ aktif, ❌ mati), tanpa pesan ke grup.
    await sock.sendMessage(jid, { react: { text: spicy.isOn(jid) ? "🌶️" : "❌", key: m.key } });
    return;
  }

  // ===== KONTROL AGEN (khusus owner) =====
  if (cmd === "/agent" || cmd.startsWith("/agent ")) {
    if (!fromOwner) {
      await deny("❌ Hanya owner yang bisa mengatur agen.");
      return;
    }
    const arg = cmd.split(/\s+/)[1] || "status";
    if (arg === "on" || arg === "off") {
      const enabled = arg === "on";
      scheduler.setEnabled(enabled);
      if (enabled) scheduler.start({ sock });
    } else if (arg === "clear") {
      await scheduler.clearJobs();
    } else if (arg === "social") {
      // /agent social on|off: jalur nimbrung sosial grup ini (jalur bantuan tetap jalan).
      const value = cmd.split(/\s+/)[2];
      if (!isGroup || !["on", "off"].includes(value)) {
        await sock.sendMessage(jid, { text: "Pakai di dalam grup: /agent social on atau /agent social off" });
        return;
      }
      featureSettings.setGroupFeature(jid, "sosial", value === "on", { phone: senderJid, role: "owner" });
      if (value === "on") proactiveState.unmute(jid);
    }
    const state = await scheduler.status();
    const social = isGroup ? proactiveState.status(jid) : null;
    const usage = agentUsage.today();
    const budget = agentUsage.budgetConfig();
    await sock.sendMessage(jid, {
      text: [
        "🤖 *STATUS AGEN GRAD*",
        `Aktif: ${state.enabled ? "ya" : "tidak"}`,
        `Tugas hari ini: ${usage.tasks} (${usage.steps} langkah, ${usage.searches} pencarian web, ${usage.fetches} baca link, ${usage.audio} audio)`,
        `Token: ${usage.tokens} · biaya $${usage.cost.toFixed(3)} dari budget harian $${budget.dailyUsd}${usage.cost >= budget.dailyUsd ? " (habis: tools dimatikan sampai besok)" : ""}`,
        `DM proaktif: ${state.proactive ? "boleh" : "tidak"}`,
        `Job menunggu: ${state.jobs}`,
        `DM proaktif hari ini: ${state.proactiveToday}/${state.dailyLimit}`,
        `Jam tenang: ${state.quiet ? "ya (bot tidak memulai DM atau nimbrung sosial)" : "tidak"}`,
        ...(social ? [
          `Nimbrung sosial di grup ini: ${featureSettings.isEnabled(jid, "sosial") ? "aktif" : "mati"}${social.mutedUntil ? ` · diminta diam sampai ${new Date(social.mutedUntil).toLocaleTimeString("id-ID", { timeZone: "Asia/Jayapura", hour: "2-digit", minute: "2-digit" })} WIT` : ""} · ${social.socialLastHour} kali dalam 1 jam`,
          `Masuk untuk bantuan: ${social.help.ok ? "siap" : social.help.reason}`,
        ] : []),
        "",
        "Perintah: /agent on, /agent off, /agent clear, /agent status, /agent social on|off",
      ].join("\n"),
    });
    return;
  }

  // ===== JEMBATAN CLAUDE (DM owner) =====
  if (await ownerBridge.handleClaudeCommand({ sock, jid, text, fromOwner, isGroup })) return;

  // ===== KOLEKSI STIKER GRAD (khusus owner) =====
  if (await handleStickerCommand({ sock, jid, cmd, text, fromOwner, deny })) return;
  if (await require("./ai/skills/commands").handleSkillCommand({ sock, jid, cmd, text, fromOwner, deny })) return;

  // ===== FITUR PER GRUP (admin WA grup lewat DM; di grup read-only) =====
  if (await handleFeatureCommand({
    sock,
    jid,
    isGroup,
    isAllowedGroup,
    cmd,
    fromOwner,
    senderPhone: senderJid,
    listGroups: () => adminGroupsFor(senderIdentities, currentSock),
    canReply: memoryStore.canDirectMessage(senderJid),
  })) return;

  // ===== AKTIVASI GRUP (khusus owner) =====
  if (cmd === "/allow" || cmd === "/deny") {
    if (!fromOwner) {
      await deny("❌ Hanya owner yang bisa menggunakan perintah ini.");
      return;
    }
    if (!isGroup) {
      await sock.sendMessage(jid, { text: "⚠️ Perintah ini hanya bisa dipakai di dalam grup." });
      return;
    }
    if (cmd === "/allow") {
      if (!data.allowedGroups.includes(jid)) {
        data.allowedGroups.push(jid);
        saveData();
      }
      // Owner 27 Nov: aktivasi cukup reaction, tanpa pesan ke grup.
      await sock.sendMessage(jid, { react: { text: "✅", key: m.key } });
    } else {
      data.allowedGroups = data.allowedGroups.filter((g) => g !== jid);
      games.delete(jid);
      saveData();
      await sock.sendMessage(jid, { react: { text: "🔴", key: m.key } });
    }
    return;
  }

  // ===== VOICE NOTE: "telinga" Grad =====
  // Voice note (langsung atau yang di-reply) ditranskrip Gemini sebelum Jev,
  // hanya di grup yang diizinkan dan DM yang di-whitelist.
  const voicePermitted = isGroup ? isAllowedGroup : (fromOwner || memoryStore.canDirectMessage(senderJid));
  const voice = voicePermitted ? await readVoiceNotes(m, { jid, isGroup, senderJid }) : null;
  if (voice?.direct?.text && await moderation.handleTranscript({ chatId: jid, key: m.key, transcript: voice.direct.text, sock: currentSock, isProtected: senderProtected })) return;
  // Audio stiker tidak menggantikan teks pesan: stikernya tetap dibaca, audionya ditempel di belakang (stickerHistoryText).
  if (voice?.direct && !text && !voice.directIsSticker) text = voice.direct.text;
  // Transkrip audio stiker beraudio ditempel di belakang teks riwayat stikernya.
  const withStickerAudio = (base) => (voice?.directIsSticker && voice.direct?.text ? `${base} ${voice.direct.text}` : base);
  const quotedText = getQuotedText(m) || voice?.quoted?.text || "";
  const audio = voice?.direct?.audio || voice?.quoted?.audio || null;

// ===== CHAT PRIBADI (DM) =====
  if (!isGroup) {
    // Ingat alamat chat yang dipakai orang ini (LID atau nomor); semua DM keluar
    // diarahkan ke sana (lihat routeDmJid) supaya sesi enkripsinya tidak bentrok.
    if (senderPhoneVerified) rememberDmRoute(senderJid, jid);
    // Perintah tidak dikenal di DM diabaikan; media tanpa caption tetap diproses.
    if (text.startsWith("/")) return;
    // Fitur "media" mati: gambar/video tidak diunduh untuk AI, cukup penanda teks.
    const dmMediaOn = featureSettings.isEnabled(`${memoryStore.normalizePhone(senderJid)}@s.whatsapp.net`, "media");
    const dmMedia = dmMediaOn ? earlyMedia || (await getAiMedia(m)) : null;
    // Gerakan hanya dibaca untuk lawan chat yang boleh dibalas (hemat & aman).
    if (voicePermitted) await addMediaMotion(dmMedia, m);
    else dropMotionSource(dmMedia);
    const dmVisual = !dmMediaOn && visualPlaceholder(m);
    const dmDocument = messageDocument(m);
    if (!text && !dmMedia && !dmVisual && !dmDocument) return;
    if (fromOwner) identity.noteOwner({ phone: senderJid, name: m.pushName || senderTag });
    await directAgent.processDirectMessage({
      sock,
      message: m,
      phone: senderJid,
      senderName: m.pushName || senderTag,
      text: withStickerAudio(dmDocument && !dmDocument.quoted ? [text, documentLabel(dmDocument)].filter(Boolean).join(" ") : text || dmVisual || (dmMedia?.kind === "sticker" || unwrapMediaWrappers(m.message)?.stickerMessage ? await stickerHistoryText(m, dmMedia) : dmMedia?.type === "video" ? videoHistoryText(dmMedia) : "[mengirim gambar]")),
      quotedText,
      media: dmMedia,
      document: dmDocument,
      audio,
      isOwner: fromOwner,
    });
    return;
  }

  // ===== Semua perintah di bawah hanya aktif di grup yang diizinkan =====
  if (!data.allowedGroups.includes(jid)) return;

  // Owner dapat memberi hak pengelolaan konteks kepada anggota tertentu.
  if (cmd === "/veto list" || cmd === "/veto" || cmd.startsWith("/veto ") || cmd === "/unveto" || cmd.startsWith("/unveto ")) {
    if (!fromOwner) {
      await deny("❌ Hanya owner yang bisa memberi atau mencabut akses veto.");
      return;
    }
    if (cmd === "/veto list") {
      const users = groupVetoUsers(jid);
      await sock.sendMessage(jid, { text: users.length ? `Akses veto grup:\n${users.map((id) => `• ${phoneIdentity(id)}`).join("\n")}` : "Belum ada anggota dengan akses veto di grup ini." });
      return;
    }
    const metadata = await loadSenderMetadata();
    const target = resolveVetoTarget(m, cmd, metadata);
    if (!target) {
      await sock.sendMessage(jid, { text: "Reply pesan anggota atau gunakan /veto 628xxx. Untuk mencabut: /unveto 628xxx." });
      return;
    }
    const users = new Set(groupVetoUsers(jid));
    if (cmd.startsWith("/unveto")) users.delete(target);
    else users.add(target);
    data.vetoAccess[jid] = [...users];
    saveData();
    await sock.sendMessage(jid, {
      text: cmd.startsWith("/unveto")
        ? `Akses veto ${phoneIdentity(target)} sudah dicabut.`
        : `Akses veto ${phoneIdentity(target)} sudah diberikan.`,
    });
    return;
  }

  // ===== MANAJEMEN KONTEKS AI =====
  if (cmd === "/clear" || cmd === "/reset" || cmd === "/memory") {
    const vetoCandidates = [...senderIdentities, senderJid];
    const hasVeto = groupVetoUsers(jid).some((allowed) => vetoCandidates.some((identity) => identitiesMatch(allowed, identity)));
    const metadata = fromOwner || hasVeto ? metadataCache : await loadSenderMetadata();
    const fromGroupAdmin = metadata
      ? Boolean(senderParticipant?.admin === "admin" || senderParticipant?.admin === "superadmin" || isAdminParticipant(metadata, senderJid))
      : false;
    if (!fromOwner && !hasVeto && !fromGroupAdmin) {
      await deny("❌ Hanya owner, admin grup, atau anggota dengan akses veto yang bisa mengelola memori Grad.");
      return;
    }
  }

  if (cmd === "/clear") {
    groupAgent.clearConversation(jid);
    await sock.sendMessage(jid, { text: "Percakapan aktif sudah dibersihkan. Memori dan laci percakapan tetap disimpan (/reset untuk menghapus semuanya)." });
    return;
  }

  if (cmd === "/reset") {
    groupAgent.resetGroupContext(jid);
    await sock.sendMessage(jid, { text: "Konteks percakapan, seluruh memori, dan laci percakapan Grad untuk grup ini sudah dihapus." });
    return;
  }

  if (cmd === "/memory") {
    await sendTextChunks(jid, groupAgent.getMemoryDisplay(jid));
    return;
  }

  // ===== COMMAND MODULAR (/menu, /react, /qr, /s, dst.) =====
  const ctx = { sock, m, jid, text: cmd, senderTag, fromOwner, data, downloadMedia };
  for (const c of commands) {
    if (c.match(cmd)) {
      await c.handler(ctx);
      return;
    }
  }

  // ----- GAME PING-PONG -----
  // Owner 27 Nov: /start di grup cukup tanda "bot hidup" (reaction ✅), bukan
  // memulai game ping-pong yang membanjiri grup dengan pesan.
  if (cmd === "/start") {
    await sock.sendMessage(jid, { react: { text: "✅", key: m.key } });
    return;
  }

  if (cmd === "/stop") {
    if (games.has(jid)) {
      games.delete(jid);
      await sock.sendMessage(jid, { text: "🛑 Game dihentikan. Skor tetap tersimpan, /score untuk melihat." });
    }
    return;
  }

  if (cmd === "/score") {
    const g = games.get(jid);
    if (!g || Object.keys(g.scores).length === 0) {
      await sock.sendMessage(jid, { text: "📊 Belum ada skor. Mulai game dengan /start!" });
      return;
    }
    const list = Object.entries(g.scores)
      .sort((a, b) => b[1].score - a[1].score)
      .map(([num, p], i) => `${i + 1}. ${p.name} — ${p.score} poin`)
      .join("\n");
    await sock.sendMessage(jid, { text: `🏆 *PAPAN SKOR*\n\n${list}` });
    return;
  }

  if (cmd === "pong" || cmd === "ping") {
    const g = games.get(jid);
    if (!g || !g.active) {
      // belum ada game aktif -> jawaban ping-pong biasa
      if (cmd === "ping") {
        await sock.sendMessage(jid, { text: "🏓 pong!" });
      }
      return;
    }
    // pemain memukul bola
    const name = m.pushName || senderTag;
    g.rally++;
    const miss = Math.random() < 0.25 && g.rally > 2;
    if (miss) {
      const score = Math.floor(g.rally / 2);
      g.scores[senderJid] = g.scores[senderJid] || { name, score: 0 };
      g.scores[senderJid].score += score;
      games.set(jid, g);
      await sock.sendMessage(jid, {
        text: `💥 *BOLA LEWAT!* ${name} gagal memukul!\n🔥 Rally: ${g.rally - 1} pukulan\n➕ ${name} dapat ${score} poin (total ${g.scores[senderJid].score})\n\nKirim *pong* untuk ronde baru!`,
      });
      g.rally = 0;
      return;
    }
    g.ball++;
    const tricks = ["🏓", "🎾", "⚡", "💨", "🔥"];
    await sock.sendMessage(jid, { text: `${tricks[Math.floor(Math.random() * tricks.length)]} *POK!* rally ke-${g.rally} oleh ${name}` });
    return;
  }

  // ----- AI GROUP AGENT -----
  // Jev memilih diam/react/jawab; GLM hanya dipanggil untuk menulis jawaban.
  const mediaOn = featureSettings.isEnabled(jid, "media");
  const aiMedia = mediaOn ? await addMediaMotion(earlyMedia || (await getAiMedia(m)), m) : (dropMotionSource(earlyMedia), null);
  const visual = !mediaOn && visualPlaceholder(m);
  const aiDocument = messageDocument(m);
  if (!text && !aiMedia && !visual && !aiDocument) return;
  const contextInfo = getContextInfo(m);
  const mentioned = (contextInfo.mentionedJid || []).map(normalizeJid);
  const metadataMention = Boolean(botIdentities().some((id) => mentioned.includes(id)));
  const nameMention = groupAgent.textMentionsBotName(text);
  const explicitMention = metadataMention || nameMention || forceAddressed;
  const replyToBot = isReplyToBot(contextInfo);
  const decoratedText = decorateMentions(text, contextInfo, metadataCache);
  const decoratedQuoted = decorateMentions(quotedText, contextInfo, metadataCache);

  // Catat orang yang pernah aktif di grup agar Grad mengenalnya dan boleh
  // membalas/ memulai DM hanya kepada mereka.
  if (senderPhoneVerified) {
    memoryStore.recordParticipant({ phone: senderJid, name: m.pushName || senderTag, groupId: jid, at: groupAgent.witTimestamp() });
    // Grad perlu tahu nomor HP owner-nya (data.json sering menyimpan LID).
    if (fromOwner) identity.noteOwner({ phone: senderJid, name: m.pushName || senderTag });
  } else {
    console.warn(`[AI] PN pengirim belum terverifikasi; LID tidak dimasukkan whitelist DM (${senderJid})`);
  }

  await groupAgent.processGroupMessage({
    sock,
    message: m,
    groupId: jid,
    senderId: senderPhoneVerified ? senderJid : "nomor-tidak-diketahui",
    senderName: m.pushName || senderTag,
    text: withStickerAudio(aiDocument && !aiDocument.quoted ? [decoratedText, documentLabel(aiDocument)].filter(Boolean).join(" ") : decoratedText || visual || (aiMedia?.kind === "sticker" || unwrapMediaWrappers(m.message)?.stickerMessage ? await stickerHistoryText(m, aiMedia) : aiMedia?.type === "video" ? videoHistoryText(aiMedia) : "[mengirim gambar]")),
    explicitMention,
    replyToBot,
    media: aiMedia,
    document: aiDocument,
    audio,
    quotedText: decoratedQuoted,
  });
}

// Semua bentuk JID pengirim (LID/PN) — kunci suara polling diturunkan dari JID persis.
function pollActorJids(m, isGroup, chatJid) {
  const key = m.key || {};
  return isGroup
    ? [key.participant, key.participantPn, key.participantAlt, key.senderPn, key.senderAlt]
    : [chatJid, key.senderPn, key.senderAlt, key.remoteJidAlt];
}

function notePollVote(m, update, isGroup, chatJid) {
  try {
    const result = polls.recordVote({
      update,
      voterJids: pollActorJids(m, isGroup, chatJid),
      voterId: getSenderNumber(m, isGroup, chatJid),
      voterName: m.pushName || "",
      messageId: m.key?.id || null,
      ownJids: [sock?.user?.id, sock?.user?.lid],
    });
    if (!result && update?.pollCreationMessageKey?.id && polls.get(update.pollCreationMessageKey.id)) {
      console.warn("[POLLING] suara tidak bisa dibuka untuk polling", update.pollCreationMessageKey.id);
    }
    return result;
  } catch (error) {
    console.warn("[POLLING] gagal mencatat suara:", error.message);
  }
  return null;
}

function addressesBot(m, text) {
  const contextInfo = getContextInfo(m);
  const mentioned = (contextInfo.mentionedJid || []).map(normalizeJid);
  return botIdentities().some((id) => mentioned.includes(id)) || isReplyToBot(contextInfo) || groupAgent.textMentionsBotName(text);
}

async function handleEditedMessage(m, edit, { jid, isGroup, sock: customSock, lifecycle }) {
  const chat = `…${String(jid).split("@")[0].slice(-3)}`;
  if (edit.status !== "ok") {
    if (edit.status !== "not_edit") console.log(`[EDIT] chat=${chat} edit tidak bisa dibuka (${edit.status}, ${edit.format})`);
    return null;
  }
  // Editan punya id sendiri dan mengembalikan centangnya jadi abu-abu: ditandai dibaca lagi, untuk id
  // editan dan id pesan aslinya. Owner 23 Des: baru SETELAH decider memilih (langsung biru terasa
  // robot); yang tidak perlu decider (salah ketik, tidak pernah dijawab) diberi jeda baca singkat.
  // DM orang asing tetap tidak ditandai (mereka memang tidak dibalas).
  const readable = isGroup || memoryStore.canDirectMessage(getSenderNumber(m, isGroup, jid));
  if (readable) {
    groupAgent.trackUnread({ key: { ...m.key, id: edit.targetId } });
    groupAgent.trackUnread({ key: m.key });
  }
  let readDone = false;
  const readEdit = () => {
    if (!readable || readDone) return;
    readDone = true;
    groupAgent.markRead(customSock || sock, { key: m.key }).catch(() => {});
  };
  const readSoon = () => { setTimeout(readEdit, Number(process.env.EDIT_READ_DELAY_MS ?? 1_500)).unref?.(); };
  const record = messageEdits.getRecord(jid, edit.targetId);
  const synthetic = { ...m, key: { ...m.key, id: edit.targetId }, message: edit.message };
  const addressedNow = isGroup && addressesBot(synthetic, getText(synthetic));
  // Edit biasa: Grad tahu isi barunya (baris baru di riwayat), tapi tidak dipancing membalas.
  if (!addressedNow || record?.addressed || !record) {
    const senderId = getSenderNumber(m, isGroup, jid);
    const noted = groupAgent.noteMessageChange(isGroup ? jid : `dm:${memoryStore.normalizePhone(senderId)}`, { type: "edit", messageId: edit.targetId, senderId, participant: m.key.participant, senderName: m.pushName, text: getText(synthetic) });
    if (noted) {
      console.log(`[EDIT] chat=${chat} isi baru dicatat di riwayat`);
      // Sudah dijawab Grad → balasannya dikoreksi di tempat, tanpa pesan baru (berjalan di belakang).
      groupAgent.correctAfterEdit({ historyKey: isGroup ? jid : `dm:${memoryStore.normalizePhone(senderId)}`, chatId: isGroup ? jid : `${memoryStore.normalizePhone(senderId)}@s.whatsapp.net`, isDm: !isGroup, messageId: edit.targetId, noted, sock: customSock || sock, onDecided: readEdit })
        .then(readSoon)
        .catch((error) => { console.warn("[EDIT] koreksi balasan gagal:", String(error.message).slice(0, 150)); readSoon(); });
    } else {
      readSoon();
    }
  }
  // Pesan asli tidak dikenal (mis. dari sebelum restart) → tidak diproses, supaya pesan yang
  // sudah dijawab tidak dijawab dua kali.
  if (!record || record.addressed || !addressedNow) {
    console.log(`[EDIT] chat=${chat} pesan diedit dilewati (${!record ? "asli_tak_dikenal" : record.addressed ? "sudah_memanggil" : "tanpa_panggilan"}, ${edit.format})`);
    return null;
  }
  console.log(`[EDIT] chat=${chat} edit menambah panggilan ke Grad → diproses (${edit.format})`);
  messageEdits.noteIncoming({ chatJid: jid, id: edit.targetId, addressed: true });
  return dispatchInboundMessage(synthetic, { sock: customSock, lifecycle });
}

async function dispatchInboundMessage(m, {
  sock: customSock = null,
  lifecycle: customLifecycle = null,
} = {}) {
  const activeSock = customSock || sock;
  if (!m?.message || m?.key?.fromMe) return null;

  const currentLifecycle = customLifecycle !== undefined ? customLifecycle : getGlobalLifecycle();
  const isLegacy = !currentLifecycle || currentLifecycle.isLegacy();

  const jid = m.key.remoteJid;
  const isGroup = jid.endsWith("@g.us");
  const text = getText(m);
  const isAllowedGroup = isGroup && data.allowedGroups.includes(jid);
  if (!isGroup || isAllowedGroup) {
    // Pesan diedit: diproses ulang hanya bila editnya MENAMBAH panggilan ke Grad
    // (tag/reply/nama) yang belum ada di pesan aslinya; edit lain cukup dilewati.
    // Pesan ditarik pengirimnya → ikut hilang dari laci percakapan.
    const revoked = unwrapMediaWrappers(m.message)?.protocolMessage;
    if (revoked && Number(revoked.type) === 0 && revoked.key?.id) {
      const senderId = getSenderNumber(m, isGroup, jid);
      const historyKey = isGroup ? jid : `dm:${memoryStore.normalizePhone(senderId)}`;
      const removed = groupAgent.chatArchive.deleteMessage(historyKey, revoked.key.id);
      const noted = groupAgent.noteMessageChange(historyKey, { type: "delete", messageId: revoked.key.id, senderId, participant: m.key.participant, senderName: m.pushName });
      console.log(`[HAPUS] chat=…${String(jid).split("@")[0].slice(-3)} pesan ditarik: laci=${removed ? "dihapus" : "tidak ada"} riwayat=${noted ? "dicatat" : "tidak ada"}`);
      return null;
    }
    const edit = messageEdits.parseEdit({ chatJid: jid, message: unwrapMediaWrappers(m.message), editorJids: pollActorJids(m, isGroup, jid) });
    if (edit) return handleEditedMessage(m, edit, { jid, isGroup, sock: customSock, lifecycle: customLifecycle });
    // DM orang asing tidak ditandai dibaca (mereka memang tidak dibalas); DM lain ditandai di direct-agent.
    if (isGroup) groupAgent.trackUnread(m, { withTimer: true, sock: activeSock });
    messageEdits.noteIncoming({ chatJid: jid, id: m.key.id, message: m.message, actors: pollActorJids(m, isGroup, jid), addressed: !isGroup || addressesBot(m, text) });
  }
  // Polling: suara (pollUpdateMessage) hanya dicatat untuk rekap, tidak dievaluasi Grad;
  // polling baru dicatat beserta kuncinya lalu lanjut sebagai pesan biasa "[polling: …]".
  if (!isGroup || isAllowedGroup) {
    const content = unwrapMediaWrappers(m.message) || {};
    if (content.pollUpdateMessage) {
      // Diagnosis suara Grad yang tidak muncul: bentuk pesan suara dari HP (nama field saja).
      const shape = (value) => (value && typeof value === "object" && !Buffer.isBuffer(value) && !(value instanceof Uint8Array) ? Object.keys(value).filter((k) => value[k] != null) : []);
      console.log(`[POLLING] bentuk suara masuk: atas=${shape(m.message).join(",")} vote=${shape(content.pollUpdateMessage).join(",")} key=${shape(content.pollUpdateMessage.pollCreationMessageKey).join(",")} ctx=${shape(m.message.messageContextInfo).join(",")}`);
      const voted = notePollVote(m, content.pollUpdateMessage, isGroup, jid);
      // Suara member dicatat ke riwayat atas nama pemilih (owner 28 Nov: Grad perlu tahu siapa
      // memilih apa), TANPA memanggil Decider/GLM: suara cuma klik, jadi tidak boleh memicu
      // panggilan model (cegah spam). Klik beruntun satu orang digabung sampai tenang
      // (polls.noteVoteActivity) lalu jadi satu baris; Grad membacanya di pesan berikutnya.
      if (voted && !voted.own) {
        const voterPhone = getSenderNumber(m, isGroup, jid);
        if (isGroup || memoryStore.canDirectMessage(voterPhone)) {
          polls.noteVoteActivity({
            poll: voted.poll,
            voterId: voterPhone,
            options: voted.options,
            context: { historyKey: isGroup ? jid : `dm:${memoryStore.normalizePhone(voterPhone)}`, sender: m.pushName || phoneIdentity(voterPhone) },
          });
        }
      }
      return null;
    }
    if (polls.pollFromMessage(m.message)) {
      polls.register({ chatId: jid, scope: isGroup ? jid : `${getSenderNumber(m, false, jid)}@s.whatsapp.net`, key: m.key, message: m.message, creatorJids: pollActorJids(m, isGroup, jid), creatorName: m.pushName || "" });
    }
  } else if (unwrapMediaWrappers(m.message)?.pollUpdateMessage) {
    return null;
  }
  let earlyMedia = null;
  if (!text) {
    if (isGroup && !isAllowedGroup) return null;
    earlyMedia = await getAiMedia(m);
    // Stiker tetap dicatat koleksi walau unduhan untuk AI gagal; voice note
    // diproses "telinga" Grad di runLegacyMessageFlow.
    const content = unwrapMediaWrappers(m.message) || {};
    if (!earlyMedia && !content.stickerMessage && !content.audioMessage && !documentMeta(content.documentMessage)) {
      // Jenis pesan yang belum dikenali (mis. format polling baru) tercatat namanya saja.
      const kinds = Object.keys(content).filter((k) => content[k] != null && !["messageContextInfo", "senderKeyDistributionMessage"].includes(k));
      if (!kinds.length || !kinds.every((k) => ["protocolMessage", "reactionMessage"].includes(k))) {
        // Kenapa: stiker beraudio (WA baru) hilang tanpa jejak; ringkas bentuk pesannya (tanpa url/kunci/isi) untuk diagnosis.
        const shape = (v) => Object.fromEntries(Object.entries(v || {}).filter(([k, x]) => x != null && !/url|path|key|sha|enc|secret|caption|text|thumbnail|jpeg/i.test(k) && (typeof x !== "object" || (!Buffer.isBuffer(x) && !(x instanceof Uint8Array)))).map(([k, x]) => [k, typeof x === "object" ? shape(x) : x]));
        console.log(`[PESAN] jenis tidak dikenali dilewati: ${kinds.join(",") || "(kosong)"} stub=${m.messageStubType ?? "-"} bentuk=${JSON.stringify(shape(content)).slice(0, 600)}`);
      }
      return null;
    }
  }

  // identitas pengirim
  let senderJid = getSenderNumber(m, isGroup, jid);
  let senderTag = phoneIdentity(senderJid);

  const cmd = text.toLowerCase();
  const senderIdentities = messageSenderIdentities(m, isGroup, jid);
  let senderPhoneVerified = isGroup
    ? [m.key?.participantPn, m.key?.senderPn, m.key?.participantAlt, m.key?.senderAlt, m.key?.participant].some(isPhoneJid)
    : [m.key?.senderPn, m.key?.senderAlt, m.key?.remoteJidAlt, jid].some(isPhoneJid);
  let metadataCache;
  let senderParticipant;
  let fromOwner = Boolean(data.owner && senderIdentities.some((identity) => identitiesMatch(identity, data.owner)));
  const loadSenderMetadata = async () => {
    if (!isGroup) return null;
    if (metadataCache === undefined) metadataCache = await getGroupMetadataSafe(jid, activeSock);
    senderParticipant ||= participantForIdentities(metadataCache, senderIdentities);
    const canonical = canonicalParticipantIdentity(senderParticipant, senderJid);
    if (senderParticipant && [senderParticipant.jid, senderParticipant.phoneNumber, senderParticipant.pn].some(isPhoneJid)) {
      senderPhoneVerified = true;
    }
    if (canonical) {
      senderJid = canonical;
      if (data.owner && identitiesMatch(canonical, data.owner)) fromOwner = true;
    }
    return metadataCache;
  };

  if (isGroup && (cmd.startsWith("/") || isAllowedGroup || !isLegacy)) {
    await loadSenderMetadata();
    senderTag = phoneIdentity(senderJid);
  }

  // ==========================================
  // JIKA MODE LEGACY: 100% JALUR ASLI BOT (NOL DB TASK / INBOX EVENT)
  // ==========================================
  if (isLegacy) {
    return runLegacyMessageFlow({
      m,
      jid,
      isGroup,
      isAllowedGroup,
      text,
      cmd,
      senderJid,
      senderTag,
      senderIdentities,
      senderPhoneVerified,
      fromOwner,
      loadSenderMetadata,
      earlyMedia,
      metadataCache,
      senderParticipant,
      activeSock,
    });
  }

  // ==========================================
  // MODE SHADOW & AGENT (AUTONOMOUS TASK RUNTIME)
  // ==========================================
  // 1. ProcessLock guard: jika lock tidak dipegang, fail closed (no-op, nol DB write)
  if (!currentLifecycle.lockHeld) {
    return { status: "lock_not_held", handled: false };
  }

  const inboxManager = currentLifecycle.getInboxManager();
  if (!inboxManager) {
    return { status: "inbox_unavailable", handled: false };
  }

  // 2. Hubungkan /clear dan /reset ke context epoch bump
  if (cmd === "/clear" || cmd === "/reset") {
    const vetoCandidates = [...senderIdentities, senderJid];
    const hasVeto = groupVetoUsers(jid).some((allowed) => vetoCandidates.some((identity) => identitiesMatch(allowed, identity)));
    const metadata = fromOwner || hasVeto ? metadataCache : await loadSenderMetadata();
    const fromGroupAdmin = metadata
      ? Boolean(senderParticipant?.admin === "admin" || senderParticipant?.admin === "superadmin" || isAdminParticipant(metadata, senderJid))
      : false;

    if (!fromOwner && !hasVeto && !fromGroupAdmin) {
      if (!currentLifecycle.isShadow() && activeSock) {
        await denyCommand({ sock: activeSock, jid, isGroup, key: m.key, senderId: senderJid, phoneVerified: senderPhoneVerified, text: "❌ Hanya owner, admin grup, atau anggota dengan akses veto yang bisa mengelola memori Grad." });
      }
      return { status: "unauthorized_epoch_bump", handled: true };
    }

    const newEpoch = await currentLifecycle.bumpChatEpoch(jid, { reason: cmd.slice(1) });
    if (currentLifecycle.isShadow()) {
      return { status: "shadow_epoch_bumped", epoch: newEpoch, handled: true };
    }

    if (cmd === "/clear") {
      groupAgent.clearConversation(jid);
      if (activeSock) {
        await activeSock.sendMessage(jid, { text: "Percakapan aktif sudah dibersihkan. Memori dan laci percakapan tetap disimpan (/reset untuk menghapus semuanya)." });
      }
    } else {
      groupAgent.resetGroupContext(jid);
      if (activeSock) {
        await activeSock.sendMessage(jid, { text: "Konteks percakapan, seluruh memori, dan laci percakapan Grad untuk grup ini sudah dihapus." });
      }
    }
    return { status: "epoch_bumped", epoch: newEpoch, handled: true };
  }

  // 3. Evaluasi apakah pesan dialamatkan ke bot
  const contextInfo = getContextInfo(m);
  const mentioned = (contextInfo.mentionedJid || []).map(normalizeJid);
  const metadataMention = Boolean(botIdentities().some((id) => mentioned.includes(id)));
  const nameMention = groupAgent.textMentionsBotName(text);
  const explicitMention = metadataMention || nameMention;
  const replyToBot = isReplyToBot(contextInfo);
  const isDirectTaskCommand = /^[!/]task\b/i.test(text);

  const addressedToBot = !isGroup || explicitMention || replyToBot || isDirectTaskCommand;

  // Jika pesan di grup dan TIDAK dialamatkan ke bot: jangan buat task!
  if (isGroup && !addressedToBot) {
    return { status: "ignored_non_addressed_group", handled: false };
  }

  // 4. Raw LID fail-closed guard
  const isRawLid = senderJid.includes("@lid") || senderJid.endsWith(".lid") || (!senderPhoneVerified && String(m.key?.participant || "").includes("@lid"));
  if (isRawLid) {
    console.warn(`[RUNTIME] Raw WhatsApp LID ditolak fail-closed (${senderJid})`);
    return { status: "rejected_raw_lid", handled: false };
  }

  if (isGroup && !isAllowedGroup) {
    return { status: "rejected_group_not_allowed", handled: false };
  }
  if (!isGroup && !memoryStore.canDirectMessage(senderJid)) {
    return { status: "rejected_dm_not_whitelisted", handled: false };
  }

  // 5. Tidak ada lagi router regex: semua pesan masuk jalur yang sama, dan Jev +
  //    agent loop yang memutuskan apakah itu tugas (Plan v2 M1).
  if (currentLifecycle.isShadow()) {
    return { status: "shadow_casual_message_ignored", handled: true };
  }
  return runLegacyMessageFlow({
    m,
    jid,
    isGroup,
    isAllowedGroup,
    text,
    cmd,
    senderJid,
    senderTag,
    senderIdentities,
    senderPhoneVerified,
    fromOwner,
    loadSenderMetadata,
    earlyMedia,
    metadataCache,
    senderParticipant,
    activeSock,
  });
}

async function handleMessage(m, options = {}) {
  return dispatchInboundMessage(m, options);
}

module.exports = {
  handleMessage,
  dispatchInboundMessage,
  handleCodeInput,
  startBot,
  initReadline,
  getPendingVerify: () => pendingVerify,
  getSenderNumber,
  phoneIdentity,
  setPendingVerify: (v) => { pendingVerify = v; },
  getData: () => data,
  setData: (d) => { data = normalizeDataShape(d); saveData(); },
  isReplyToBot,
  botIdentities,
  collectMediaStream,
  classifyAiMedia,
  mediaFileLength,
  unwrapMediaWrappers,
  addMediaMotion,
  getStoredMessage,
  rememberSentMessage,
  rememberDmRoute,
  routeDmJid,
  stickerHistoryText,
  videoHistoryText,
  resetData: () => { data = { owner: null, allowedGroups: [], vetoAccess: {} }; groupMetadataCache.clear(); saveData(); },
  setSock: (s) => { sock = s; groupMetadataCache.clear(); },
  games,
  setReboot: (fn) => { rebootFn = fn; },
  setRebootDelay: (ms) => { rebootDelay = ms; },
  realReboot,
  groupAgent,
  directAgent,
  memoryStore,
  scheduler,
  initRuntime,
  shutdownRuntime,
  getGlobalLifecycle,
  initGlobalLifecycle,
};

if (require.main === module) {
  console.log("[*] Memulai WA Ping-Pong Bot (Baileys)...");
  console.log(groupAgent.isConfigured()
    ? `[AI] Aktif: ${groupAgent.config().jevModel} -> ${groupAgent.config().chatModel}`
    : "[AI] Nonaktif: ganti OPENROUTER_API_KEY di file .env");
  initReadline();
  process.on("SIGINT", async () => {
    await shutdownRuntime();
    process.exit(0);
  });
  process.on("SIGTERM", async () => {
    await shutdownRuntime();
    process.exit(0);
  });
  startBot();
  // Dashboard owner lokal (127.0.0.1:7777). Gagal start tidak menghentikan bot.
  require("./ai/dashboard/server").startDashboard({
    startedAt,
    isConnected: () => connectionOpen,
    botUser: () => sock?.user?.id || null,
    getData: () => data,
    groupSubject: async (groupId) => (await getGroupMetadataSafe(groupId))?.subject || null,
  });
}
