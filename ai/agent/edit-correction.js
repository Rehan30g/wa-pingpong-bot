// Pesan diedit SETELAH Grad menjawabnya → Grad mengedit balasannya sendiri, diam-diam.
// Owner 23 Des 2026: "diam-diam dikoreksi, bukan langsung kirim pesan … bakal terasa kayak spam".
// Tidak pernah mengirim pesan baru: hanya mengubah bubble lama, atau tidak melakukan apa-apa.
//
// Saringan berlapis, dari yang gratis: salah ketik (kode) → Grad memang pernah menjawab pesan itu
// → decision model ("balasan lama masih benar?") → baru Grad menulis ulang.

const MAX_AGE_MS = 14 * 60_000; // WhatsApp menolak edit pesan yang lebih tua dari 15 menit
const SETTLE_MS = Number(process.env.EDIT_SETTLE_MS ?? 2_500); // orang sering mengedit 2–3× beruntun
const MAX_PER_MESSAGE = 5;
const ALLOWED_TOOLS = new Set(["search_chat", "recall", "web_search", "schedule", "list_schedules", "cancel_schedule", "remember", "forget", "note_read", "note_write", "note_list", "stay_silent"]);

const wordsOf = (text) => String(text || "").toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, " ").split(/\s+/).filter(Boolean);
const squeeze = (word) => word.replace(/(.)\1+/g, "$1");
function isSubsequence(short, long) {
  let i = 0;
  for (const char of long) if (char === short[i]) i += 1;
  return i === short.length;
}
// "jm"→"jam", "bsok"→"besok", "beosk"→"besok" = salah ketik; "besok"→"lusa", "4"→"5", "ada"→"ga ada" = isi berubah.
function sameWord(a, b) {
  const [x, y] = [squeeze(a), squeeze(b)];
  if (x === y) return true;
  if (/\d/.test(a + b)) return false;
  const [short, long] = x.length <= y.length ? [x, y] : [y, x];
  if (short.length >= 2 && long.length - short.length <= 2 && short[0] === long[0] && isSubsequence(short, long)) return true;
  return x.length >= 4 && x.length === y.length && x[0] === y[0] && [...x].sort().join("") === [...y].sort().join("");
}
function onlyTypo(before, after) {
  const [a, b] = [wordsOf(before), wordsOf(after)];
  return a.length === b.length && a.every((word, index) => sameWord(word, b[index]));
}

/** Bubble balasan Grad untuk pesan itu: [{ key, text }]. */
function repliesTo(history, original) {
  const answered = history.filter((item) => item.is_bot && Number.isInteger(item.answers) && item.answers >= original.entry_id);
  if (!answered.length) return [];
  const target = Math.min(...answered.map((item) => item.answers));
  // Pesan beruntun digabung debounce: balasannya tercatat untuk pesan terakhir di jendela itu.
  if (target !== original.entry_id) {
    const last = history.find((item) => item.entry_id === target);
    if (!last || last.sender_id !== original.sender_id || last.at - original.at > 15_000) return [];
  }
  return answered.filter((item) => item.answers === target && !/^\[/.test(item.text))
    .flatMap((item) => (item.parts?.length ? item.parts : [{ key: item.message_key, text: item.text }]).map((part, index) => ({ key: part.key, text: item.current?.[index] ?? part.text, item, index })))
    .filter((part) => part.key?.id);
}

// Jumlah bubble harus sama dengan yang sudah terkirim: kelebihan digabung ke yang terakhir.
function fitBubbles(bubbles, count) {
  if (bubbles.length <= count) return bubbles;
  return [...bubbles.slice(0, count - 1), bubbles.slice(count - 1).join("\n")];
}

const latest = new Map(); // kunci pesan → token edit terakhir
const counts = new Map();

/**
 * deps (dari group-agent): getHistory, remember, decide, rewrite, activeLoop, background.
 * @returns {Promise<string>} hasil untuk log
 */
async function correct({ historyKey, chatId, messageId, noted, sock, deps, settleMs = SETTLE_MS }) {
  const history = () => deps.getHistory(historyKey);
  const original = history().find((item) => item.message_key?.id === messageId && item !== noted);
  if (!original || !noted) return "tidak_dikenal";
  const edited = /jadi: "([\s\S]*)"\]$/.exec(noted.text)?.[1] || "";
  const before = original.edited_text ?? original.text;
  original.edited_text = edited;
  if (onlyTypo(before, edited)) return "salah_ketik";
  // Masih dikerjakan subagent → arahan baru, tanpa pesan apa pun.
  const task = deps.background.taskFor(chatId, messageId);
  if (task) return task.status === "running" && deps.background.steer(task, edited) ? "diteruskan_ke_subagent" : "tugas_sudah_selesai";
  // Grad masih menyusun balasannya → drafnya yang disesuaikan.
  const loop = deps.activeLoop(historyKey);
  if (loop && loop.requesterId === original.sender_id) { loop.inject(noted); return "draf_disesuaikan"; }
  if (Date.now() - original.at > MAX_AGE_MS) return "terlalu_lama";
  if (!repliesTo(history(), original).length) return "belum_pernah_dijawab";

  const key = `${historyKey}|${messageId}`;
  const token = Symbol(key);
  latest.set(key, token);
  if (latest.size > 300) latest.delete(latest.keys().next().value);
  if (settleMs) await new Promise((resolve) => setTimeout(resolve, settleMs));
  const stale = () => latest.get(key) !== token || original.deleted;
  if (stale()) return "diganti_edit_lain";
  if ((counts.get(key) || 0) >= MAX_PER_MESSAGE) return "terlalu_sering";

  const parts = repliesTo(history(), original);
  const oldReply = parts.map((part) => part.text);
  const outdated = await deps.decide({ original, before, edited, oldReply });
  deps.onDecided?.(); // centang biru: sudah dibaca dan dinilai
  if (!outdated) return "balasan_masih_benar";
  if (stale()) return "diganti_edit_lain";
  // "Sedang mengetik…" selama menulis ulang, supaya perubahan di bubble lama tidak tiba-tiba.
  await deps.typing?.("composing");
  const keepTyping = setInterval(() => deps.typing?.("composing"), 8_000);
  keepTyping.unref?.();
  try {
    return await rewriteReply();
  } finally {
    clearInterval(keepTyping);
    await deps.typing?.("paused");
  }

  async function rewriteReply() {
    const result = await deps.rewrite({ original, before, edited, oldReply, noted });
    if (stale()) return "diganti_edit_lain";
    let bubbles = (result?.bubbles?.length ? result.bubbles : [result?.text]).map((text) => String(text || "").trim()).filter(Boolean);
    if (!bubbles.length || bubbles.join("\n") === oldReply.join("\n")) return "tidak_perlu_diubah";
    bubbles = fitBubbles(bubbles, parts.length);
    counts.set(key, (counts.get(key) || 0) + 1);
    for (const [index, part] of parts.entries()) {
      if (Date.now() - part.item.at > MAX_AGE_MS) return "terlalu_lama";
      if (bubbles[index] === part.text) continue;
      // Bubble lebih yang tidak lagi berlaku ditarik; ini satu-satunya kasus selain edit.
      await sock.sendMessage(chatId, bubbles[index] ? { text: bubbles[index], edit: part.key } : { delete: part.key });
      (part.item.current ||= [])[part.index] = bubbles[index] || "";
    }
    deps.remember(historyKey, { sender: deps.botName(), senderId: "BOT", isBot: true, text: `[mengoreksi balasan #${parts[0].item.entry_id} jadi: "${bubbles.join(" / ").slice(0, 600)}"]` });
    return "dikoreksi";
  }
}

const REWRITE_NOTE = ({ original, before, edited, oldReply }) => `KOREKSI DIAM-DIAM: ${original.sender} mengedit pesan #${original.entry_id} yang sudah kamu jawab. Dulu: "${before}". Sekarang: "${edited}". Balasan lamamu:\n${oldReply.map((text, index) => `${index + 1}. ${text}`).join("\n")}\nTulis ulang balasanmu seolah dari awal menjawab versi SEKARANG; teksnya MENGGANTI balasan lama di tempatnya, bukan pesan baru. Jangan menyinggung bahwa pesannya diedit atau berubah, jangan menyapa. Tulis tepat ${oldReply.length} bagian${oldReply.length > 1 ? " dipisah [[lanjut]]" : ""}, panjangnya mirip. Kalau dari pesan lama kamu sudah membuat jadwal, pengingat, atau catatan yang sekarang salah, perbaiki dulu dengan tool-nya (batalkan yang lama, buat yang benar). Balasan lama masih tepat → jawaban KOSONG.`;

function reset() { latest.clear(); counts.clear(); }

module.exports = { ALLOWED_TOOLS, REWRITE_NOTE, correct, fitBubbles, onlyTypo, repliesTo, reset };
