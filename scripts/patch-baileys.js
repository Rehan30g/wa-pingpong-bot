// Tambalan kecil Baileys 6.7.x untuk suara polling (28 Nov, izin owner).
// Klien resmi, whatsmeow, dan Baileys PR #2870 menandai pesan suara polling dengan
// decrypt-fail="hide" di node <enc>; Baileys 6.7.x hanya melakukannya untuk pin, dan node
// skmsg (grup) tidak membawa atribut tambahan sama sekali (upstream master sudah).
// Idempoten; dijalankan otomatis setelah `npm install` (postinstall).
const fs = require("fs");
const path = require("path");

const file = path.join(__dirname, "..", "node_modules", "@whiskeysockets", "baileys", "lib", "Socket", "messages-send.js");
const MARK = "/* grad-patch:poll-vote */";

const EDITS = [
  {
    from: "if (normalizeMessageContent(message)?.pinInChatMessage) {",
    to: `if (normalizeMessageContent(message)?.pinInChatMessage || normalizeMessageContent(message)?.pollUpdateMessage) { ${MARK}`,
  },
  {
    from: "attrs: { v: '2', type: 'skmsg' },",
    to: `attrs: { v: '2', type: 'skmsg', ...extraAttrs }, ${MARK}`,
  },
];

function patch() {
  if (!fs.existsSync(file)) {
    console.warn("[PATCH] Baileys tidak ditemukan, dilewati");
    return false;
  }
  let source = fs.readFileSync(file, "utf8");
  if (source.includes(MARK)) {
    console.log("[PATCH] Baileys sudah ditambal (suara polling)");
    return true;
  }
  for (const edit of EDITS) {
    const count = source.split(edit.from).length - 1;
    if (count !== 1) {
      console.warn(`[PATCH] pola tidak ditemukan tepat sekali (${count}×), Baileys tidak ditambal: ${edit.from}`);
      return false;
    }
    source = source.replace(edit.from, edit.to);
  }
  fs.writeFileSync(file, source);
  console.log("[PATCH] Baileys ditambal: decrypt-fail=hide untuk suara polling");
  return true;
}

if (require.main === module) process.exitCode = patch() ? 0 : 1;
module.exports = { patch };
