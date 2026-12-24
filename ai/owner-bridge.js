// Jembatan pribadi owner ↔ claude-vps (/home/ubuntu/claude-vps):
// "/claude <perintah>" di DM owner diteruskan ke server, dan server mengirim
// hasil/notifikasi balik lewat http://127.0.0.1:7788/kirim. Tujuan kirim selalu owner.
const http = require("http");
const fs = require("fs");
const crypto = require("crypto");
const path = require("path");

const TOKEN_FILE = "/home/ubuntu/claude-vps/.token";
const FILES_DIR = path.resolve(__dirname, "../data/kirim-owner");
const SERVER_URL = "http://127.0.0.1:8765/tanya";

function token() {
  try { return fs.readFileSync(TOKEN_FILE, "utf8").trim(); } catch { return ""; }
}

async function handleClaudeCommand({ sock, jid, text, fromOwner, isGroup }) {
  const match = /^\/claude(?:\s+([\s\S]*))?$/i.exec(String(text || "").trim());
  if (!match) return false;
  // Bukan owner atau di grup: diam, dan jangan diteruskan ke AI.
  if (!fromOwner || isGroup) return true;
  const prompt = (match[1] || "").trim();
  const reply = (t) => sock.sendMessage(jid, { text: t });
  if (!prompt) {
    await reply("Pakai: /claude <perintah>, atau /claude baru untuk mulai obrolan baru. Mode baca saja.");
    return true;
  }
  try {
    const baru = prompt.toLowerCase() === "baru";
    const res = await fetch(SERVER_URL, { method: "POST", headers: { Authorization: `Bearer ${token()}` }, body: JSON.stringify(baru ? { baru: true } : { text: prompt }), signal: AbortSignal.timeout(10_000) });
    const body = await res.json();
    if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
    await reply(baru ? "Obrolan Claude dimulai baru." : "⏳ Diteruskan ke Claude…");
  } catch (error) {
    await reply(`Claude belum bisa dihubungi: ${error.message}`);
  }
  return true;
}

let server = null;
// getTarget() → { sock, owner } saat WA tersambung, atau null.
function startOwnerBridge(getTarget, { port = 7788, getToken = token, filesDir = FILES_DIR } = {}) {
  if (server) return server;
  const hash = (s) => crypto.createHash("sha256").update(s).digest();
  server = http.createServer((req, res) => {
    const end = (code) => { res.writeHead(code); res.end(); };
    const secret = getToken();
    if (!secret || req.headers.origin || !crypto.timingSafeEqual(hash(req.headers.authorization || ""), hash(`Bearer ${secret}`))) return end(401);
    if (req.method !== "POST" || !["/kirim", "/kirim-file"].includes(req.url)) return end(404);
    let raw = "";
    req.on("data", (d) => { raw += d; if (raw.length > 100_000) req.destroy(); });
    req.on("end", async () => {
      try {
        const body = JSON.parse(raw);
        const target = getTarget();
        if (req.url === "/kirim-file") {
          // Hanya nama file di FILES_DIR (bukan path), supaya jembatan ini tidak bisa mengirim file lain.
          const name = String(body.name || "");
          const file = path.join(filesDir, name);
          if (!name || name !== path.basename(name) || name.startsWith(".") || !fs.existsSync(file) || !fs.lstatSync(file).isFile()) return end(400);
          if (!target?.sock || !target.owner) return end(503);
          await target.sock.sendMessage(`${target.owner}@s.whatsapp.net`, { document: { url: file }, fileName: name, mimetype: name.endsWith(".zip") ? "application/zip" : "application/octet-stream", caption: String(body.caption || "").slice(0, 900) || undefined });
          return end(200);
        }
        const text = String(body.text || "").trim();
        if (!text) return end(400);
        if (!target?.sock || !target.owner) return end(503);
        for (let i = 0; i < Math.min(text.length, 14_000); i += 3500) {
          await target.sock.sendMessage(`${target.owner}@s.whatsapp.net`, { text: text.slice(i, i + 3500) });
        }
        end(200);
      } catch (error) {
        console.warn("[JEMBATAN] Gagal mengirim:", error.message);
        end(500);
      }
    });
  });
  server.on("error", (error) => console.warn("[JEMBATAN] Tidak aktif:", error.message));
  server.listen(port, "127.0.0.1");
  server.unref();
  return server;
}

module.exports = { handleClaudeCommand, startOwnerBridge };
