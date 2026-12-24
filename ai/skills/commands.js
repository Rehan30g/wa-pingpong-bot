// /skill (owner): lihat dan hapus skill yang dibuat Grad sendiri.
const learned = require("./learned");

async function handleSkillCommand({ sock, jid, cmd, text, fromOwner, deny = (message) => sock.sendMessage(jid, { text: message }) }) {
  if (cmd !== "/skill" && !cmd.startsWith("/skill ")) return false;
  const reply = (message) => sock.sendMessage(jid, { text: message });
  if (!fromOwner) { await deny("❌ Hanya owner yang bisa menggunakan perintah ini."); return true; }
  const [, action = "", name = ""] = String(text || "").trim().split(/\s+/);
  if (action === "hapus") {
    await reply(learned.remove(name) ? `🗑️ Skill ${name} dihapus.` : "Skill itu tidak ada. Cek namanya lewat /skill.");
    return true;
  }
  const all = learned.list({ includeDisabled: true });
  if (action === "lihat") {
    const skill = all.find((item) => item.name === name.toLowerCase());
    await reply(skill ? `*${skill.name}* (versi ${skill.stats.version})\n${skill.description}\n\n${skill.body.slice(0, 3_500)}` : "Skill itu tidak ada. Cek namanya lewat /skill.");
    return true;
  }
  await reply(all.length
    ? [`🧠 *Skill buatan Grad* (${all.length})`, ...all.slice(0, 40).map((skill) => `• ${skill.name} · dipakai ${skill.stats.uses}×, berhasil ${skill.stats.ok}×${skill.stats.disabled ? " · nonaktif" : ""}\n  ${skill.description}`), "", "/skill lihat <nama> · /skill hapus <nama>"].join("\n")
    : "Grad belum punya skill buatan sendiri. Skill dibuat otomatis setelah subagent menyelesaikan tugas yang cukup rumit.");
  return true;
}

module.exports = { handleSkillCommand };
