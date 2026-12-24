const { setupIsolatedTestEnv } = require("./helpers/test-env");
const { cleanup } = setupIsolatedTestEnv("wa-test-stopped-");

const test = require("node:test");
const assert = require("node:assert/strict");
const { dropFalsePromises, FALLBACK } = require("../ai/agent/stopped");
const { runAgentLoop } = require("../ai/agent/loop");

test.after(() => cleanup());

test("janji lanjut dibuang, kabar gagalnya tetap", () => {
  const out = dropFalsePromises("lagi aku proses, situsnya blokir downloader.\nbentar lagi aku coba cara lain, nanti aku kabarin hasilnya di sini.\nfile videonya ditolak terus.");
  assert.equal(out, "file videonya ditolak terus.");
  assert.equal(dropFalsePromises("nanti aku coba lagi, kalo tetep gagal aku kabarin"), FALLBACK);
});

test("saran untuk user tidak ikut terbuang", () => {
  const text = "belum berhasil, situsnya menolak. kamu bisa download manual dari linknya.";
  assert.equal(dropFalsePromises(text), text);
});

test("run_python berulang tanpa hasil dihentikan dan jawabannya tanpa janji", async () => {
  process.env.AGENT_MAX_PYTHON_WITHOUT_RESULT = "3";
  let calls = 0;
  const glm = {
    chatCompletion: async ({ tools }) => {
      calls += 1;
      if (!tools) return { text: "situsnya menolak. nanti aku coba lagi ya.", usage: {} };
      const call = { id: `c${calls}`, name: "run_python", arguments: "{}" };
      return { text: "", toolCalls: [call], message: { content: "", tool_calls: [call] }, usage: {} };
    },
  };
  const result = await runAgentLoop({ glm, model: "uji", messages: [{ role: "user", content: "unduh" }], toolContext: {} });
  delete process.env.AGENT_MAX_PYTHON_WITHOUT_RESULT;
  assert.equal(result.status, "stuck");
  assert.equal(result.toolCounts.run_python, 3);
  assert.equal(result.text, "situsnya menolak.");
});
