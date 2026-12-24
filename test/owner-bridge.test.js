const test = require("node:test");
const assert = require("node:assert/strict");
const { handleClaudeCommand, startOwnerBridge } = require("../ai/owner-bridge");

test("/claude hanya dilayani di DM owner; teks lain dilewati", async () => {
  const sent = [];
  const sock = { sendMessage: async (jid, m) => sent.push([jid, m.text]) };
  assert.equal(await handleClaudeCommand({ sock, jid: "1@s.whatsapp.net", text: "halo", fromOwner: true, isGroup: false }), false);
  assert.equal(await handleClaudeCommand({ sock, jid: "1@s.whatsapp.net", text: "/claude cek", fromOwner: false, isGroup: false }), true);
  assert.equal(await handleClaudeCommand({ sock, jid: "1@g.us", text: "/claude cek", fromOwner: true, isGroup: true }), true);
  assert.equal(sent.length, 0);
});

test("notifikasi butuh token dan selalu menuju owner", async (t) => {
  const sent = [];
  const server = startOwnerBridge(() => ({ owner: "628", sock: { sendMessage: async (jid, m) => sent.push([jid, m.text]) } }), { port: 0, getToken: () => "rahasia" });
  await new Promise((r) => server.once("listening", r));
  t.after(() => server.close());
  const url = `http://127.0.0.1:${server.address().port}/kirim`;
  const post = (auth) => fetch(url, { method: "POST", headers: { Authorization: auth }, body: JSON.stringify({ text: "hai", to: "999" }) });
  assert.equal((await post("Bearer salah")).status, 401);
  assert.equal((await post("Bearer rahasia")).status, 200);
  assert.deepEqual(sent, [["628@s.whatsapp.net", "hai"]]);
});

test("kirim file: hanya nama file di folder khusus, tujuannya selalu owner", async (t) => {
  const fs = require("node:fs"); const os = require("node:os"); const path = require("node:path");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kirim-"));
  fs.writeFileSync(path.join(dir, "a.zip"), "zip");
  fs.symlinkSync("/etc/hostname", path.join(dir, "link.zip"));
  const sent = [];
  // Jembatan hanya boleh ada satu per proses, jadi modulnya dimuat ulang untuk tes ini.
  delete require.cache[require.resolve("../ai/owner-bridge")];
  const server = require("../ai/owner-bridge").startOwnerBridge(() => ({ owner: "628", sock: { sendMessage: async (jid, m) => sent.push([jid, m]) } }), { port: 0, getToken: () => "rahasia", filesDir: dir });
  await new Promise((r) => server.once("listening", r));
  t.after(() => { server.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const post = async (body, auth = "Bearer rahasia") => (await fetch(`http://127.0.0.1:${server.address().port}/kirim-file`, { method: "POST", headers: { Authorization: auth }, body: JSON.stringify(body) })).status;
  assert.equal(await post({ name: "a.zip" }, "Bearer salah"), 401);
  for (const name of ["", "../a.zip", "/etc/passwd", ".env", "tidak-ada.zip", "link.zip"]) assert.equal(await post({ name }), 400, name);
  assert.equal(sent.length, 0);
  assert.equal(await post({ name: "a.zip", caption: "ini", to: "999" }), 200);
  assert.equal(sent[0][0], "628@s.whatsapp.net");
  assert.equal(sent[0][1].fileName, "a.zip");
});
