// Versi klien WhatsApp untuk soket Baileys.
// Kenapa: daftar versi Baileys bisa tertinggal dari WhatsApp Web; revisi lama ditolak server dengan
// code=405 berulang (1 Des 2026: Baileys 1043857760 vs web 1056633114, bot mati ±3 jam).
// Urutan: WA_VERSION (kunci manual) > revisi terbaru WhatsApp Web bila lebih baru dari Baileys > Baileys.

function parseVersion(text) {
  const parts = String(text || "").split(".").map(Number);
  return parts.length === 3 && parts.every((n) => Number.isInteger(n) && n > 0) ? parts : null;
}

async function fetchWebRevision(fetchImpl = fetch, timeoutMs = 6000) {
  try {
    // Tanpa header User-Agent buatan: web.whatsapp.com membalas 400 untuk UA browser palsu (dicek 1 Des 2026).
    const res = await fetchImpl("https://web.whatsapp.com/sw.js", { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return null;
    const match = /client_revision\\?":\s*(\d{6,})/.exec(await res.text());
    return match ? Number(match[1]) : null;
  } catch {
    return null;
  }
}

async function resolveWaVersion({ env = process.env, baileysVersion, fetchImpl, log = console.log } = {}) {
  const pinned = parseVersion(env.WA_VERSION);
  if (pinned) return pinned;
  const base = (await baileysVersion?.().catch(() => null)) || [2, 3000, 0];
  const web = await fetchWebRevision(fetchImpl);
  if (web && web > (base[2] || 0)) {
    log(`[WA] Revisi WhatsApp Web ${web} lebih baru dari Baileys (${base[2]}), memakai ${web}`);
    return [base[0], base[1], web];
  }
  return base;
}

module.exports = { parseVersion, fetchWebRevision, resolveWaVersion };
