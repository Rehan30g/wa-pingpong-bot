const test = require("node:test");
const assert = require("node:assert/strict");
const { parseVersion, resolveWaVersion } = require("../ai/wa-version");

const page = (rev) => async () => ({ ok: true, text: async () => `x,\\"client_revision\\":${rev},y` });
const noLog = () => {};
const baileys = async () => [2, 3000, 1043857760];

test("parseVersion menerima 3 angka bertitik saja", () => {
  assert.deepEqual(parseVersion("2.3000.1056633114"), [2, 3000, 1056633114]);
  assert.equal(parseVersion(""), null);
  assert.equal(parseVersion("2.3000"), null);
  assert.equal(parseVersion("a.b.c"), null);
});

test("WA_VERSION mengunci versi tanpa menyentuh jaringan", async () => {
  const v = await resolveWaVersion({ env: { WA_VERSION: "2.3000.5" }, baileysVersion: baileys, fetchImpl: () => { throw new Error("jangan"); }, log: noLog });
  assert.deepEqual(v, [2, 3000, 5]);
});

test("revisi web lebih baru dipakai", async () => {
  const v = await resolveWaVersion({ env: {}, baileysVersion: baileys, fetchImpl: page(1056633114), log: noLog });
  assert.deepEqual(v, [2, 3000, 1056633114]);
});

test("revisi web lebih lama atau gagal diambil: pakai Baileys", async () => {
  assert.deepEqual(await resolveWaVersion({ env: {}, baileysVersion: baileys, fetchImpl: page(1000000000), log: noLog }), [2, 3000, 1043857760]);
  assert.deepEqual(await resolveWaVersion({ env: {}, baileysVersion: baileys, fetchImpl: async () => { throw new Error("mati"); }, log: noLog }), [2, 3000, 1043857760]);
  assert.deepEqual(await resolveWaVersion({ env: {}, baileysVersion: baileys, fetchImpl: async () => ({ ok: true, text: async () => "tanpa revisi" }), log: noLog }), [2, 3000, 1043857760]);
});

test("Baileys gagal tapi web ada: tetap dapat versi", async () => {
  const v = await resolveWaVersion({ env: {}, baileysVersion: async () => { throw new Error("x"); }, fetchImpl: page(1056633114), log: noLog });
  assert.deepEqual(v, [2, 3000, 1056633114]);
});
