// Pesan menggantung (owner 27 Nov 2026): seseorang minta pendapat/saran/bertanya ke grup,
// tapi tidak ada yang menanggapi. Grad menanggapi "sesegera tapi bukan langsung", seperti
// teman yang baru buka chat, dan hanya bila bisa menambah sesuatu yang nyata.
//
// Waktu tunggu mengikuti "suhu" grup, bukan angka tetap. Data ekspor 3 grup (27 Nov):
// balasan manusia untuk pertanyaan datang p80 2–3 mnt saat grup panas, 5–11 mnt hangat,
// 4–32 mnt dingin; rentetan pesan member X dibalas 50% ≤5 mnt, 58% ≤30 mnt, 67% ≤3 jam
// (menunggu >10 mnt hampir tidak menambah peluang manusia membalas). member X hampir
// tidak pernah memakai "?" (30 dari ±5.000 pesan), jadi kode hanya menyaring kasar;
// perencana (DeepSeek) yang menilai apakah pesannya mengundang tanggapan.
//
// Mode AGENT_DANGLING_MODE: "shadow" (default; hanya dicatat untuk direview owner di
// dashboard), "live" (dikirim lewat agent loop), "off". Arah aman: ragu → diam.
const fs = require("node:fs");
const path = require("node:path");
const humanize = require("../humanize");
const activity = require("../observability/activity");

const MINUTE = 60_000;

function envNumber(name, fallback) {
  const raw = String(process.env[name] ?? "").trim();
  const value = raw === "" ? NaN : Number(raw);
  return Number.isFinite(value) ? value : fallback;
}

function danglingConfig() {
  const mode = String(process.env.AGENT_DANGLING_MODE || "shadow").trim().toLowerCase();
  return {
    mode: ["off", "shadow", "live"].includes(mode) ? mode : "shadow",
    waitMs: {
      panas: Math.max(1, envNumber("AGENT_DANGLING_WAIT_HOT_MIN", 5)) * MINUTE,
      hangat: Math.max(1, envNumber("AGENT_DANGLING_WAIT_WARM_MIN", 10)) * MINUTE,
      dingin: Math.max(1, envNumber("AGENT_DANGLING_WAIT_COLD_MIN", 20)) * MINUTE,
    },
    // Rentetan dianggap selesai setelah pengirim berhenti selama ini (jangan memotong cerita).
    settleMs: Math.max(0, envNumber("AGENT_DANGLING_SETTLE_MIN", 3)) * MINUTE,
    burstGapMs: 10 * MINUTE,
    heatWindowMs: 30 * MINUTE,
    // Lewat dari ini topiknya basi: tidak ditanggapi sama sekali.
    maxAgeMs: Math.max(10, envNumber("AGENT_DANGLING_MAX_AGE_MIN", 180)) * MINUTE,
    perPersonDaily: Math.max(0, envNumber("AGENT_DANGLING_PER_PERSON_DAILY", 1)),
    perGroupDaily: Math.max(0, envNumber("AGENT_DANGLING_PER_GROUP_DAILY", 2)),
    // Grad baru saja menanggapi orang ini → jangan jadi "pendengar tetap"-nya.
    recentReplyMs: Math.max(0, envNumber("AGENT_DANGLING_RECENT_REPLY_MIN", 120)) * MINUTE,
    minChars: Math.max(1, envNumber("AGENT_DANGLING_MIN_CHARS", 25)),
    busyRetryMs: 2 * MINUTE,
  };
}

// Suhu = jumlah pesan (siapa pun) dalam 30 menit sebelum rentetan dimulai.
function heatLevel(count) {
  if (count <= 2) return "dingin";
  if (count <= 12) return "hangat";
  return "panas";
}

function logFile() {
  return path.resolve(process.env.DANGLING_LOG_FILE || "./data/dangling-log.jsonl");
}

// chatId -> { log: [line], candidates: Map<senderId, candidate> }
const chats = new Map();
let contextProvider = null; // (chatId) => { memory, busy, lewd, muted, featureOn }
let deliver = null; // async ({ chatId, candidate, verdict }) => { sent, text }
let sequence = 0;
let quotaCache = null; // { day, group: Map, person: Map }

function setContextProvider(fn) { contextProvider = fn; }
function setDeliver(fn) { deliver = fn; }

function chatState(chatId) {
  if (!chats.has(chatId)) chats.set(chatId, { log: [], candidates: new Map() });
  return chats.get(chatId);
}

function lineText(line) {
  const stamp = humanize.witParts(line.at);
  const pad = (n) => String(n).padStart(2, "0");
  const quote = line.quoted ? ` (membalas: "${line.quoted}")` : "";
  return `[${pad(stamp.hour)}:${pad(stamp.minute)}] ${line.isBot ? `${line.sender} (kamu)` : line.sender}: ${line.text}${quote}`;
}

function pushLog(state, line, cfg) {
  state.log.push(line);
  const cutoff = line.at - cfg.maxAgeMs - cfg.heatWindowMs;
  while (state.log.length > 200 || (state.log.length && state.log[0].at < cutoff)) state.log.shift();
}

function clearCandidate(state, senderId) {
  const candidate = state.candidates.get(senderId);
  if (candidate?.timer) clearTimeout(candidate.timer);
  state.candidates.delete(senderId);
}

function schedule(chatId, candidate, cfg, delayMs = null) {
  if (candidate.timer) clearTimeout(candidate.timer);
  const wait = Math.max(cfg.settleMs, cfg.waitMs[candidate.level]);
  const delay = delayMs ?? Math.max(0, candidate.lastAt + wait - Date.now());
  candidate.dueAt = Date.now() + delay;
  candidate.timer = setTimeout(() => {
    evaluate(chatId, candidate.senderId).catch((error) => console.error("[MENGGANTUNG] evaluasi gagal:", error.message));
  }, delay);
  candidate.timer.unref?.();
}

// Pesan yang jelas menanggapi kandidat: mengutip pesannya atau men-tag pengirimnya.
function addresses(line, candidate) {
  if (line.quoted && candidate.lines.some((item) => item.text.includes(line.quoted.slice(0, 40)) || line.quoted.includes(item.text.slice(0, 40)))) return true;
  const first = String(candidate.sender || "").split(/\s+/)[0];
  return Boolean(first) && new RegExp(`@${first.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i").test(line.text);
}

function eligibleOpener(line, cfg) {
  if (line.isBot || line.addressedBot) return false;
  const text = line.text.trim();
  if (!text || text.startsWith("/")) return false;
  return text.length >= cfg.minChars || text.includes("?");
}

/**
 * Setiap pesan grup (manusia & Grad) lewat sini.
 * @param {string} chatId
 * @param {{ at?: number, sender: string, senderId: string, text: string, isBot?: boolean,
 *   addressedBot?: boolean, quoted?: string, entryId?: number, messageRef?: object }} message
 */
function note(chatId, message) {
  const cfg = danglingConfig();
  if (cfg.mode === "off" || String(chatId).startsWith("dm:") || !String(chatId).endsWith("@g.us")) return;
  const state = chatState(chatId);
  const line = {
    at: Number.isFinite(message.at) ? message.at : Date.now(),
    sender: message.sender || "Anggota",
    senderId: message.senderId,
    text: String(message.text || "").replace(/\s+/g, " ").slice(0, 600),
    isBot: Boolean(message.isBot),
    addressedBot: Boolean(message.addressedBot),
    quoted: message.quoted ? String(message.quoted).replace(/\s+/g, " ").slice(0, 160) : "",
    entryId: message.entryId ?? null,
    messageRef: message.messageRef || null,
  };
  const heatBefore = state.log.filter((item) => line.at - item.at <= cfg.heatWindowMs).length;
  pushLog(state, line, cfg);

  for (const candidate of [...state.candidates.values()]) {
    if (line.senderId === candidate.senderId && !line.isBot) continue;
    if (line.isBot) {
      // Grad sudah bicara sesudahnya (dipanggil orang lain atau menyahut langsung). Di
      // shadow mode dicatat supaya owner melihat seberapa sering Grad menyela sebelum
      // teman sempat membalas (data ekspor 27 Nov: 32% rentetan member X).
      clearCandidate(state, candidate.senderId);
      if (cfg.mode === "shadow") finish(chatId, candidate, "grad_langsung", { reason: "grad_menyahut_sebelum_batas_tunggu", text: line.text });
      continue;
    }
    candidate.others.push(line);
    // Grup tidak panas: pesan manusia berikutnya hampir selalu tanggapan (data ekspor).
    // Grup panas: obrolan lain bisa menimbun pesannya, jadi hanya tanggapan jelas yang
    // membatalkan; sisanya dinilai perencana (tertimbun atau sengaja dilewati).
    if (candidate.level !== "panas" || addresses(line, candidate)) clearCandidate(state, candidate.senderId);
  }

  if (line.isBot) return;
  const existing = state.candidates.get(line.senderId);
  if (existing && line.at - existing.lastAt <= cfg.burstGapMs && !existing.others.length) {
    // Rentetan berlanjut: tunggu dia selesai bercerita.
    existing.lines.push(line);
    existing.lastAt = line.at;
    schedule(chatId, existing, cfg);
    return;
  }
  if (existing) clearCandidate(state, line.senderId);
  if (!eligibleOpener(line, cfg)) return;
  const candidate = {
    senderId: line.senderId,
    sender: line.sender,
    startAt: line.at,
    lastAt: line.at,
    heat: heatBefore,
    level: heatLevel(heatBefore),
    lines: [line],
    others: [],
    busyRetried: false,
    timer: null,
  };
  state.candidates.set(line.senderId, candidate);
  schedule(chatId, candidate, cfg);
}

// Pesan dari orang ini sedang ditunggu tanggapannya (dipakai group-agent untuk menunda
// balasan instan di mode live).
function hasCandidate(chatId, senderId) {
  return Boolean(chats.get(chatId)?.candidates.has(senderId));
}

function todayKey(at = Date.now()) {
  const p = humanize.witParts(at);
  return `${p.year}-${p.month}-${p.day}`;
}

function readLog(limit = 500) {
  try {
    const lines = fs.readFileSync(logFile(), "utf8").trim().split("\n").filter(Boolean);
    return lines.slice(-limit).map((raw) => { try { return JSON.parse(raw); } catch { return null; } }).filter(Boolean);
  } catch {
    return [];
  }
}

// Kuota ikut dihitung di shadow mode, supaya catatan shadow mencerminkan perilaku live.
function quotas(at = Date.now()) {
  const day = todayKey(at);
  if (quotaCache?.day === day) return quotaCache;
  quotaCache = { day, group: new Map(), person: new Map() };
  for (const record of readLog(2_000)) {
    if (record.outcome !== "tanggapi" || todayKey(record.at) !== day) continue;
    quotaCache.group.set(record.chat, (quotaCache.group.get(record.chat) || 0) + 1);
    quotaCache.person.set(record.senderId, (quotaCache.person.get(record.senderId) || 0) + 1);
  }
  return quotaCache;
}

function appendLog(record) {
  try {
    fs.mkdirSync(path.dirname(logFile()), { recursive: true });
    fs.appendFileSync(logFile(), `${JSON.stringify(record)}\n`);
  } catch (error) {
    console.warn("[MENGGANTUNG] catatan gagal disimpan:", error.message);
  }
}

function finish(chatId, candidate, outcome, extra = {}) {
  const cfg = danglingConfig();
  const at = Date.now();
  const record = {
    id: `dg-${at.toString(36)}-${++sequence}`,
    at,
    chat: chatId,
    mode: cfg.mode,
    sender: candidate.sender,
    senderId: candidate.senderId,
    level: candidate.level,
    heat: candidate.heat,
    waitedMin: Math.round((at - candidate.lastAt) / MINUTE),
    burst: candidate.lines.map((line) => line.text).slice(-8),
    others: candidate.others.slice(-6).map((line) => `${line.sender}: ${line.text.slice(0, 160)}`),
    outcome,
    ...extra,
    rating: null,
  };
  appendLog(record);
  activity.record("dangling", { chat: chatId, outcome, mode: cfg.mode, level: candidate.level, reason: extra.reason || extra.verdict?.status || null });
  console.log(`[MENGGANTUNG] chat=${chatId.slice(-8, -5)} suhu=${candidate.level} tunggu=${record.waitedMin}m hasil=${outcome}${extra.reason ? ` alasan=${extra.reason}` : ""}${extra.verdict ? ` jenis=${extra.verdict.jenis} status=${extra.verdict.status}` : ""} mode=${cfg.mode}`);
  return record;
}

function repliedRecently(state, senderId, at, windowMs) {
  // Grad bicara tepat setelah pesan orang ini dalam jendela waktu → sudah "ditemani".
  for (let index = state.log.length - 1; index > 0; index--) {
    const line = state.log[index];
    if (at - line.at > windowMs) break;
    if (!line.isBot) continue;
    const previous = state.log.slice(0, index).reverse().find((item) => !item.isBot);
    if (previous?.senderId === senderId) return true;
  }
  return false;
}

async function evaluate(chatId, senderId) {
  const cfg = danglingConfig();
  const state = chatState(chatId);
  const candidate = state.candidates.get(senderId);
  if (!candidate) return null;
  const at = Date.now();
  if (cfg.mode === "off") { clearCandidate(state, senderId); return null; }
  if (at - candidate.lastAt > cfg.maxAgeMs) { clearCandidate(state, senderId); return finish(chatId, candidate, "skip", { reason: "basi" }); }

  const ctx = contextProvider ? contextProvider(chatId) : {};
  if (ctx.busy && !candidate.busyRetried) {
    // Grad sedang mengerjakan sesuatu di chat ini: jangan menyela, coba lagi sebentar.
    candidate.busyRetried = true;
    schedule(chatId, candidate, cfg, cfg.busyRetryMs);
    return null;
  }
  clearCandidate(state, senderId);
  const skip = (reason) => finish(chatId, candidate, "skip", { reason });
  if (ctx.busy) return skip("grad_sibuk");
  if (ctx.featureOn === false) return skip("fitur_sosial_mati");
  if (ctx.muted) return skip("muted");
  if (ctx.lewd) return skip("obrolan_tidak_senonoh");
  if (humanize.isQuietHours(at)) return skip("quiet_hours");
  if (repliedRecently(state, senderId, at, cfg.recentReplyMs)) return skip("baru_ditanggapi_grad");
  const quota = quotas(at);
  if ((quota.group.get(chatId) || 0) >= cfg.perGroupDaily) return skip("kuota_grup");
  if ((quota.person.get(senderId) || 0) >= cfg.perPersonDaily) return skip("kuota_orang");

  const planner = require("./planner");
  if (!planner.config().enabled) return skip("perencana_mati");
  const before = state.log.filter((line) => line.at < candidate.startAt && candidate.startAt - line.at <= cfg.heatWindowMs).slice(-10).map(lineText);
  const verdict = await planner.reviewDangling({
    at,
    botName: ctx.botName || "Grad",
    sender: candidate.sender,
    level: candidate.level,
    waitedMin: Math.round((at - candidate.lastAt) / MINUTE),
    burst: candidate.lines.map(lineText),
    before,
    after: candidate.others.map(lineText),
    memory: ctx.memory || "",
  });
  if (!verdict) return skip("perencana_gagal");
  // Pesan masuk selama perencana berpikir (mis. member X lanjut, atau ada yang menjawab)?
  const fresh = state.log.some((line) => line.at > at && !line.isBot);
  if (!verdict.tanggapi) return finish(chatId, candidate, "diam", { verdict });
  if (fresh) return finish(chatId, candidate, "skip", { reason: "ada_pesan_baru", verdict });

  quota.group.set(chatId, (quota.group.get(chatId) || 0) + 1);
  quota.person.set(senderId, (quota.person.get(senderId) || 0) + 1);
  if (cfg.mode !== "live" || !deliver) return finish(chatId, candidate, "tanggapi", { verdict, draft: verdict.draf, sent: false });
  let delivered = { sent: false, text: null };
  try {
    delivered = await deliver({ chatId, candidate, verdict });
  } catch (error) {
    console.error("[MENGGANTUNG] kirim gagal:", error.message);
  }
  return finish(chatId, candidate, "tanggapi", { verdict, draft: verdict.draf, sent: Boolean(delivered?.sent), text: delivered?.text || null });
}

function listRecords(limit = 100) {
  return readLog(5_000).reverse().slice(0, limit);
}

// Owner menilai catatan shadow: "pas" / "tidak_pas" (+ catatan) — bahan memutuskan live.
function rate(id, rating, comment = "") {
  if (!["pas", "tidak_pas", null].includes(rating)) return { ok: false, error: "rating_tidak_valid" };
  const records = readLog(100_000);
  const target = records.find((record) => record.id === id);
  if (!target) return { ok: false, error: "tidak_ada" };
  target.rating = rating;
  target.comment = String(comment || "").slice(0, 300) || null;
  try {
    fs.writeFileSync(logFile(), records.map((record) => JSON.stringify(record)).join("\n") + "\n");
  } catch (error) {
    return { ok: false, error: error.message };
  }
  return { ok: true };
}

function pending(chatId = null) {
  const out = [];
  for (const [id, state] of chats) {
    if (chatId && id !== chatId) continue;
    for (const candidate of state.candidates.values()) out.push({ chat: id, sender: candidate.sender, level: candidate.level, dueAt: candidate.dueAt, lines: candidate.lines.length });
  }
  return out;
}

function reset() {
  for (const state of chats.values()) for (const candidate of state.candidates.values()) if (candidate.timer) clearTimeout(candidate.timer);
  chats.clear();
  quotaCache = null;
}

function clearChat(chatId) {
  const state = chats.get(chatId);
  if (!state) return;
  for (const candidate of state.candidates.values()) if (candidate.timer) clearTimeout(candidate.timer);
  chats.delete(chatId);
}

module.exports = { clearChat, danglingConfig, evaluate, hasCandidate, heatLevel, listRecords, note, pending, rate, reset, setContextProvider, setDeliver };
