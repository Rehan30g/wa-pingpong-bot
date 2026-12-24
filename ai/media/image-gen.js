// Buat/edit gambar lewat OpenRouter (Nano Banana). Khusus grup di allowlist,
// dengan jatah harian per grup (hari WIT) yang bertahan saat restart.
const fs = require("node:fs");
const path = require("node:path");
const { createOpenRouterClient } = require("../providers/openrouter-client");
const { witDay } = require("../memory-store");

// Grup yang diizinkan hanya dari IMAGE_GEN_GROUPS di .env (kosong = tidak ada), 10 gambar per hari.
const DEFAULT_GROUPS = "";
const MAX_SOURCES = 8;
const ASPECT_RATIOS = ["1:1", "2:3", "3:2", "3:4", "4:3", "4:5", "5:4", "9:16", "16:9", "21:9"];
const RULES = "Aturan wajib: tolak konten seksual atau ketelanjangan, apa pun yang menyeksualkan anak, editan yang merendahkan/mempermalukan orang di foto, dan pemalsuan bukti (tangkapan layar chat, struk, dokumen, berita). Koran, majalah, atau poster parodi soal obrolan teman BOLEH asal jelas lelucon, nama medianya karangan (bukan media asli), dan tidak menuduh orang berbuat jahat. Kalau menolak, jawab dengan teks alasan singkat tanpa gambar.";

const config = () => ({
  model: process.env.IMAGE_GEN_MODEL || "google/gemini-nano-banana-3",
  groups: String(process.env.IMAGE_GEN_GROUPS || DEFAULT_GROUPS).split(",").map((s) => s.trim()).filter(Boolean),
  limit: Math.max(0, Number(process.env.IMAGE_GEN_DAILY_LIMIT ?? 10) || 0),
  stateFile: path.resolve(process.env.IMAGE_GEN_STATE_FILE || "./data/image-gen.json"),
});

const allowed = (chatId) => config().groups.includes(chatId);

function readState() {
  const day = witDay(Date.now());
  try {
    const saved = JSON.parse(fs.readFileSync(config().stateFile, "utf8"));
    if (saved.day === day) return saved;
  } catch {}
  return { day, used: {} };
}

// Dipakai sinkron (baca-ubah-tulis tanpa await) supaya permintaan bersamaan tidak melewati jatah.
function addUsage(chatId, delta) {
  const state = readState();
  state.used[chatId] = Math.max(0, (state.used[chatId] || 0) + delta);
  fs.mkdirSync(path.dirname(config().stateFile), { recursive: true });
  fs.writeFileSync(config().stateFile, JSON.stringify(state));
  return state.used[chatId];
}

const remaining = (chatId) => Math.max(0, config().limit - (readState().used[chatId] || 0));

// Hanya gambar diam yang dipahami model; dikenali dari isi, bukan nama file.
function imageMime(buffer) {
  if (buffer?.length < 12) return null;
  if (buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (buffer[0] === 0xff && buffer[1] === 0xd8) return "image/jpeg";
  if (buffer.toString("ascii", 0, 4) === "RIFF" && buffer.toString("ascii", 8, 12) === "WEBP") return "image/webp";
  return null;
}

async function generateImage({ chatId, prompt, images = [], aspectRatio, transparent = false, outDir, client, addCost }) {
  if (!allowed(chatId)) return { error: "buat gambar tidak tersedia di chat ini" };
  const { limit, model } = config();
  if (remaining(chatId) <= 0) return { error: `jatah gambar hari ini sudah habis (${limit}/hari), reset jam 00.00 WIT` };
  addUsage(chatId, 1);
  let done = false;
  try {
    const content = [{ type: "text", text: `${RULES}\n\nPermintaan: ${prompt}${transparent ? "\n\nLatar HARUS transparan asli (alpha channel PNG): tanpa warna latar, tanpa pola kotak-kotak." : ""}` }, ...images.map(({ buffer, mime }) => ({ type: "image_url", image_url: { url: `data:${mime};base64,${buffer.toString("base64")}` } }))];
    const http = client || createOpenRouterClient({ timeoutMs: 150_000, maxRetries: 0 });
    const data = await http.post("/api/v1/chat/completions", {
      model,
      messages: [{ role: "user", content }],
      modalities: ["image", "text"],
      usage: { include: true },
      // Owner 15 Des 2026: 1K saja, lebih murah dan lebih ringan diunggah.
      image_config: { image_size: "1K", ...(aspectRatio ? { aspect_ratio: aspectRatio } : {}),
        // Owner 22 Des: Nano Banana 3 punya latar transparan bawaan (diuji: PNG ber-alpha, ±11 dtk, ±$0,037).
        ...(transparent ? { background: "transparent", output_format: "png" } : {}) },
    });
    addCost?.(Number(data?.usage?.cost) || 0);
    const message = data?.choices?.[0]?.message;
    const url = message?.images?.[0]?.image_url?.url || "";
    const match = /^data:(image\/(png|jpeg|webp));base64,(.+)$/s.exec(url);
    if (!match) return { error: `gambar tidak dibuat: ${String(message?.content || "model tidak mengembalikan gambar").slice(0, 200)}` };
    const buffer = Buffer.from(match[3], "base64");
    const name = `edit_img_${Date.now()}.${match[2] === "jpeg" ? "jpg" : match[2]}`;
    fs.mkdirSync(outDir, { recursive: true });
    const file = path.join(outDir, name);
    fs.writeFileSync(file, buffer);
    done = true;
    return { file: { kind: "image", path: file, name, mime: match[1], size: buffer.length }, remaining: remaining(chatId) };
  } finally {
    if (!done) addUsage(chatId, -1); // gagal tidak memakan jatah
  }
}

module.exports = { ASPECT_RATIOS, MAX_SOURCES, allowed, remaining, imageMime, generateImage, config };
