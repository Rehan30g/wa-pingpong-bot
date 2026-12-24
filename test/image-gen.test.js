const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "imggen-"));
process.env.IMAGE_GEN_STATE_FILE = path.join(dir, "state.json");
process.env.IMAGE_GEN_GROUPS = "a@g.us";
process.env.IMAGE_GEN_DAILY_LIMIT = "2";
process.env.WORKSPACE_DIR = path.join(dir, "ws");
const imageGen = require("../ai/media/image-gen");
const { toolNamesFor } = require("../ai/agent/tools");

const png = "data:image/png;base64," + Buffer.from("x").toString("base64");
const ok = { post: async () => ({ choices: [{ message: { images: [{ image_url: { url: png } }] } }] }) };
const refuse = { post: async () => ({ choices: [{ message: { content: "ditolak" } }] }) };
const make = (client, chatId = "a@g.us") => imageGen.generateImage({ chatId, prompt: "tes", outDir: path.join(dir, "out"), client });

test("jatah harian per grup: gagal tidak dihitung, habis ditolak, grup lain tidak bisa", async () => {
  assert.match((await make(refuse)).error, /ditolak/);
  await assert.rejects(make({ post: async () => { throw new Error("putus"); } }), /putus/);
  assert.equal(imageGen.remaining("a@g.us"), 2);
  const results = await Promise.all([make(ok), make(ok), make(ok)]);
  assert.equal(results.filter((r) => r.file).length, 2);
  assert.match(results.find((r) => r.error).error, /habis/);
  assert.match((await make(ok, "b@g.us")).error, /tidak tersedia/);
});

test("tool generate_image hanya ditawarkan bila ada di konteks; sumber dikenali dari isinya", () => {
  assert.ok(toolNamesFor({ imageGen: () => {} }).includes("generate_image"));
  assert.ok(!toolNamesFor({}).includes("generate_image"));
  assert.equal(imageGen.imageMime(Buffer.from("bukan gambar sama sekali")), null);
});

test("sumber dipilih dari riwayat lalu diteruskan ke model; di luar out/ ditolak", async (t) => {
  const agent = require("../ai/group-agent");
  const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8]), Buffer.alloc(20)]);
  agent.setRawMediaLoader(async (ref) => ({ buffer: ref.buffer }));
  const first = agent.remember("a@g.us", { sender: "A", text: "[mengirim gambar]", messageRef: { buffer: jpeg } });
  const second = agent.remember("a@g.us", { sender: "B", text: "[mengirim gambar]", messageRef: { buffer: jpeg } });
  let received;
  t.mock.method(imageGen, "generateImage", async (args) => { received = args; return { file: {}, remaining: 1 }; });
  const run = agent.makeImageGenerator({ chatId: "a@g.us" });
  await run({ prompt: "gabung", sources: [{ entry_id: first.entry_id }, { entry_id: second.entry_id }] });
  assert.deepEqual(received.images.map((i) => i.mime), ["image/jpeg", "image/jpeg"]);
  assert.match((await run({ prompt: "x", sources: [{ file: "../../../.env" }] })).error, /out\//);
  assert.match((await run({ prompt: "x", sources: [{ entry_id: 999999 }] })).error, /riwayat/);
});

test("skill prompt_gambar terbaca utuh dan disembunyikan di chat tanpa fitur gambar", () => {
  const skills = require("../ai/skills");
  const skill = skills.getSkill("prompt_gambar");
  assert.ok(skill && skill.body.length < 5900 && skill.body.includes("CC BY 4.0"));
  assert.ok(skills.forFeatures(null).names().includes("prompt_gambar"));
  assert.ok(!skills.forFeatures(null, ["prompt_gambar"]).names().includes("prompt_gambar"));
});

test("transparent: parameter latar transparan dikirim ke model; tanpa itu tidak", async () => {
  const seen = [];
  const client = { post: async (_url, body) => { seen.push(body); return { choices: [{ message: { content: "tidak" } }] }; } };
  process.env.IMAGE_GEN_GROUPS = "c@g.us";
  try {
    await imageGen.generateImage({ chatId: "c@g.us", prompt: "stiker", transparent: true, outDir: path.join(dir, "out"), client });
    await imageGen.generateImage({ chatId: "c@g.us", prompt: "stiker", outDir: path.join(dir, "out"), client });
  } finally {
    process.env.IMAGE_GEN_GROUPS = "a@g.us";
  }
  assert.equal(seen[0].image_config.background, "transparent");
  assert.equal(seen[0].image_config.output_format, "png");
  assert.equal(seen[1].image_config.background, undefined);
});

test("Grad yang mendelegasikan tetap tahu bisa membuat gambar di grup yang diizinkan, dan hanya di sana", () => {
  const { agentInstructions } = require("../ai/agent/loop");
  const text = (imageQuota) => agentInstructions({ maxReplyChars: 220, delegate: true, imageQuota });
  assert.match(text({ left: 9, limit: 10 }), /BISA membuat dan mengedit gambar/);
  assert.equal(text({ left: 9, limit: 10 }), text({ left: 3, limit: 10 }), "sisa jatah tidak boleh mengubah instruksi (cache)");
  assert.doesNotMatch(text(null), /BISA membuat dan mengedit gambar/);
});
