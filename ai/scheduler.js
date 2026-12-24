const fs = require("fs");
const path = require("path");
const memoryStore = require("./memory-store");
const humanize = require("./humanize");
const engineConfig = require("./runtime/engine-config");
const { getGlobalLifecycle } = require("./runtime/lifecycle");

function getJobsFile() {
  return path.resolve(process.env.AGENT_JOBS_FILE || "./agent-jobs.json");
}

const MINUTE = 60_000;
const HOUR = 3_600_000;

// ==========================================
// LEGACY SCHEDULER IMPLEMENTATION
// ==========================================

let lastLoadedFile = null;
let store = { jobs: [] };
let timer = null;
let activeSock = null;
let sequence = 0;
let emergencyPaused = false;

function loadLegacy() {
  const filePath = getJobsFile();
  if (!fs.existsSync(filePath)) return { jobs: [] };
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, "utf8"));
    return { jobs: Array.isArray(raw.jobs) ? raw.jobs : [] };
  } catch (error) {
    console.warn("[AGENT] File jadwal tidak dapat dibaca, memakai kosong:", error.message);
    return { jobs: [] };
  }
}

function getStore() {
  const currentFile = getJobsFile();
  if (currentFile !== lastLoadedFile) {
    store = loadLegacy();
    lastLoadedFile = currentFile;
  }
  return store;
}

function saveLegacy() {
  if (!engineConfig.canScheduleProductionJobs() || engineConfig.isShadow()) {
    // Mode shadow dilarang menulis ke agent-jobs.json produksi!
    return;
  }
  const filePath = getJobsFile();
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const temp = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(getStore(), null, 2), { mode: 0o600 });
  try {
    fs.renameSync(temp, filePath);
  } catch (err) {
    if (err.code === "EPERM" || err.code === "EBUSY" || err.code === "EACCES") {
      try {
        fs.renameSync(temp, filePath);
      } catch (retryErr) {
        try { fs.unlinkSync(temp); } catch {}
        throw retryErr;
      }
    } else {
      try { fs.unlinkSync(temp); } catch {}
      throw err;
    }
  }
  try {
    fs.chmodSync(filePath, 0o600);
  } catch {}
}

function envNumber(name, fallback) {
  const value = Number(process.env[name]);
  return Number.isFinite(value) ? value : fallback;
}

function agentConfig() {
  const savedEnabled = memoryStore.getAgentSettings().enabled;
  return {
    enabled: typeof savedEnabled === "boolean"
      ? savedEnabled
      : String(process.env.AI_AGENT_ENABLED ?? "true") !== "false",
    proactive: String(process.env.AI_AGENT_PROACTIVE ?? "true") !== "false",
    tickMs: Math.max(1_000, envNumber("AI_AGENT_TICK_MS", 60_000)),
    dailyLimit: Math.max(0, envNumber("AI_AGENT_DAILY_PROACTIVE_LIMIT", 5)),
    personCooldownMs: Math.max(0, envNumber("AI_AGENT_PERSON_COOLDOWN_HOURS", 20)) * HOUR,
    activeDays: Math.max(1, envNumber("AI_AGENT_ACTIVE_DAYS", 7)),
  };
}

function phoneJid(phone) {
  return `${memoryStore.normalizePhone(phone)}@s.whatsapp.net`;
}

function nextLegacyId() {
  sequence += 1;
  return `job-${Date.now().toString(36)}-${sequence}`;
}

function legacyScheduleJob({ type, fire_at, payload = {} } = {}) {
  if (engineConfig.isShadow() || !engineConfig.canScheduleProductionJobs()) {
    throw new Error("Mode shadow dilarang menjadwalkan job legacy produksi");
  }
  if (!type || !Number.isFinite(Number(fire_at))) return null;
  const s = getStore();
  const job = {
    id: nextLegacyId(),
    type,
    fire_at: Number(fire_at),
    payload,
    created_at: Date.now(),
    attempts: 0,
  };
  s.jobs.push(job);
  saveLegacy();
  return job;
}

function legacyCancelJob(id) {
  const s = getStore();
  const before = s.jobs.length;
  s.jobs = s.jobs.filter((job) => job.id !== id);
  if (s.jobs.length !== before) saveLegacy();
  return before !== s.jobs.length;
}

function legacyListJobs() {
  return [...getStore().jobs].sort((a, b) => a.fire_at - b.fire_at);
}

function legacyClearJobs() {
  const s = getStore();
  s.jobs = [];
  saveLegacy();
}

function todayProactiveCount(at = Date.now()) {
  const day = memoryStore.witDay(at);
  return memoryStore.listPeople()
    .filter((person) => person.dm?.proactive_day === day)
    .reduce((total, person) => total + (person.dm?.proactive_count || 0), 0);
}

function canProactivelyMessage(phone, at = Date.now(), cfg = agentConfig()) {
  const key = memoryStore.normalizePhone(phone);
  if (!cfg.enabled || !cfg.proactive) return false;
  if (!memoryStore.canDirectMessage(key)) return false;
  if (humanize.isQuietHours(at)) return false;
  const dm = memoryStore.getDmMemory(key);
  if (dm.opt_out || dm.proactive_consent !== true) return false;
  if (Number.isFinite(dm.last_user_dm_at) && at >= dm.last_user_dm_at && at - dm.last_user_dm_at < HOUR) return false;
  if (dm.last_proactive_at && at - dm.last_proactive_at < cfg.personCooldownMs) return false;
  if (todayProactiveCount(at) >= cfg.dailyLimit) return false;
  return true;
}

function isRecentlyActive(phone, at = Date.now(), cfg = agentConfig()) {
  const person = memoryStore.getPerson(phone);
  if (!person?.last_seen_wit) return false;
  const parsed = Date.parse(String(person.last_seen_wit).replace(" WIT", "Z"));
  if (!Number.isFinite(parsed)) return false;
  const seenAt = parsed - 9 * HOUR;
  return at - seenAt <= cfg.activeDays * 24 * HOUR;
}

async function sendDirect(sock, phone, text, { proactive = false, at = Date.now() } = {}) {
  const key = memoryStore.normalizePhone(phone);
  const jid = phoneJid(key);
  try {
    await sock?.sendPresenceUpdate?.("composing", jid);
  } catch {}
  await humanize.sleep(humanize.replyDelayMs(text, { min: 300, max: 1_200 }));
  await sock.sendMessage(jid, { text });
  try {
    await sock?.sendPresenceUpdate?.("paused", jid);
  } catch {}
  memoryStore.noteBotDm(key, { at, proactive });
  return { jid, text };
}

// Tugas terjadwal (M3) menjalankan agent loop; runner dipasang group-agent
// supaya scheduler tidak bergantung langsung pada modul AI.
let chatTaskRunner = null;
function setChatTaskRunner(fn) {
  chatTaskRunner = typeof fn === "function" ? fn : null;
}

// Konteks untuk pre-flight (riwayat terbaru + memori chat + loop aktif), dipasang
// group-agent supaya scheduler tidak bergantung langsung pada modul AI.
let preflightContextProvider = null;
function setPreflightContext(fn) {
  const previous = preflightContextProvider;
  preflightContextProvider = typeof fn === "function" ? fn : null;
  return previous;
}

const BUSY_WAIT_MAX_MS = 15 * MINUTE;
const MAX_DEFERRALS = 2;

// Tandai kejadian ini sudah terkirim (disimpan segera) supaya crash setelah kirim
// tidak membuat pengingat yang sama terkirim dua kali saat job diklaim ulang.
function markFired(jobId, fireAt) {
  const job = getStore().jobs.find((item) => item.id === jobId);
  if (!job) return;
  job.payload = { ...(job.payload || {}), sent_for: fireAt };
  saveLegacy();
}

/**
 * Pre-flight (owner 27 Nov): sebelum jadwal dikirim, perencana melihat situasi chat.
 * null = kirim seperti biasa (perencana mati/gagal → perilaku lama, pengingat tidak hilang).
 */
async function preflightVerdict(job, at) {
  const planner = require("./agent/planner");
  if (!planner.config().enabled) return null;
  const { chatId, isDm } = job.payload || {};
  let ctx = {};
  try {
    ctx = preflightContextProvider ? (await preflightContextProvider({ chatId, isDm, since: job.created_at })) || {} : {};
  } catch {}
  if (ctx.busy && (job.payload?.busy_wait_ms || 0) < BUSY_WAIT_MAX_MS) return { keputusan: "sibuk" };
  return planner.preflight({ at, job, contextLines: ctx.lines || [], memory: ctx.memory || "" });
}

function recordPreflight(job, verdict) {
  try {
    require("./observability/activity").record("job", { id: job.id, action: `preflight:${verdict.keputusan}`, reason: String(verdict.alasan || "").slice(0, 200) });
  } catch {}
  console.log(`[JADWAL] ${job.id} preflight=${verdict.keputusan}${verdict.alasan ? ` alasan=${String(verdict.alasan).slice(0, 160)}` : ""}`);
}

async function runChatJob(job, { sock, at }) {
  const { chatId, isDm, text } = job.payload || {};
  if (!chatId) return { ...job, status: "invalid" };
  const features = require("./features");
  if (!features.isEnabled(chatId, "reminder")) return { ...job, status: "feature_off" };
  if (isDm) {
    const phone = memoryStore.normalizePhone(chatId);
    if (!memoryStore.canDirectMessage(phone)) return { ...job, status: "blocked" };
  }
  if (job.payload?.sent_for === job.fire_at) return { ...job, status: "already_sent" };

  const verdict = await preflightVerdict(job, at);
  if (verdict) recordPreflight(job, verdict);
  const decision = verdict?.keputusan || "kirim";
  if (decision === "sibuk") {
    return { ...job, status: "busy", reschedule_at: at + 2 * MINUTE, payload_patch: { busy_wait_ms: (job.payload?.busy_wait_ms || 0) + 2 * MINUTE } };
  }
  if (decision === "tunda" && (job.payload?.deferrals || 0) < MAX_DEFERRALS) {
    return { ...job, status: "deferred", reschedule_at: at + verdict.tundaMenit * MINUTE, payload_patch: { deferrals: (job.payload?.deferrals || 0) + 1 }, reason: verdict.alasan };
  }
  if (decision === "batal") return { ...job, status: "cancelled", cancel: true, reason: verdict.alasan };
  if (decision === "diam") return { ...job, status: "skipped", reason: verdict.alasan };

  const groupAgent = require("./group-agent");
  const historyKey = isDm ? `dm:${memoryStore.normalizePhone(chatId)}` : chatId;
  if (decision === "tanya" && verdict.teks) {
    const sent = await groupAgent.sendTagged(sock, chatId, verdict.teks);
    markFired(job.id, job.fire_at);
    groupAgent.remember(historyKey, { sender: groupAgent.config().botName, senderId: "BOT", text: verdict.teks, isBot: true, messageKey: sent?.key, messageRef: sent });
    return { ...job, status: "asked", reason: verdict.alasan };
  }
  // Penanda ⏰ ditambahkan kode; perencana kadang ikut menuliskannya.
  const adjusted = decision === "sesuaikan" && verdict.teks ? verdict.teks.replace(/^(?:⏰\s*)+/u, "").trim() || null : null;
  if (job.type === "chat_task") {
    if (!chatTaskRunner) throw new Error("chat_task_runner_unavailable");
    const result = await chatTaskRunner({ sock, chatId, isDm, prompt: adjusted || text, at });
    if (result?.sent) markFired(job.id, job.fire_at);
    return { ...job, status: result?.sent ? "sent" : "empty" };
  }
  const message = `⏰ ${adjusted || text}`;
  const sent = await groupAgent.sendTagged(sock, chatId, message);
  markFired(job.id, job.fire_at);
  groupAgent.remember(historyKey, {
    sender: groupAgent.config().botName, senderId: "BOT", text: message, isBot: true, messageKey: sent?.key, messageRef: sent,
  });
  return { ...job, status: adjusted ? "adjusted" : "sent" };
}

async function legacyRunJob(job, { sock, at = Date.now() } = {}) {
  if (job.type === "chat_reminder" || job.type === "chat_task") return runChatJob(job, { sock, at });
  const cfg = agentConfig();
  const phone = memoryStore.normalizePhone(job.payload?.phone);
  if (!phone) return { ...job, status: "invalid" };

  if (job.type === "reminder" || job.type === "follow_up") {
    if (!memoryStore.canDirectMessage(phone)) return { ...job, status: "blocked" };
    if (memoryStore.getDmMemory(phone).opt_out) return { ...job, status: "opt_out" };
    await sendDirect(sock, phone, job.payload?.text || "Mengingatkan sesuai permintaanmu ya.", { proactive: false, at });
    return { ...job, status: "sent" };
  }

  if (job.type === "proactive_checkin") {
    if (!canProactivelyMessage(phone, at, cfg)) return { ...job, status: "blocked" };
    const directAgent = require("./direct-agent");
    const text = await directAgent.generateProactive(phone, { reason: job.payload?.reason || "menyapa dan menanyakan kabar" });
    if (!text) return { ...job, status: "empty" };
    await sendDirect(sock, phone, text, { proactive: true, at });
    return { ...job, status: "sent", text };
  }

  return { ...job, status: "unknown_type" };
}

// Reminder diminta pengguna, jadi tetap dikirim walau agen dimatikan owner.
const USER_REQUESTED_TYPES = new Set(["reminder", "chat_reminder", "chat_task"]);
const MAX_JOB_ATTEMPTS = 5;
// Token proses ini. Klaim dengan token lain berasal dari proses yang sudah mati
// (crash/restart di tengah pengiriman), jadi job itu boleh diklaim ulang.
const RUN_TOKEN = `${process.pid}-${Date.now().toString(36)}`;
let dueJobsQueue = Promise.resolve();

function isClaimedByLiveRun(job) {
  return Boolean(job.claimed_at) && job.claimed_by === RUN_TOKEN;
}

// Job diklaim (ditandai + disimpan) sebelum dijalankan dan baru dihapus setelah
// selesai, supaya crash di tengah pengiriman tidak menghilangkan reminder.
// Konsekuensinya at-least-once: crash tepat setelah terkirim bisa mengirim ulang.
async function legacyRunDueJobsOnce({ sock, at }) {
  if (emergencyPaused) return [];
  const cfg = agentConfig();
  const s = getStore();
  const due = s.jobs.filter((job) => job.fire_at <= at
    && !isClaimedByLiveRun(job)
    && (cfg.enabled || USER_REQUESTED_TYPES.has(job.type)));
  if (!due.length) return [];
  for (const job of due) {
    job.claimed_at = at;
    job.claimed_by = RUN_TOKEN;
    job.attempts = (job.attempts || 0) + 1;
  }
  saveLegacy();

  const results = [];
  for (const job of due) {
    const { claimed_at, claimed_by, ...clean } = job;
    try {
      const result = await legacyRunJob(clean, { sock, at });
      results.push(result);
      // Pre-flight: tunda/sibuk = job yang sama dijalankan lagi nanti; batal = hapus
      // (termasuk jadwal berulang).
      if (Number.isFinite(result?.reschedule_at)) {
        delete job.claimed_at;
        delete job.claimed_by;
        job.fire_at = result.reschedule_at;
        job.attempts = 0;
        job.payload = { ...(job.payload || {}), ...(result.payload_patch || {}) };
        saveLegacy();
        continue;
      }
      if (result?.cancel) {
        s.jobs = s.jobs.filter((item) => item.id !== job.id);
        saveLegacy();
        continue;
      }
      // Jadwal berulang (M3) maju ke kejadian berikutnya, bukan dihapus.
      const next = clean.payload?.recurrence ? require("./agent/schedules").nextOccurrence(clean.payload.recurrence, Math.max(at, clean.fire_at)) : null;
      if (next) {
        // Kejadian baru: hitungan tunda/tunggu dan tanda terkirim mulai dari nol.
        const { deferrals, busy_wait_ms, sent_for, ...payload } = job.payload || {};
        job.payload = payload;
        delete job.claimed_at;
        delete job.claimed_by;
        job.fire_at = next;
        job.attempts = 0;
      } else {
        s.jobs = s.jobs.filter((item) => item.id !== job.id);
      }
    } catch (error) {
      console.error(`[AGENT] Job ${job.type} gagal (percobaan ${job.attempts}):`, error.response?.data?.error?.message || error.message);
      results.push({ ...clean, status: "error" });
      if (job.attempts >= MAX_JOB_ATTEMPTS) {
        s.jobs = s.jobs.filter((item) => item.id !== job.id);
      } else {
        delete job.claimed_at;
        delete job.claimed_by;
        job.fire_at = at + Math.min(60, 2 ** (job.attempts - 1)) * MINUTE;
      }
    }
    saveLegacy();
  }
  return results;
}

function legacyRunDueJobs({ sock = activeSock, at = Date.now() } = {}) {
  // Tick yang tumpang tindih diantrikan agar job yang sama tidak jalan dua kali.
  const run = dueJobsQueue.catch(() => {}).then(() => legacyRunDueJobsOnce({ sock, at }));
  dueJobsQueue = run;
  return run;
}

function legacyMaybeScheduleProactive({ at = Date.now() } = {}) {
  if (emergencyPaused) return null;
  const cfg = agentConfig();
  if (!cfg.enabled || !cfg.proactive) return null;
  if (humanize.isQuietHours(at)) return null;
  if (todayProactiveCount(at) >= cfg.dailyLimit) return null;
  const s = getStore();
  if (s.jobs.some((job) => job.type === "proactive_checkin")) return null;

  const candidate = memoryStore.listPeople()
    .filter((person) => canProactivelyMessage(person.phone, at, cfg))
    .filter((person) => isRecentlyActive(person.phone, at, cfg))
    .sort((a, b) => (a.dm?.last_proactive_at || 0) - (b.dm?.last_proactive_at || 0))[0];
  if (!candidate) return null;

  return legacyScheduleJob({
    type: "proactive_checkin",
    fire_at: at + 1 * MINUTE + Math.floor(Math.random() * 5 * MINUTE),
    payload: { phone: candidate.phone, reason: "menyapa dan menanyakan kabar" },
  });
}

async function legacyTick({ sock = activeSock, at = Date.now() } = {}) {
  const results = await legacyRunDueJobs({ sock, at });
  legacyMaybeScheduleProactive({ at });
  return results;
}

// Timer selalu jalan (juga saat agen off) karena reminder pengguna tetap dikirim;
// gerbang enabled diterapkan per job di legacyRunDueJobsOnce.
function legacyStart({ sock } = {}) {
  legacyStop();
  if (sock) activeSock = sock;
  const runTick = () => {
    legacyTick({ sock: activeSock }).catch((error) => console.error("[AGENT] Tick gagal:", error.message));
  };
  timer = setInterval(runTick, agentConfig().tickMs);
  if (typeof timer.unref === "function") timer.unref();
  // Reminder yang jatuh tempo saat bot mati langsung dikirim begitu tersambung.
  if (activeSock) setImmediate(runTick);
  return timer;
}

function legacyStop() {
  if (timer) clearInterval(timer);
  timer = null;
}

function legacyStatus(at = Date.now()) {
  const cfg = agentConfig();
  return {
    enabled: cfg.enabled,
    proactive: cfg.proactive,
    emergencyPaused,
    jobs: legacyListJobs().length,
    nextJobs: legacyListJobs().slice(0, 5),
    proactiveToday: todayProactiveCount(at),
    dailyLimit: cfg.dailyLimit,
    quiet: humanize.isQuietHours(at),
    running: Boolean(timer),
  };
}

// ==========================================
// DURABLE RESOLUTION (FOR SHADOW & AGENT)
// ==========================================

let activeDurableScheduler = null;

function setDurableScheduler(ds) {
  activeDurableScheduler = ds;
  return activeDurableScheduler;
}

function getDurableScheduler() {
  const lifecycle = getGlobalLifecycle();
  if (lifecycle && lifecycle.started && lifecycle.lockHeld && lifecycle.durableScheduler) {
    return lifecycle.durableScheduler;
  }
  return null;
}

function resolveDurableScheduler() {
  const lifecycle = getGlobalLifecycle();
  if (!lifecycle) {
    throw new Error("DURABLE_SCHEDULER_UNAVAILABLE: Lifecycle durable runtime belum diinisialisasi");
  }
  if (!lifecycle.lockHeld || !lifecycle.durableScheduler) {
    throw new Error("DURABLE_SCHEDULER_LOCK_FAILED: Lifecycle durable runtime gagal memegang process lock");
  }
  if (!lifecycle.started) {
    throw new Error("DURABLE_SCHEDULER_UNAVAILABLE: Lifecycle durable runtime belum dijalankan");
  }
  return lifecycle.durableScheduler;
}

// ==========================================
// UNIFIED ADAPTER EXPORTS
// ==========================================

function scheduleJob(opts) {
  if (engineConfig.isLegacy()) {
    return legacyScheduleJob(opts);
  }
  try {
    const ds = resolveDurableScheduler();
    return ds.scheduleJob(opts);
  } catch (err) {
    return Promise.reject(err);
  }
}

function cancelJob(id) {
  if (engineConfig.isLegacy()) {
    return legacyCancelJob(id);
  }
  try {
    const ds = resolveDurableScheduler();
    return ds.cancelJob(id);
  } catch (err) {
    return Promise.reject(err);
  }
}

function clearJobs() {
  if (engineConfig.isLegacy()) {
    return legacyClearJobs();
  }
  try {
    const ds = resolveDurableScheduler();
    return ds.clearJobs();
  } catch (err) {
    return Promise.reject(err);
  }
}

function listJobs(opts) {
  if (engineConfig.isLegacy()) {
    return legacyListJobs();
  }
  try {
    const ds = resolveDurableScheduler();
    return ds.listJobs(opts);
  } catch (err) {
    return Promise.reject(err);
  }
}

function status(at = Date.now()) {
  if (engineConfig.isLegacy()) {
    return legacyStatus(at);
  }
  try {
    const ds = resolveDurableScheduler();
    return ds.status(at);
  } catch (err) {
    return Promise.reject(err);
  }
}

function start({ sock } = {}) {
  if (engineConfig.isLegacy()) {
    return legacyStart({ sock });
  }
  const ds = resolveDurableScheduler();
  return ds.start({ sock });
}

function stop() {
  if (engineConfig.isLegacy()) {
    return legacyStop();
  }
  const ds = getDurableScheduler();
  if (ds) return ds.stop();
}

function setEnabled(value) {
  if (engineConfig.isShadow()) {
    throw new Error("Mode shadow dilarang memanggil API yang menulis memoryStore atau pengaturan agen produksi");
  }
  memoryStore.setAgentSettings({ enabled: Boolean(value) });
  if (engineConfig.isLegacy()) {
    return agentConfig().enabled;
  }
  const ds = getDurableScheduler();
  if (ds) ds.setEnabled(value);
  return agentConfig().enabled;
}

function setEmergencyPaused(value) {
  emergencyPaused = Boolean(value);
  if (!engineConfig.isLegacy()) {
    const ds = getDurableScheduler();
    if (ds) ds.setEmergencyPaused(value);
  }
  return emergencyPaused;
}

function isEmergencyPaused() {
  if (engineConfig.isLegacy()) {
    return emergencyPaused;
  }
  const ds = getDurableScheduler();
  return ds ? ds.isEmergencyPaused() : emergencyPaused;
}

function runDueJobs(opts) {
  if (engineConfig.isLegacy()) {
    return legacyRunDueJobs(opts);
  }
  try {
    const ds = resolveDurableScheduler();
    return ds.runDueJobs(opts);
  } catch (err) {
    return Promise.reject(err);
  }
}

function runJob(job, opts) {
  if (engineConfig.isLegacy()) {
    return legacyRunJob(job, opts);
  }
  try {
    const ds = resolveDurableScheduler();
    return ds.runJob(job, opts);
  } catch (err) {
    return Promise.reject(err);
  }
}

function maybeScheduleProactive(opts) {
  if (engineConfig.isLegacy()) {
    return legacyMaybeScheduleProactive(opts);
  }
  try {
    const ds = resolveDurableScheduler();
    return ds.maybeScheduleProactive(opts);
  } catch (err) {
    return Promise.reject(err);
  }
}

function tick(opts) {
  if (engineConfig.isLegacy()) {
    return legacyTick(opts);
  }
  try {
    const ds = resolveDurableScheduler();
    return ds.tick(opts);
  } catch (err) {
    return Promise.reject(err);
  }
}

module.exports = {
  agentConfig,
  setChatTaskRunner,
  setPreflightContext,
  canProactivelyMessage,
  cancelJob,
  clearJobs,
  isRecentlyActive,
  listJobs,
  maybeScheduleProactive,
  phoneJid,
  runDueJobs,
  runJob,
  scheduleJob,
  setEnabled,
  setEmergencyPaused,
  isEmergencyPaused,
  start,
  status,
  stop,
  tick,
  todayProactiveCount,
  get JOBS_FILE() {
    return getJobsFile();
  },
  getJobsFile,
  setDurableScheduler,
  getDurableScheduler,
};
