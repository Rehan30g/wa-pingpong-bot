// Jawaban saat tugas dihentikan batas (waktu/langkah/biaya/buntu). Kenapa (3 Des 2026, owner:
// "ga sopan bilang kerja tapi stuck, pas di-ping malah lanjut"): unduhan TikTok ditolak, run_python
// diulang ±20× sampai waktu habis, lalu Grad berjanji "nanti aku coba cara lain, nanti kukabarin"
// padahal setelah jawaban itu tidak ada yang berjalan.

const STOP_NOTE = "Pekerjaan BERHENTI TOTAL setelah jawaban ini; tidak ada yang berlanjut di belakang. Jawab sekarang tanpa tool: bilang terus terang belum berhasil dan apa yang menghalangi, kasih hasil yang sudah ada, dan bila ada satu cara yang bisa dia lakukan sendiri. Dilarang bilang masih diproses/dikerjakan, akan mencoba lagi, atau akan mengabari nanti.";

// Penjaga di kode: prompt saja tidak cukup, kalimat berisi janji dibuang.
const FALSE_PROMISE = [
  /\b(nanti|ntar|bentar lagi|sebentar lagi)\b[^.!?\n]*\b(aku|ku)\s*(coba|kabar|kirim|lanjut|cek|usaha)/i,
  /\b(nanti|ntar|bentar lagi|sebentar lagi)\b[^.!?\n]*\b(ku(coba|kabar|kirim|lanjut|cek)|dikabar)/i,
  /\b(aku|ku)\s*(coba|kabarin|kirim|lanjutin)\b[^.!?\n]*\b(nanti|ntar|bentar lagi)\b/i,
  /\b(lagi|masih|sedang)\s+(aku\s+|ku)?(proses|kerjain|kerjakan|usahain|coba)/i,
  /\btunggu\s+(bentar|sebentar|ya)\b/i,
];

const FALLBACK = "belum berhasil, dan percobaannya udah aku stop, jadi ga ada yang jalan lagi di belakang.";

function dropFalsePromises(text) {
  const lines = String(text || "").split("\n").map((line) => line
    .split(/(?<=[.!?])\s+|\s*(?=\[\[lanjut\]\])/i)
    .filter((sentence) => !FALSE_PROMISE.some((pattern) => pattern.test(sentence)))
    .join(" ")
    .trim());
  const cleaned = lines.join("\n").replace(/\n{3,}/g, "\n\n").trim();
  return cleaned.replace(/\[\[[^\]]*\]\]/g, "").trim() ? cleaned : FALLBACK;
}

module.exports = { STOP_NOTE, FALLBACK, dropFalsePromises };
