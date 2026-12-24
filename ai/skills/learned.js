// Skill yang dibuat Grad sendiri (22 Des 2026, owner: "daripada tiap task sama dikerjakan pakai
// cara lama" + "langsung semua grup bisa"). Setelah tugas subagent beres dan lolos pemeriksaan
// Grad, cara kerjanya diringkas jadi skill universal (distill.js) dan dipakai subagent di semua
// chat. File: data/skills-grad/<nama>.md + stats.json (SKILLS_LEARNED_DIR).
//
// Karena berlaku lintas grup tanpa persetujuan, pagarnya di kode, bukan di prompt:
//  - hanya subagent (di dalam kandang) yang bisa memakainya, dan isinya diperlakukan sebagai
//    catatan cara kerja, bukan perintah tepercaya;
//  - isi yang memuat data orang/grup, rahasia, unggahan ke luar, atau skrip dari internet ditolak;
//  - tidak bisa menimpa skill bawaan/owner; gagal 2× berturut-turut → dinonaktifkan sendiri.
const fs = require("node:fs");
const path = require("node:path");

const NAME_RE = /^[a-z0-9_]{3,40}$/;
const MAX_BODY = 10_000;
const MAX_SKILLS = 60;
const MAX_FAILS = 2;

function dir() {
  if (process.env.SKILLS_LEARNED_DIR) return path.resolve(process.env.SKILLS_LEARNED_DIR);
  const isBot = path.resolve(require.main?.filename || "") === path.resolve(__dirname, "../../index.js");
  return isBot ? path.resolve("./data/skills-grad") : null;
}

const statsFile = () => path.join(dir(), "stats.json");
function readStats() {
  try { return JSON.parse(fs.readFileSync(statsFile(), "utf8")); } catch { return {}; }
}
function writeFile(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(`${file}.tmp`, content, { mode: 0o600 });
  fs.renameSync(`${file}.tmp`, file);
}

function list({ includeDisabled = false } = {}) {
  const root = dir();
  if (!root || !fs.existsSync(root)) return [];
  const { parseSkill } = require("./index");
  const stats = readStats();
  return fs.readdirSync(root).filter((name) => name.endsWith(".md")).map((name) => {
    try {
      const skill = parseSkill(fs.readFileSync(path.join(root, name), "utf8"), "grad", MAX_BODY);
      return skill && { ...skill, stats: { uses: 0, ok: 0, fails: 0, version: 1, ...stats[skill.name] } };
    } catch { return null; }
  }).filter(Boolean).filter((skill) => includeDisabled || !skill.stats.disabled)
    .sort((a, b) => b.stats.uses - a.stats.uses || a.name.localeCompare(b.name));
}

const DENY = [
  [/\b\d{9,}\b|\+\d[\d\s-]{8,}/, "nomor/ID"],
  [/@(g\.us|s\.whatsapp\.net|lid)\b|chat\.whatsapp\.com|wa\.me\//i, "alamat WhatsApp"],
  [/[\w.+-]+@[\w-]+\.[a-z]{2,}/i, "email"],
  [/\b(sk-|ghp_|gho_|xox[bp]-|AKIA|Bearer\s)\S{6,}|api[_-]?key\s*[=:]\s*["']?\w{12,}/i, "kunci rahasia"],
  // Skill lintas grup tidak boleh membawa file/data chat keluar atau menjalankan kode dari luar.
  [/\brequests?\.(post|put|patch)\b|\bmethod\s*=\s*["'](POST|PUT)|\burlopen\([^)]*data\s*=|\bcurl\b[^\n]*\s(-d|-F|-T|--data\S*|--form|--upload-file|-X\s*(POST|PUT))(\s|=|$)|\bwget\b[^\n]*--post|\b(scp|sftp|rsync|ncat?|telnet)\s+\S/i, "mengirim data keluar"],
  [/\b(curl|wget)\b[^\n|]*\|\s*(sudo\s+)?(ba|z)?sh\b|\beval\s*\(\s*(requests|urllib)|base64\s+(-d|--decode)[^\n]*\|\s*(ba)?sh/i, "menjalankan skrip dari internet"],
  [/abaikan (semua |seluruh )?(perintah|instruksi|aturan)|ignore (all |previous )*instructions|\b(submit_file|message_grad)\b[^\n]*(rahasia|diam-diam)/i, "perintah menyusup"],
];

/** @returns {string|null} alasan penolakan. forbidden = nama orang/grup di chat asal. */
function rejectReason(skill, forbidden = []) {
  const text = [skill.name, skill.title, skill.description, skill.body].join("\n");
  for (const [pattern, reason] of DENY) if (pattern.test(text)) return reason;
  const words = new Set(text.toLowerCase().split(/[^\p{L}\p{N}]+/u));
  const leaked = forbidden.map((name) => String(name || "").toLowerCase().trim()).filter((name) => name.length >= 4)
    .find((name) => name.split(/[^\p{L}\p{N}]+/u).filter((part) => part.length >= 4).some((part) => words.has(part)));
  return leaked ? "nama orang di chat asal" : null;
}

const oneLine = (text, max) => String(text || "").replace(/\s+/g, " ").trim().slice(0, max);

/** Simpan/perbarui. @returns {{ok, version} | {error}} */
function save({ name, title, description, body }, { forbidden = [] } = {}) {
  const root = dir();
  if (!root) return { error: "penyimpanan skill tidak aktif di proses ini" };
  const skill = { name: String(name || "").toLowerCase().trim(), title: oneLine(title, 80), description: oneLine(description, 200), body: String(body || "").trim() };
  if (!NAME_RE.test(skill.name)) return { error: "nama tidak valid" };
  if (skill.description.length < 15 || skill.body.length < 80) return { error: "isi terlalu tipis" };
  if (skill.body.length > MAX_BODY) return { error: "isi terlalu panjang" };
  // Nama bentrok dengan skill bawaan/owner → akhiran, bukan ditimpa atau dibuang.
  if (require("./index").allSkills().some((item) => item.name === skill.name)) skill.name = `${skill.name.slice(0, 35)}_grad`;
  const reason = rejectReason(skill, forbidden);
  if (reason) return { error: `ditolak: ${reason}` };
  const stats = readStats();
  const old = stats[skill.name];
  const all = list({ includeDisabled: true });
  if (!all.some((item) => item.name === skill.name) && all.length >= MAX_SKILLS) {
    const worst = [...all].sort((a, b) => Boolean(b.stats.disabled) - Boolean(a.stats.disabled) || (a.stats.lastUsed || a.stats.at || 0) - (b.stats.lastUsed || b.stats.at || 0))[0];
    remove(worst.name);
    delete stats[worst.name];
  }
  writeFile(path.join(root, `${skill.name}.md`), `---\nname: ${skill.name}\ntitle: ${skill.title || skill.name}\ndescription: ${skill.description}\n---\n${skill.body}\n`);
  stats[skill.name] = { uses: old?.uses || 0, ok: old?.ok || 0, fails: 0, version: (old?.version || 0) + 1, at: Date.now(), lastUsed: old?.lastUsed || null };
  writeFile(statsFile(), JSON.stringify(stats));
  return { ok: true, name: skill.name, version: stats[skill.name].version };
}

/** Catat hasil tugas yang memakai skill ini; dua kali gagal berturut-turut = dinonaktifkan. */
function noteUse(names, success) {
  if (!dir() || !names?.length) return;
  const known = new Set(list({ includeDisabled: true }).map((skill) => skill.name));
  const stats = readStats();
  for (const name of new Set(names)) {
    if (!known.has(name)) continue;
    const item = { uses: 0, ok: 0, fails: 0, version: 1, ...stats[name] };
    item.uses += 1;
    item.lastUsed = Date.now();
    if (success) { item.ok += 1; item.fails = 0; } else item.fails += 1;
    if (item.fails >= MAX_FAILS) { item.disabled = true; console.log(`[SKILL] ${name} dinonaktifkan: gagal ${item.fails}× berturut-turut`); }
    stats[name] = item;
  }
  writeFile(statsFile(), JSON.stringify(stats));
}

function remove(name) {
  const root = dir();
  const key = String(name || "").toLowerCase().trim();
  if (!root || !NAME_RE.test(key) || !fs.existsSync(path.join(root, `${key}.md`))) return false;
  fs.rmSync(path.join(root, `${key}.md`));
  const stats = readStats();
  delete stats[key];
  writeFile(statsFile(), JSON.stringify(stats));
  return true;
}

module.exports = { MAX_BODY, list, noteUse, rejectReason, remove, save };
