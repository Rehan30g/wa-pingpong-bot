// Memori grup sebagai BUTIR (22 Des 2026). Dulu seluruh teks memori ditulis ulang model tiap
// pemadatan: detail hanyut sedikit demi sedikit, dan di grup terbesar mentok 8.000 karakter lalu
// ekornya terpotong diam-diam. Kini model hanya mengirim perubahan (tambah/ubah/hapus); butir
// yang tidak disebut tetap utuh kata per kata. Urutan tetap (id naik) supaya awalan prompt stabil.
const KINDS = ["orang", "keputusan", "janji", "fakta", "topik"];
const MAX_ITEMS = 70;
const MAX_TEXT = 240;
const MAX_TOTAL = 7_000;
// Yang dibuang duluan saat penuh: topik lalu fakta; janji & keputusan paling akhir.
const DROP_ORDER = { topik: 0, fakta: 1, orang: 2, janji: 3, keputusan: 4 };

const clean = (text) => String(text || "").replace(/\s+/g, " ").trim().slice(0, MAX_TEXT);
const size = (items) => items.reduce((sum, item) => sum + item.text.length + 14, 0);

/** Terapkan perubahan dari model. Operasi yang tidak sah dilewati, bukan menggagalkan semuanya. */
function applyOps(items = [], ops = [], now = Date.now()) {
  const next = items.map((item) => ({ ...item }));
  let nextId = Math.max(0, ...items.map((item) => item.id)) + 1;
  for (const op of ops) {
    const text = clean(op?.text);
    const kind = KINDS.includes(op?.kind) ? op.kind : "fakta";
    // "add" tidak memakai id dari model (sering 0 atau menabrak butir lama).
    const index = op?.op === "add" ? -1 : next.findIndex((item) => item.id === Number(op?.id));
    if (op?.op === "remove" && index >= 0) next.splice(index, 1);
    else if (op?.op === "update" && index >= 0 && text) next[index] = { ...next[index], text, kind, at: now };
    else if ((op?.op === "add" || op?.op === "update") && index < 0 && text.length >= 6) {
      const same = next.find((item) => item.text.toLowerCase() === text.toLowerCase());
      if (same) same.at = now;
      else next.push({ id: nextId++, kind, text, at: now });
    }
  }
  while (next.length > MAX_ITEMS || size(next) > MAX_TOTAL) {
    const victim = [...next].sort((a, b) => DROP_ORDER[a.kind] - DROP_ORDER[b.kind] || a.at - b.at)[0];
    next.splice(next.indexOf(victim), 1);
  }
  return next;
}

function render(items = []) {
  return items.map((item) => `- (${item.kind}) ${item.text}`).join("\n");
}

module.exports = { KINDS, applyOps, render };
