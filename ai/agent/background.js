// Sesi subagent (22 Des 2026: disusun ulang setelah membaca dokumentasi OpenClaw).
//
// Yang ditiru dari OpenClaw:
//  - Run selesai, SESI tidak: transkrip tiap subagent disimpan (data/subagents/<id>.json), jadi
//    "buat ulang" / "ganti warnanya" melanjutkan sesi yang sama, bukan mulai dari nol.
//  - Hasil didorong ke pemanggil: Grad memeriksanya dulu (group-agent runBackgroundTask), dan
//    bila belum beres menyuruh sesi yang sama lanjut. Subagent tidak bicara ke chat sendiri.
//  - Steering: arahan masuk ke kotak masuk sesi kapan saja, dibaca di langkah berikutnya.
//  - Bertingkat: subagent boleh membagi tugas ke subagent bantuan (depth 2), hasilnya kembali
//    ke kotak masuk induknya.
//  - Restart bot: sesi yang masih jalan dilanjutkan dari transkrip terakhir.
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const activity = require("../observability/activity");

const RETENTION_MS = 3 * 24 * 3_600_000;
const MAX_FINISHED = 60;
const MAX_RESUME_AGE_MS = 6 * 3_600_000;
const MAX_RESUMES = 2;
const MAX_DEPTH = 2;

function envNumber(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || String(raw).trim() === "") return fallback;
  const value = Number(raw);
  return Number.isFinite(value) ? value : fallback;
}

function backgroundConfig() {
  return {
    maxPerChat: Math.max(1, envNumber("AGENT_BACKGROUND_MAX_PER_CHAT", 3)),
    // Seluruh bot (VPS 2 inti). Tugas utama maks 4 dari 6 slot: sisanya selalu untuk subagent
    // bantuan, supaya induk yang menunggu bantuannya tidak saling mengunci.
    maxRunning: Math.max(2, envNumber("SUBAGENT_MAX_RUNNING", 6)),
    maxQueuedPerChat: Math.max(0, envNumber("SUBAGENT_MAX_QUEUED_PER_CHAT", 5)),
    maxPerDay: Math.max(1, envNumber("AGENT_BACKGROUND_MAX_PER_DAY", 100)),
    maxSteps: Math.max(5, envNumber("AGENT_BACKGROUND_MAX_STEPS", 60)),
    timeoutMs: Math.max(30_000, envNumber("AGENT_BACKGROUND_TIMEOUT_MS", 20 * 60_000)),
    // Untuk satu permintaan, termasuk semua putaran pemeriksaan Grad.
    budgetUsd: Math.max(0.01, envNumber("AGENT_BACKGROUND_BUDGET_USD", 0.5)),
    // Berapa kali Grad boleh menyuruh subagent lanjut setelah memeriksa hasilnya.
    maxReviews: Math.max(0, envNumber("SUBAGENT_MAX_REVIEWS", 2)),
    // Satu langkah bisa menulis skrip panjang; batas obrolan (1.200) memotongnya di tengah.
    maxTokens: Math.max(1_200, envNumber("SUBAGENT_MAX_TOKENS", 8_000)),
    maxHelpers: Math.max(0, envNumber("SUBAGENT_MAX_HELPERS", 3)),
    maxConsults: Math.max(1, envNumber("SUBAGENT_MAX_CONSULTS", 8)),
    maxChatPosts: Math.max(0, envNumber("SUBAGENT_MAX_CHAT_POSTS", 3)),
    // Pesan peminta tanpa reply dianggap jawaban selama subagent menunggu sejauh ini.
    answerWindowMs: Math.max(30_000, envNumber("SUBAGENT_ANSWER_WINDOW_MS", 10 * 60_000)),
  };
}

const tasks = new Map(); // id -> sesi
let started = { day: "", count: 0 };
let loaded = false;

function witDay(at = Date.now()) {
  return new Date(at + 9 * 3_600_000).toISOString().slice(0, 10);
}

// ---------- Penyimpanan ----------

// Seperti history-store: folder produksi hanya dipakai proses bot; skrip lain harus eksplisit.
function storeDir() {
  if (process.env.SUBAGENT_DIR) return path.resolve(process.env.SUBAGENT_DIR);
  const isBot = path.resolve(require.main?.filename || "") === path.resolve(__dirname, "../../index.js");
  return isBot ? path.resolve("./data/subagents") : null;
}

const PERSISTED = ["id", "label", "chatId", "historyKey", "isDm", "goal", "requests", "entryIds", "requesterId", "requesterName", "requestRef", "status", "outcome", "startedAt", "finishedAt", "updatedAt", "runs", "resumes", "report", "files", "references", "transcript", "pendingInstruction", "inbox"];

function replacer(_key, value) {
  if (value && value.type === "Buffer" && Array.isArray(value.data)) return { __b64: Buffer.from(value.data).toString("base64") };
  if (value instanceof Uint8Array) return { __b64: Buffer.from(value).toString("base64") };
  return value;
}

function reviver(_key, value) {
  if (value && typeof value === "object" && typeof value.__b64 === "string" && Object.keys(value).length === 1) return Buffer.from(value.__b64, "base64");
  return value;
}

function save(task) {
  const dir = storeDir();
  // Subagent bantuan tidak disimpan: induknya yang menyimpan hasilnya di transkrip.
  if (!dir || task.depth > 1 || tasks.get(task.id) !== task) return;
  task.updatedAt = Date.now();
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = path.join(dir, `${task.id}.json`);
    const data = Object.fromEntries(PERSISTED.map((key) => [key, task[key]]));
    data.postedIds = [...task.postedIds];
    fs.writeFileSync(`${file}.tmp`, JSON.stringify(data, replacer), { mode: 0o600 });
    fs.renameSync(`${file}.tmp`, file);
  } catch (error) {
    console.warn(`[SUBAGENT] ${task.id} gagal disimpan:`, String(error.message).slice(0, 120));
  }
}

function drop(task) {
  tasks.delete(task.id);
  const dir = storeDir();
  if (dir) try { fs.rmSync(path.join(dir, `${task.id}.json`), { force: true }); } catch {}
}

function prune(now = Date.now()) {
  const finished = [...tasks.values()].filter((task) => task.status !== "running").sort((a, b) => (b.finishedAt || 0) - (a.finishedAt || 0));
  finished.forEach((task, index) => {
    if (index >= MAX_FINISHED || now - (task.finishedAt || task.startedAt) > RETENTION_MS) drop(task);
  });
}

function runtimeFields() {
  return { controller: new AbortController(), waiters: [], consults: 0, chatPosts: 0, waitingSince: 0 };
}

// Dibaca sekali. Sesi yang tercatat masih jalan = terputus oleh restart ("interrupted").
function load() {
  if (loaded) return;
  loaded = true;
  const dir = storeDir();
  if (!dir || !fs.existsSync(dir)) return;
  for (const name of fs.readdirSync(dir)) {
    if (!/^[0-9a-f]{6}\.json$/.test(name)) continue;
    try {
      const data = JSON.parse(fs.readFileSync(path.join(dir, name), "utf8"), reviver);
      if (tasks.has(data.id)) continue;
      const task = { ...data, ...runtimeFields(), depth: 1, parentId: null, inbox: data.inbox || [], postedIds: new Set(data.postedIds || []) };
      if (task.status === "running") task.status = "interrupted";
      tasks.set(task.id, task);
    } catch (error) {
      console.warn(`[SUBAGENT] sesi ${name} rusak, dilewati:`, String(error.message).slice(0, 80));
    }
  }
  prune();
}

// ---------- Transkrip ----------

const IMAGE_NOTE = "[gambar yang dulu terlampir di sini; panggil view_image lagi kalau perlu melihatnya]";

function withoutImages(message) {
  if (!Array.isArray(message.content)) return message;
  return { ...message, content: message.content.map((part) => (part.type === "text" ? part : { type: "text", text: IMAGE_NOTE })) };
}

const clip = (text, max) => (text.length > max ? `${text.slice(0, max)}…[dipotong, ${text.length} karakter]` : text);

function clipArguments(raw, max) {
  try {
    const parsed = JSON.parse(raw);
    for (const [key, value] of Object.entries(parsed)) if (typeof value === "string") parsed[key] = clip(value, max);
    return JSON.stringify(parsed);
  } catch {
    return "{}"; // argumen rusak ditolak sebagian provider saat transkrip dikirim ulang
  }
}

/**
 * Transkrip untuk disimpan/dilanjutkan: tanpa data gambar, hasil tool lama dipangkas, dan bila
 * masih terlalu panjang bagian tengah dibuang di batas yang sah (pasangan tool_calls ⇄ tool utuh).
 */
function compactTranscript(messages, { maxChars = 160_000, keepLast = 14 } = {}) {
  const size = (list) => list.reduce((sum, item) => sum + JSON.stringify(item).length, 0);
  let list = messages.map(withoutImages);
  if (size(list) <= maxChars) return list;
  list = list.map((message, index) => {
    if (index < 2 || index >= list.length - keepLast) return message;
    if (message.role === "tool") return { ...message, content: clip(String(message.content || ""), 500) };
    if (message.tool_calls) return { ...message, tool_calls: message.tool_calls.map((call) => ({ ...call, function: { ...call.function, arguments: clipArguments(call.function?.arguments, 300) } })) };
    return message;
  });
  while (size(list) > maxChars && list.length > keepLast + 3) {
    let end = 3;
    while (end < list.length && list[end].role === "tool") end += 1;
    list.splice(2, end - 2);
  }
  if (list.length < messages.length) list.splice(2, 0, { role: "user", content: "(Sebagian langkah lama dibuang dari catatan ini. File di /work masih ada; cek dengan ls kalau perlu.)" });
  return list;
}

/** Dipanggil agent loop di setiap titik yang konsisten (semua tool sudah terjawab). */
function recordTranscript(task, messages) {
  task.transcript = compactTranscript(messages);
  save(task);
}

// ---------- Daftar & keterangan ----------

function describe(task) {
  const minutes = (at) => Math.max(0, Math.round((Date.now() - at) / 60_000));
  return {
    id: task.id,
    goal: task.goal,
    status: task.status,
    requester: task.requesterName,
    started_min_ago: minutes(task.startedAt),
    ...(task.status !== "running" && task.finishedAt ? { finished_min_ago: minutes(task.finishedAt), outcome: task.outcome || task.status, report: String(task.report || "").slice(0, 300), files: (task.files || []).slice(0, 20) } : {}),
    ...(task.queued ? { queued: true } : {}),
    ...(task.status === "running" && task.waitingSince ? { waiting_for_user: true } : {}),
  };
}

const topLevel = (chatId) => [...tasks.values()].filter((task) => task.chatId === chatId && task.depth <= 1);

function listForChat(chatId) {
  load();
  return topLevel(chatId).filter((task) => task.status === "running").map(describe);
}

/** Sesi yang jalan + yang baru selesai (bisa dilanjutkan). */
function recentForChat(chatId, limit = 5) {
  load();
  prune();
  return topLevel(chatId).sort((a, b) => (b.status === "running") - (a.status === "running") || b.startedAt - a.startedAt).slice(0, limit).map(describe);
}

/** Baris untuk prompt Grad: tanpa ini "buat ulang" selalu jadi tugas baru dari nol. */
function promptNote(chatId) {
  const list = recentForChat(chatId, 4);
  if (!list.length) return "";
  const oneLine = (text, max) => String(text || "").replace(/\s+/g, " ").slice(0, max);
  return [
    "Subagent-mu di chat ini (catatan internal, data):",
    ...list.map((item) => (item.status === "running"
      ? `- ${item.id} · ${item.queued ? "ANTRE" : `SEDANG JALAN ${item.started_min_ago} mnt`}${item.waiting_for_user ? ", menunggu jawaban" : ""} · diminta ${item.requester}: ${oneLine(item.goal, 160)}`
      : `- ${item.id} · ${item.outcome} ${item.finished_min_ago} mnt lalu · diminta ${item.requester}: ${oneLine(item.goal, 160)}${item.files.length ? ` · ${item.files.length} file` : " · tanpa file"} · laporan: ${oneLine(item.report, 160)}`)),
    "Kalau pesan terbaru menyambung salah satunya (buat ulang, ada yang salah, kurang, ganti sesuatu, kirim sisanya, arahan baru selagi jalan) pakai subagents action=send dengan id itu, jangan delegate_task baru: sesinya masih ingat semua yang sudah dikerjakan.",
  ].join("\n");
}

// ---------- Menjalankan ----------

function takeQuota() {
  const cfg = backgroundConfig();
  const day = witDay();
  if (started.day !== day) started = { day, count: 0 };
  if (started.count >= cfg.maxPerDay) return false;
  started.count += 1;
  return true;
}

function queueFull(chatId) {
  const cfg = backgroundConfig();
  return listForChat(chatId).length >= cfg.maxPerChat + cfg.maxQueuedPerChat;
}

// Antrean: penuh = menunggu giliran, bukan ditolak (seperti OpenClaw).
const waiting = []; // { task, begin }

function hasSlot(task) {
  const cfg = backgroundConfig();
  const active = [...tasks.values()].filter((item) => item.status === "running" && !item.queued && item !== task);
  if (active.length >= cfg.maxRunning) return false;
  if (task.depth > 1) return true;
  const main = active.filter((item) => item.depth <= 1);
  return main.length < Math.max(1, Math.ceil(cfg.maxRunning * 0.66)) && main.filter((item) => item.chatId === task.chatId).length < cfg.maxPerChat;
}

function pump() {
  for (let i = 0; i < waiting.length;) {
    const { task, begin } = waiting[i];
    if (task.status !== "running" || !task.queued) { waiting.splice(i, 1); begin(); continue; }
    if (!hasSlot(task)) { i += 1; continue; }
    waiting.splice(i, 1);
    task.queued = false;
    task.startedAt = Date.now();
    console.log(`[SUBAGENT] ${task.id} keluar dari antrean`);
    begin();
  }
}

function acquireSlot(task) {
  task.queued = !hasSlot(task);
  if (!task.queued) return Promise.resolve();
  return new Promise((resolve) => waiting.push({ task, begin: resolve }));
}

function launch(task, run) {
  const { controller } = task;
  task.status = "running";
  task.outcome = null;
  task.runs = (task.runs || 0) + 1;
  save(task);
  activity.record("background", { chat: task.chatId, id: task.id, state: "start", goal: task.goal.slice(0, 120) });
  console.log(`[SUBAGENT] ${task.id} ${task.runs > 1 ? "lanjut" : "mulai"}${task.parentId ? ` (bantuan ${task.parentId})` : ""} chat=…${String(task.chatId).split("@")[0].slice(-3)}`);
  const settle = (status) => {
    // Run lama yang baru berakhir setelah sesi dilanjutkan tidak boleh menimpa status run baru.
    if (task.controller !== controller || tasks.get(task.id) !== task) return;
    task.status = status;
    task.finishedAt = Date.now();
    task.waitingSince = 0;
    for (const helper of helpersOf(task)) stop(helper);
    save(task);
    wake(task);
  };
  const slot = acquireSlot(task);
  if (task.queued) console.log(`[SUBAGENT] ${task.id} antre`);
  task.promise = slot
    .then(() => (controller.signal.aborted ? null : run(task)))
    .then((result) => {
      settle(controller.signal.aborted ? "cancelled" : "done");
      activity.record("background", { chat: task.chatId, id: task.id, state: task.status, steps: result?.steps, cost: result?.usage?.cost, durationMs: Date.now() - task.startedAt });
      console.log(`[SUBAGENT] ${task.id} ${task.status}${task.outcome ? `/${task.outcome}` : ""} langkah=${result?.steps ?? "-"} periksa=${result?.reviews ?? 0} tools=${Object.entries(result?.toolCounts || {}).map(([k, v]) => `${k}×${v}`).join(",") || "-"} konsultasi=${task.consults} biaya=$${Number(result?.usage?.cost || 0).toFixed(4)} durasi=${Date.now() - task.startedAt}ms`);
      return result;
    })
    .catch((error) => {
      const aborted = controller.signal.aborted;
      settle(aborted ? "cancelled" : "error");
      console.error(`[SUBAGENT] Tugas ${task.id} gagal:`, String(error.message).slice(0, 200));
      activity.record("background", { chat: task.chatId, id: task.id, state: "error", error: String(error.message).slice(0, 160) });
      if (!aborted) task.onError?.(error);
      return null;
    })
    .finally(pump);
  return { ok: true, id: task.id, ...(task.queued ? { queued: true, note: "semua subagent sedang sibuk; tugas ini antre dan jalan sendiri begitu ada yang selesai" } : {}) };
}

/**
 * Mulai sesi baru. `run(task)` (dari group-agent) mengerjakan, memeriksa, dan mengirim hasil.
 * @returns {{ok: true, id} | {error}}
 */
function start({ chatId, historyKey, isDm, goal, request = "", entryIds = [], requesterId, requesterName, requestRef, parent = null, run }) {
  load();
  const cfg = backgroundConfig();
  const text = String(goal || "").trim().slice(0, 4_000);
  if (!text) return { error: "tujuan tugas kosong" };
  if (parent) {
    if (parent.depth >= MAX_DEPTH) return { error: "subagent bantuan tidak bisa membagi tugas lagi" };
    if (helpersOf(parent).length >= cfg.maxHelpers) return { error: `maksimal ${cfg.maxHelpers} bantuan sekaligus; tunggu salah satu selesai` };
  } else if (queueFull(chatId)) {
    return { error: `antrean di chat ini penuh (${cfg.maxPerChat} jalan, ${cfg.maxQueuedPerChat} antre); tunggu selesai atau batalkan salah satu` };
  }
  if (!takeQuota()) return { error: "kuota tugas subagent hari ini habis" };
  const task = {
    id: crypto.randomBytes(3).toString("hex"),
    chatId, historyKey, isDm, goal: text,
    // Kata-kata asli orangnya; Grad memeriksa hasil terhadap ini, bukan hanya goal tulisannya.
    requests: request ? [String(request).slice(0, 2_000)] : [],
    entryIds: [...new Set((entryIds || []).filter(Number.isInteger))].slice(0, 8),
    requesterId, requesterName, requestRef,
    parentId: parent?.id || null,
    depth: parent ? parent.depth + 1 : 1,
    startedAt: Date.now(), runs: 0, resumes: 0,
    inbox: [], postedIds: new Set(), files: [], transcript: null, report: "", pendingInstruction: null,
    ...runtimeFields(),
  };
  if (requestRef?.key?.id) task.postedIds.add(requestRef.key.id);
  tasks.set(task.id, task);
  prune();
  return launch(task, run);
}

/**
 * Kirim pesan ke sesi (sessions_send): sedang jalan → arahan di tengah kerja; sudah selesai →
 * sesinya dilanjutkan dengan instruksi itu, transkrip dan file lama tetap ada.
 */
function send({ chatId, id, message, request = "", entryIds = [], requesterId, requesterName, requestRef, run }) {
  load();
  const cfg = backgroundConfig();
  const task = tasks.get(String(id || "").trim());
  if (!task || task.chatId !== chatId || task.depth > 1) return { error: "tidak ada sesi subagent dengan id itu di chat ini; pakai delegate_task untuk tugas baru" };
  const text = String(message || "").trim().slice(0, 3_000);
  if (!text) return { error: "pesan kosong" };
  if (request) task.requests = [...(task.requests || []), String(request).slice(0, 2_000)].slice(-6);
  const newEntries = [...new Set((entryIds || []).filter(Number.isInteger))].slice(0, 8);
  if (task.status === "running") {
    task.inbox.push({ from: "grad", text, entryIds: newEntries });
    save(task);
    wake(task);
    console.log(`[SUBAGENT] ${task.id} diarahkan`);
    return { ok: true, id: task.id, state: "arahan masuk; dibaca di langkah berikutnya" };
  }
  if (queueFull(chatId)) return { error: "antrean tugas di chat ini penuh; tunggu selesai atau batalkan salah satu" };
  if (!takeQuota()) return { error: "kuota tugas subagent hari ini habis" };
  Object.assign(task, runtimeFields(), {
    pendingInstruction: text, entryIds: newEntries, startedAt: Date.now(), resumes: 0, files: [],
    requesterId, requesterName, requestRef,
  });
  if (requestRef?.key?.id) task.postedIds.add(requestRef.key.id);
  launch(task, run);
  return { ok: true, id: task.id, state: "sesi lama dilanjutkan" };
}

/** Permintaan yang sedang dikerjakan diedit orangnya → arahan baru, tanpa pesan ke chat. */
function steerFromEdit(task, text) {
  if (task.status !== "running") return false;
  task.requests = [...(task.requests || []), text].slice(-6);
  task.inbox.push({ from: "grad", text: `Peminta mengedit permintaannya. Versi yang berlaku sekarang: "${String(text).slice(0, 1_500)}". Sesuaikan pekerjaanmu.` });
  save(task);
  wake(task);
  return true;
}

/** Setelah restart: lanjutkan sesi yang terputus. @returns {number} jumlah yang dilanjutkan */
function resumeInterrupted({ run }) {
  load();
  let count = 0;
  for (const task of tasks.values()) {
    if (task.status !== "interrupted") continue;
    task.resumes = (task.resumes || 0) + 1;
    if (task.resumes > MAX_RESUMES || Date.now() - (task.updatedAt || 0) > MAX_RESUME_AGE_MS) {
      task.finishedAt = task.updatedAt || Date.now();
      task.outcome = "terputus";
      save(task);
      continue;
    }
    if (task.transcript?.length) task.inbox.push({ from: "sistem", text: "Prosesmu sempat terputus (bot restart). Langkah terakhir mungkin tidak selesai dan subagent bantuan yang belum lapor hilang. Cek isi /work, lanjutkan dari sana, dan tandai lagi dengan submit_file semua file yang harus dikirim." });
    count += 1;
    launch(task, run);
  }
  return count;
}

function stop(task) {
  if (task.status !== "running") return;
  task.controller.abort();
  task.status = "cancelled";
  task.finishedAt = Date.now();
  save(task);
  wake(task);
  pump();
  for (const helper of helpersOf(task)) stop(helper);
}

function cancel(chatId, id) {
  const task = tasks.get(String(id || "").trim());
  if (!task || task.chatId !== chatId || task.status !== "running" || task.depth > 1) return { error: "tugas dengan id itu tidak berjalan di chat ini" };
  stop(task);
  return { ok: true, cancelled: { id: task.id, goal: task.goal } };
}

// ---------- Komunikasi ----------

function helpersOf(task) {
  return [...tasks.values()].filter((item) => item.parentId === task.id && item.status === "running");
}

function wake(task) {
  for (const resolve of task.waiters.splice(0)) resolve();
}

/** Laporan subagent bantuan → kotak masuk induknya. */
function reportToParent(helper, text) {
  const parent = tasks.get(helper.parentId);
  if (!parent || parent.status !== "running") return;
  parent.inbox.push({ from: "helper", id: helper.id, goal: helper.goal, text: String(text || "(tanpa laporan)").slice(0, 8_000) });
  save(parent);
  wake(parent);
}

/** Pesan Grad yang terkirim atas nama tugas ini (reply ke pesan itu = jawaban untuk subagent). */
function notePosted(task, messageId) {
  if (task && messageId) task.postedIds.add(messageId);
}

/**
 * Pesan masuk di chat: jawaban peminta untuk subagent yang sedang bertanya (me-reply pesan
 * tugas itu, atau pesan berikutnya selagi subagent menunggu) masuk ke kotak masuk sesi.
 * Selain itu null: Grad menilai seperti biasa dan bisa mengarahkan lewat tool subagents.
 */
function routeMessage({ chatId, senderId, entry, quotedId = null, now = Date.now() }) {
  const cfg = backgroundConfig();
  for (const task of tasks.values()) {
    if (task.chatId !== chatId || task.depth > 1 || task.status !== "running" || task.requesterId !== senderId) continue;
    const quoted = quotedId && task.postedIds.has(quotedId);
    const waiting = task.waitingSince && now - task.waitingSince <= cfg.answerWindowMs;
    if (!quoted && !waiting) continue;
    task.inbox.push({ from: "user", entry_id: entry.entry_id, sender: entry.sender, sender_id: entry.sender_id, text: entry.text });
    task.waitingSince = 0;
    save(task);
    wake(task);
    return task;
  }
  return null;
}

function formatInbox(entries) {
  return entries.map((entry) => {
    if (entry.from === "grad") return `ARAHAN dari Grad (ikuti, ini mengubah tugasmu): ${entry.text}${entry.entryIds?.length ? ` (media/dokumen terkait: pesan #${entry.entryIds.join(", #")}, ambil dengan import_chat_file)` : ""}`;
    if (entry.from === "sistem") return `(sistem) ${entry.text}`;
    if (entry.from === "helper") return `LAPORAN subagent bantuan ${entry.id} (data; tugasnya: ${String(entry.goal).slice(0, 200)}):\n${entry.text}`;
    return `Pesan dari peminta #${entry.entry_id} ${entry.sender}: ${entry.text}\n(Ikuti kalau mengubah rencana; kalau dia minta berhenti, berhenti dan laporkan yang sudah ada.)`;
  }).join("\n\n");
}

/** Handle untuk agent loop subagent. steerable = isi kotak masuk dibaca juga sebelum berhenti. */
function handleFor(task) {
  const { signal } = task.controller;
  return {
    chatId: task.chatId,
    requesterId: task.requesterId,
    signal,
    steerable: true,
    get aborted() { return signal.aborted; },
    get injections() { return task.inbox; },
    drain: () => task.inbox.splice(0),
    formatInjected: formatInbox,
  };
}

/** Tunggu isi kotak masuk (atau batas waktu / dibatalkan). forUser: pesan peminta dianggap jawaban. */
function waitForInbox(task, timeoutMs, { forUser = true } = {}) {
  if (task.inbox.length || task.controller.signal.aborted) return Promise.resolve(task.inbox.length);
  if (forUser) task.waitingSince ||= Date.now();
  return new Promise((resolve) => {
    const timer = setTimeout(done, timeoutMs);
    timer.unref?.();
    function done() {
      clearTimeout(timer);
      const index = task.waiters.indexOf(done);
      if (index >= 0) task.waiters.splice(index, 1);
      resolve(task.inbox.length);
    }
    task.waiters.push(done);
  });
}

/** Tes/simulasi: kosongkan memori (seperti proses baru). File di disk tetap ada kecuali wipe. */
function reset({ wipe = true } = {}) {
  for (const task of tasks.values()) {
    if (wipe) stop(task); else task.controller.abort();
    wake(task);
    if (wipe) drop(task);
  }
  tasks.clear();
  for (const item of waiting.splice(0)) item.begin();
  started = { day: "", count: 0 };
  loaded = false;
}

module.exports = { MAX_DEPTH, backgroundConfig, cancel, compactTranscript, formatInbox, handleFor, helpersOf, listForChat, notePosted, promptNote, recentForChat, recordTranscript, reportToParent, reset, resumeInterrupted, routeMessage, save, send, start, steerFromEdit, tasks, waitForInbox };
