// Tag orang sungguhan di grup (27 Sep): GLM menulis "@Nama", kode mencocokkan
// nama ke anggota grup yang dikenal (riwayat + memori orang) lalu mengirim
// mention WhatsApp (teks "@<id>" + `mentions`). Tidak pernah @semua/massal.
const memoryStore = require("../memory-store");

const MAX_MENTIONS = 3;
const MASS_TAGS = new Set(["all", "semua", "semuanya", "everyone", "here", "grup", "group", "member", "members", "kalian"]);
const MENTION_PATTERN = /(^|[\s(])@([\p{L}][\p{L}\p{N}_.'-]{0,30})/gu;

// Resolver JID (dipasang index.js): nomor → JID anggota grup (bisa LID), atau null.
let jidResolver = null;
function setMentionJidResolver(fn) {
  jidResolver = typeof fn === "function" ? fn : null;
}

// Rem tag atas suruhan member (9 Des 2026, owner: Bimo sering menyuruh Grad menyampaikan hal tidak
// berguna ke orang lain dan Grad menurut): peminta non-owner hanya bisa membuat Grad men-tag orang
// yang sama sekali per TAG_THROTTLE_MS; tag berikutnya jadi nama biasa (tanpa notifikasi).
const TAG_THROTTLE_MS = 30 * 60_000;
const tagLog = new Map();

function throttleTag(groupId, requesterPhone, targetPhone, now) {
  const key = `${groupId}|${requesterPhone}|${targetPhone}`;
  const last = tagLog.get(key);
  if (last && now - last < TAG_THROTTLE_MS) return false;
  tagLog.set(key, now);
  if (tagLog.size > 500) for (const [k, at] of tagLog) if (now - at >= TAG_THROTTLE_MS) tagLog.delete(k);
  return true;
}

const fold = (value) => String(value || "").toLowerCase().normalize("NFKD").replace(/[^\p{L}\p{N}]/gu, "");

/** Anggota yang dikenal di grup: [{ phone, names: [...] }]. */
function knownMembers(groupId, history = []) {
  const byPhone = new Map();
  const add = (phone, name) => {
    const key = memoryStore.normalizePhone(phone);
    if (!/^\d{8,15}$/.test(key) || !name) return;
    if (!byPhone.has(key)) byPhone.set(key, new Set());
    byPhone.get(key).add(String(name));
  };
  for (const item of history) if (!item.is_bot) add(item.sender_id, item.sender);
  for (const person of memoryStore.listPeople()) {
    if (!person.groups?.includes(groupId)) continue;
    for (const name of [person.name, ...(person.aliases || [])]) add(person.phone, name);
  }
  return [...byPhone.entries()].map(([phone, names]) => ({ phone, names: [...names] }));
}

// Nama utuh atau nama depan yang unik; ambigu (dua orang bernama sama) = tidak ditag.
function matchMember(members, token) {
  const wanted = fold(token);
  if (!wanted) return null;
  const exact = members.filter((member) => member.names.some((name) => fold(name) === wanted));
  if (exact.length === 1) return exact[0];
  if (exact.length > 1) return null;
  const first = members.filter((member) => member.names.some((name) => fold(String(name).split(/\s+/)[0]) === wanted));
  return first.length === 1 ? first[0] : null;
}

/**
 * Ubah "@Nama" di teks jadi mention sungguhan. Mengembalikan { text, mentions }.
 * allow=false (mis. nimbrung) → semua "@" dibuang menjadi nama biasa.
 */
async function applyMentions(groupId, text, { history = [], allow = true, max = MAX_MENTIONS, throttleFor = null, now = Date.now() } = {}) {
  const value = String(text || "");
  if (!value.includes("@")) return { text: value, mentions: [] };
  const members = allow ? knownMembers(groupId, history) : [];
  const mentions = [];
  const replacements = [];
  for (const match of value.matchAll(MENTION_PATTERN)) {
    const [whole, lead, token] = match;
    let replacement = `${lead}${token}`;
    if (allow && !MASS_TAGS.has(fold(token)) && mentions.length < max) {
      let member = matchMember(members, token);
      // throttleFor = nomor peminta non-owner; men-tag diri sendiri tidak dibatasi.
      if (member && throttleFor && member.phone !== throttleFor && !throttleTag(groupId, throttleFor, member.phone, now)) member = null;
      let jid = member ? `${member.phone}@s.whatsapp.net` : null;
      if (member && jidResolver) {
        try {
          jid = (await jidResolver(groupId, member.phone)) || null;
        } catch {
          jid = null;
        }
      }
      if (jid) {
        if (!mentions.includes(jid)) mentions.push(jid);
        replacement = `${lead}@${jid.split("@")[0].split(":")[0]}`;
      }
    }
    replacements.push({ index: match.index, length: whole.length, replacement });
  }
  let result = value;
  for (const item of replacements.reverse()) result = result.slice(0, item.index) + item.replacement + result.slice(item.index + item.length);
  return { text: result, mentions };
}

module.exports = { MAX_MENTIONS, TAG_THROTTLE_MS, applyMentions, knownMembers, matchMember, setMentionJidResolver };
