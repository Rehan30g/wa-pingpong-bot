// Kandang subagent (rombak 21 Des 2026, owner: "subagent arsitektur OpenClaw, no restrictions",
// dipilih varian "bebas di kandang").
//
// Di DALAM kandang subagent bebas: shell penuh (bash, python3, node/npm, git, gcc, curl,
// ffmpeg), pasang paket sendiri (pip --user, npm, unduh biner), internet terbuka, file
// bertahan antar tugas per chat. Yang dikunci adalah DINDING kandangnya, bukan perintahnya:
//  - bubblewrap tanpa root: root fs = tmpfs, /usr & /etc read-only, /home kosong (tmpfs),
//    jadi .env, auth/ (sesi WA), ~/.config/gh, repo backup, dan kode bot TIDAK terlihat;
//  - satu-satunya folder tulis = data/kandang/<chat>/ yang di-mount sebagai /work (= HOME);
//  - PID/IPC/UTS terpisah, env bersih (tanpa API key), mati bersama proses bot;
//  - jaringan dibagi dengan host (internet perlu). Layanan lokal VPS dicek 21 Des: dashboard
//    & owner-bridge pakai token yang tidak terbaca dari kandang, MQTT memang sudah publik.
// Kenapa bukan tanpa batas di VPS: siapa pun di grup bisa memicu subagent, dan isi web/chat
// bisa menyelipkan perintah (prompt injection).

const fs = require("node:fs");
const path = require("node:path");
const { execFile, spawn, spawnSync } = require("node:child_process");

function envNumber(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || String(raw).trim() === "") return fallback;
  const value = Number(raw);
  return Number.isFinite(value) ? value : fallback;
}

function kandangConfig() {
  return {
    root: process.env.KANDANG_DIR || path.join(__dirname, "..", "..", "data", "kandang"),
    bwrap: process.env.KANDANG_BWRAP || "/usr/bin/bwrap",
    defaultTimeoutSec: Math.max(5, envNumber("KANDANG_TIMEOUT_SEC", 120)),
    maxTimeoutSec: Math.max(10, envNumber("KANDANG_MAX_TIMEOUT_SEC", 600)),
    maxOutputChars: Math.max(1_000, envNumber("KANDANG_MAX_OUTPUT_CHARS", 12_000)),
    maxMb: Math.max(50, envNumber("KANDANG_MAX_MB", 2_048)),
  };
}

let availability = null;
/** bwrap ada dan user namespace jalan? Dicek sekali. */
function isAvailable() {
  if (availability !== null) return availability;
  const cfg = kandangConfig();
  try {
    const probe = spawnSync(cfg.bwrap, ["--ro-bind", "/usr", "/usr", "--symlink", "usr/bin", "/bin", "--symlink", "usr/lib", "/lib", "--symlink", "usr/lib64", "/lib64", "--proc", "/proc", "--dev", "/dev", "--unshare-pid", "/bin/true"], { timeout: 10_000 });
    availability = probe.status === 0;
  } catch {
    availability = false;
  }
  if (!availability) console.warn("[KANDANG] bubblewrap tidak bisa dipakai; subagent jalan tanpa shell");
  return availability;
}

function safeName(chatId) {
  return String(chatId || "umum").replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 80) || "umum";
}

/** Folder kerja chat di host (dibuat bila belum ada). */
function workdirFor(chatId) {
  const dir = path.join(kandangConfig().root, safeName(chatId));
  fs.mkdirSync(path.join(dir, "out"), { recursive: true, mode: 0o700 });
  fs.mkdirSync(path.join(dir, "inbox"), { recursive: true, mode: 0o700 });
  return dir;
}

// Binari di ~/.local/bin (ffmpeg statis) dipasang read-only ke /opt/bin; selain itu tidak
// ada apa pun dari /home/ubuntu yang terlihat.
function extraBinaries() {
  const home = process.env.HOME || "/home/ubuntu";
  return ["ffmpeg", "ffprobe"].map((name) => path.join(home, ".local", "bin", name)).filter((file) => fs.existsSync(file));
}

// Pustaka Python bersama (npm run kandang:setup); read-only, dilewati bila belum disiapkan.
function pylibDir() {
  const dir = process.env.KANDANG_PYLIB || path.join(process.env.HOME || "/home/ubuntu", ".local", "share", "grad-kandang", "pylib");
  return fs.existsSync(dir) ? dir : null;
}

function bwrapArgs(workdir) {
  const pylib = pylibDir();
  const args = [
    "--ro-bind", "/usr", "/usr",
    "--symlink", "usr/bin", "/bin",
    "--symlink", "usr/sbin", "/sbin",
    "--symlink", "usr/lib", "/lib",
    "--symlink", "usr/lib64", "/lib64",
    "--ro-bind", "/etc", "/etc",
    // /etc/resolv.conf → /run/systemd/resolve/stub-resolv.conf; tanpa ini DNS gagal.
    ...(fs.existsSync("/run/systemd/resolve") ? ["--ro-bind", "/run/systemd/resolve", "/run/systemd/resolve"] : []),
    "--proc", "/proc",
    "--dev", "/dev",
    "--tmpfs", "/tmp",
    "--tmpfs", "/home",
    "--tmpfs", "/root",
    "--dir", "/opt/bin",
    "--bind", workdir, "/work",
    "--unshare-pid", "--unshare-ipc", "--unshare-uts", "--unshare-cgroup-try",
    "--hostname", "kandang",
    "--die-with-parent", "--new-session",
    "--clearenv",
    "--setenv", "HOME", "/work",
    "--setenv", "USER", "grad",
    "--setenv", "PATH", `/work/.local/bin:/work/node_modules/.bin:/opt/bin:${pylib ? "/opt/pylib/bin:" : ""}/usr/local/bin:/usr/bin:/bin`,
    ...(pylib ? ["--ro-bind", pylib, "/opt/pylib", "--setenv", "PYTHONPATH", "/opt/pylib", "--setenv", "PYTHONDONTWRITEBYTECODE", "1"] : []),
    "--setenv", "LANG", "C.UTF-8",
    "--setenv", "PYTHONUSERBASE", "/work/.local",
    "--setenv", "NPM_CONFIG_PREFIX", "/work/.local",
    "--setenv", "PIP_BREAK_SYSTEM_PACKAGES", "1",
    "--setenv", "TMPDIR", "/tmp",
    "--chdir", "/work",
  ];
  for (const file of extraBinaries()) args.push("--ro-bind", file, `/opt/bin/${path.basename(file)}`);
  return args;
}

// `du` di proses lain: menelusuri puluhan ribu file (site-packages) secara sinkron menahan
// seluruh bot 1–2 detik setiap exec.
function dirSizeMb(dir) {
  return new Promise((resolve) => {
    execFile("/usr/bin/du", ["-sm", dir], { timeout: 20_000 }, (_error, stdout) => resolve(Number.parseInt(stdout, 10) || 0));
  });
}

/**
 * Dipanggil setelah tugas selesai: folder yang melewati batas dibersihkan dari yang bisa
 * diunduh ulang (cache, model, paket). Kasus 22 Des: model AI 5 GB tertinggal di /work.
 * File inbox/out dan karya subagent tidak disentuh.
 */
async function tidy(chatId) {
  const dir = workdirFor(chatId);
  const { maxMb } = kandangConfig();
  const before = await dirSizeMb(dir);
  if (before <= maxMb) return { before, after: before };
  let after = before;
  for (const name of [".cache", ".npm", ".local", "node_modules"]) {
    await fs.promises.rm(path.join(dir, name), { recursive: true, force: true }).catch(() => {});
    after = await dirSizeMb(dir);
    if (after <= maxMb) break;
  }
  console.log(`[KANDANG] folder kerja dibersihkan: ${before} → ${after} MB`);
  return { before, after };
}

function clip(text, max) {
  const value = String(text || "");
  if (value.length <= max) return value;
  const half = Math.floor(max / 2);
  return `${value.slice(0, half)}\n…(${value.length - max} karakter dipotong)…\n${value.slice(-half)}`;
}

/**
 * Jalankan perintah bash di kandang chat ini.
 * @returns {Promise<{exit_code, stdout, stderr, timed_out, duration_ms, disk_mb}>}
 */
function exec({ chatId, command, timeoutSec, signal } = {}) {
  const cfg = kandangConfig();
  if (!isAvailable()) return Promise.resolve({ error: "kandang (bubblewrap) tidak tersedia di server ini" });
  const cmd = String(command || "").trim();
  if (!cmd) return Promise.resolve({ error: "perintah kosong" });
  const workdir = workdirFor(chatId);
  const limitSec = Math.min(cfg.maxTimeoutSec, Math.max(1, Number(timeoutSec) || cfg.defaultTimeoutSec));
  const started = Date.now();
  return new Promise((resolve) => {
    // nice: VPS cuma 2 inti; kerja berat subagent tidak boleh membuat Grad lambat membalas.
    const child = spawn("/usr/bin/nice", ["-n", "10", cfg.bwrap, ...bwrapArgs(workdir), "/bin/bash", "-lc", cmd], { stdio: ["ignore", "pipe", "pipe"], detached: true });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const cap = cfg.maxOutputChars * 4;
    child.stdout.on("data", (chunk) => { if (stdout.length < cap) stdout += chunk; });
    child.stderr.on("data", (chunk) => { if (stderr.length < cap) stderr += chunk; });
    const kill = () => { try { process.kill(-child.pid, "SIGKILL"); } catch {} };
    const timer = setTimeout(() => { timedOut = true; kill(); }, limitSec * 1000);
    const onAbort = () => kill();
    signal?.addEventListener?.("abort", onAbort, { once: true });
    child.on("close", async (code) => {
      clearTimeout(timer);
      signal?.removeEventListener?.("abort", onAbort);
      const disk = await dirSizeMb(workdir);
      resolve({
        exit_code: code,
        stdout: clip(stdout, cfg.maxOutputChars),
        stderr: clip(stderr, Math.floor(cfg.maxOutputChars / 2)),
        timed_out: timedOut,
        duration_ms: Date.now() - started,
        disk_mb: Math.round(disk),
        ...(disk > cfg.maxMb ? { warning: `folder kerja ${Math.round(disk)} MB melebihi batas ${cfg.maxMb} MB; hapus file yang tidak perlu` } : {}),
      });
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      resolve({ error: `gagal menjalankan kandang: ${error.message}` });
    });
  });
}

/** Path di dalam kandang (/work/…, relatif ke /work, atau ~/…) → path host; null bila keluar folder kerja. */
function hostPath(chatId, inside) {
  const workdir = workdirFor(chatId);
  let value = String(inside || "").trim().replace(/^~(?=\/|$)/, "/work");
  if (!value) return null;
  if (!value.startsWith("/")) value = `/work/${value}`;
  const normalized = path.posix.normalize(value);
  if (normalized !== "/work" && !normalized.startsWith("/work/")) return null;
  const resolved = path.resolve(workdir, `.${normalized.slice("/work".length) || "/"}`);
  if (resolved !== workdir && !resolved.startsWith(workdir + path.sep)) return null;
  // Symlink yang menunjuk keluar folder kerja (dibuat dari dalam kandang) ditolak.
  try {
    const real = fs.realpathSync(resolved);
    if (real !== fs.realpathSync(workdir) && !real.startsWith(fs.realpathSync(workdir) + path.sep)) return null;
  } catch {}
  return resolved;
}

function readFile({ chatId, filePath, offset = 0, limit = 20_000 } = {}) {
  const file = hostPath(chatId, filePath);
  if (!file) return { error: "path harus di dalam /work" };
  if (!fs.existsSync(file)) return { error: "file tidak ada" };
  const stat = fs.statSync(file);
  if (stat.isDirectory()) return { error: "itu folder; pakai exec ls" };
  const buffer = fs.readFileSync(file);
  if (buffer.subarray(0, 8000).includes(0)) return { error: "file biner; olah lewat exec", size: stat.size };
  const text = buffer.toString("utf8");
  const start = Math.max(0, Number(offset) || 0);
  const max = Math.min(50_000, Math.max(100, Number(limit) || 20_000));
  return { path: filePath, size: stat.size, content: text.slice(start, start + max), ...(start + max < text.length ? { next_offset: start + max } : {}) };
}

function writeFile({ chatId, filePath, content = "" } = {}) {
  const file = hostPath(chatId, filePath);
  if (!file) return { error: "path harus di dalam /work" };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, String(content));
  return { ok: true, path: `/work/${path.relative(workdirFor(chatId), file)}`, bytes: Buffer.byteLength(String(content)) };
}

const KIND_BY_EXT = {
  ".png": ["image", "image/png"], ".jpg": ["image", "image/jpeg"], ".jpeg": ["image", "image/jpeg"], ".webp": ["image", "image/webp"],
  ".mp4": ["video", "video/mp4"], ".gif": ["image", "image/gif"],
  ".mp3": ["audio", "audio/mpeg"], ".ogg": ["audio", "audio/ogg; codecs=opus"], ".m4a": ["audio", "audio/mp4"], ".wav": ["audio", "audio/wav"],
};
const DOC_MIME = {
  ".pdf": "application/pdf", ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".csv": "text/csv", ".txt": "text/plain", ".md": "text/markdown", ".json": "application/json", ".zip": "application/zip", ".html": "text/html",
};

/** File kandang → item outbox (dikirim ke chat setelah hasil akhir). */
function outboxItem({ chatId, filePath, as = "auto" } = {}) {
  const file = hostPath(chatId, filePath);
  if (!file || !fs.existsSync(file) || fs.statSync(file).isDirectory()) return { error: "file tidak ada di /work" };
  const size = fs.statSync(file).size;
  if (size > 16 * 1_048_576) return { error: "file lebih dari 16 MB; kompres dulu" };
  if (!size) return { error: "file kosong" };
  const ext = path.extname(file).toLowerCase();
  const name = path.basename(file);
  if (as === "sticker") return { item: { path: file, name, kind: "sticker" } };
  if (as === "document" || (!KIND_BY_EXT[ext] && as === "auto")) return { item: { path: file, name, kind: "document", mime: DOC_MIME[ext] || "application/octet-stream" } };
  const [kind, mime] = KIND_BY_EXT[ext] || ["document", "application/octet-stream"];
  return { item: { path: file, name, kind: as === "gif" ? "gif" : kind, mime } };
}

/** Salin buffer dari chat (media/dokumen) ke /work/inbox. */
function importBuffer({ chatId, buffer, fileName }) {
  const workdir = workdirFor(chatId);
  const safe = String(fileName || "file").replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 80) || "file";
  const target = path.join(workdir, "inbox", safe);
  fs.writeFileSync(target, buffer);
  return `/work/inbox/${safe}`;
}

// Subagent harus bisa MELIHAT hasil kerjanya (kasus 22 Des: memotong lembar stiker 12× tanpa
// pernah melihat hasil potongan, lalu menyerah). Gambar diperkecil maks 1024 px → data URL.
const IMAGE_EXT = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp", ".tif", ".tiff", ".avif"]);
async function imagePart({ chatId, filePath } = {}) {
  const file = hostPath(chatId, filePath);
  if (!file || !fs.existsSync(file) || fs.statSync(file).isDirectory()) return { error: `${filePath}: file tidak ada di /work` };
  if (!IMAGE_EXT.has(path.extname(file).toLowerCase())) return { error: `${filePath}: bukan gambar (png/jpg/webp/gif); untuk video ambil frame dulu dengan ffmpeg` };
  if (fs.statSync(file).size > 40 * 1_048_576) return { error: `${filePath}: lebih dari 40 MB` };
  try {
    const sharp = require("sharp");
    const image = sharp(file, { animated: false, limitInputPixels: 100_000_000 });
    const meta = await image.metadata();
    // Latar kotak-kotak abu supaya bagian transparan kelihatan transparan.
    const buffer = await image.resize({ width: 1024, height: 1024, fit: "inside", withoutEnlargement: true }).flatten({ background: "#bfbfbf" }).png().toBuffer();
    return { part: { type: "image_url", image_url: { url: `data:image/png;base64,${buffer.toString("base64")}` } }, width: meta.width, height: meta.height, hasAlpha: Boolean(meta.hasAlpha) };
  } catch (error) {
    return { error: `${filePath}: gambar tidak bisa dibaca (${error.message})` };
  }
}

/** File di /work/out yang dibuat sejak `since` (path /work/…), supaya Grad bisa mengambil yang lupa diserahkan. */
function recentOutputs({ chatId, since = 0, limit = 40 } = {}) {
  const root = path.join(workdirFor(chatId), "out");
  const list = [];
  for (const entry of fs.readdirSync(root, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const full = path.join(entry.parentPath || entry.path, entry.name);
    const at = fs.statSync(full).mtimeMs;
    if (at >= since) list.push({ path: `/work/out/${path.relative(root, full)}`, at });
  }
  return list.sort((a, b) => b.at - a.at).slice(0, limit).map((item) => item.path).sort();
}

/**
 * Lembar kontak bernomor dari file gambar hasil, supaya Grad MELIHAT hasil kerja subagent
 * sebelum menyampaikannya. @param items [{path, name, kind}] @returns part image_url | null
 */
async function contactSheet(items) {
  const images = (items || []).filter((item) => IMAGE_EXT.has(path.extname(item.path).toLowerCase()) && fs.existsSync(item.path)).slice(0, 20);
  if (!images.length) return null;
  try {
    const sharp = require("sharp");
    const cell = images.length === 1 ? 900 : images.length <= 4 ? 480 : 256;
    const columns = Math.min(images.length, images.length <= 4 ? 2 : 4);
    const layers = [];
    for (const [index, item] of images.entries()) {
      const left = (index % columns) * (cell + 8) + 4;
      const top = Math.floor(index / columns) * (cell + 34) + 4;
      // Tanpa bantalan: pita abu-abu dari fit "contain" pernah dikira cacat gambar oleh Grad
      // (22 Des: hasil anime yang bagus ditolak dua kali). Transparan = kotak-kotak.
      const fitted = await sharp(item.path, { animated: false, limitInputPixels: 100_000_000 }).resize({ width: cell, height: cell, fit: "inside" }).ensureAlpha().png().toBuffer({ resolveWithObject: true }).catch(() => null);
      if (fitted) {
        const { width, height } = fitted.info;
        const board = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><defs><pattern id="c" width="16" height="16" patternUnits="userSpaceOnUse"><rect width="16" height="16" fill="#e4e4e4"/><path d="M0 0h8v8H0zM8 8h8v8H8z" fill="#bdbdbd"/></pattern></defs><rect width="100%" height="100%" fill="url(#c)"/></svg>`);
        const input = await sharp(board).composite([{ input: fitted.data }]).png().toBuffer();
        layers.push({ input, left: left + Math.floor((cell - width) / 2), top: top + Math.floor((cell - height) / 2) });
      }
      const name = item.name.slice(0, 34).replace(/[<>&"']/g, "_");
      layers.push({ input: Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${cell}" height="26"><text x="2" y="18" font-size="15" font-family="DejaVu Sans" fill="#111">${index + 1}. ${name}</text></svg>`), left, top: top + cell });
    }
    const rows = Math.ceil(images.length / columns);
    const buffer = await sharp({ create: { width: columns * (cell + 8), height: rows * (cell + 34) + 4, channels: 3, background: "#ffffff" } }).composite(layers).jpeg({ quality: 85 }).toBuffer();
    return { type: "image_url", image_url: { url: `data:image/jpeg;base64,${buffer.toString("base64")}` } };
  } catch (error) {
    console.warn("[SUBAGENT] lembar kontak gagal dibuat:", String(error.message).slice(0, 120));
    return null;
  }
}

module.exports = { bwrapArgs, contactSheet, exec, hostPath, imagePart, importBuffer, isAvailable, kandangConfig, outboxItem, readFile, recentOutputs, tidy, workdirFor, writeFile, _reset: () => { availability = null; } };
