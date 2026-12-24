const test = require("node:test");
const assert = require("node:assert/strict");
const os = require("os");
const path = require("path");
process.env.SPICY_FILE = path.join(os.tmpdir(), `spicy-${process.pid}.json`);
const spicy = require("../ai/spicy");

test("spicy: nyala/mati per grup dan tersimpan", () => {
  spicy.resetForTests();
  assert.equal(spicy.isOn("g1@g.us"), false);
  spicy.set("g1@g.us", true);
  assert.equal(spicy.isOn("g1@g.us"), true);
  assert.equal(spicy.isOn("g2@g.us"), false);
  spicy.resetForTests();
  assert.equal(spicy.isOn("g1@g.us"), true);
  spicy.set("g1@g.us", false);
  assert.equal(spicy.isOn("g1@g.us"), false);
});

test("spicy: catatan melarang mengiyakan dan menyuruh bertanya balik", () => {
  assert.match(spicy.NOTE, /DILARANG: mengiyakan/);
  assert.match(spicy.NOTE, /HANYA satu pertanyaan/);
});

test("spicy: padam otomatis sesuai menit, format lama dianggap 60 menit", () => {
  spicy.resetForTests();
  spicy.set("g3@g.us", true, 30);
  assert.equal(spicy.isOn("g3@g.us"), true);
  const left = spicy.remainingMs("g3@g.us");
  assert.ok(left > 29 * 60_000 && left <= 30 * 60_000);
  spicy.set("g3@g.us", true, 99999);
  assert.ok(spicy.remainingMs("g3@g.us") <= spicy.MAX_MINUTES * 60_000);
  require("fs").writeFileSync(process.env.SPICY_FILE, JSON.stringify({ "lama@g.us": Date.now() - 2 * 3600_000, "baru@g.us": Date.now() - 10 * 60_000 }));
  spicy.resetForTests();
  assert.equal(spicy.isOn("lama@g.us"), false);
  assert.equal(spicy.isOn("baru@g.us"), true);
});

test("spicy: catatan melarang menagih ulang dan menyimpulkan komitmen", () => {
  assert.match(spicy.NOTE, /SEKALI SAJA/);
  assert.match(spicy.NOTE, /JANGAN MENYIMPULKAN KOMITMEN/);
});
