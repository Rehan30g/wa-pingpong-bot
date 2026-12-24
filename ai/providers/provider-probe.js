// Ukur sendiri kecepatan provider sekali sehari (22 Des 2026). Statistik OpenRouter = rata-rata
// lalu lintas semua orang; untuk prompt sepanjang punya Grad urutannya beda jauh (wafer: 0,3 dtk
// di statistik, 1,7 dtk nyata; fireworks/flex 0,5 dtk nyata). Isi ukurannya teks karangan, tidak
// ada data chat. Hasil di data/provider-probe.json supaya restart tidak mengukur ulang.
const fs = require("node:fs");
const path = require("node:path");
const picker = require("./provider-picker");
const { createOpenRouterClient } = require("./openrouter-client");

const file = () => path.resolve(process.env.PROVIDER_PROBE_FILE || "./data/provider-probe.json");
const hours = () => { const value = Number(process.env.GLM_PROVIDER_PROBE_HOURS || 24); return Number.isFinite(value) ? value : 24; };
const PAD = Array.from({ length: 300 }, (_, i) => `Baris ${i}: catatan contoh tentang jadwal piket, belanja, dan tugas kelompok nomor ${i * 7}.`).join("\n");
const TOOLS = [{ type: "function", function: { name: "exec", description: "jalankan bash", parameters: { type: "object", properties: { command: { type: "string" } }, required: ["command"] } } }];
const median = (list) => [...list].sort((a, b) => a - b)[Math.floor(list.length / 2)];

async function ask(client, model, tag, work) {
  const started = Date.now();
  const response = await client.post("/api/v1/chat/completions", {
    model,
    messages: [{ role: "system", content: PAD }, { role: "user", content: work ? "Tulis skrip python ±40 baris yang memotong gambar grid 4x3 jadi 12 file." : "Balas dua kata saja: udah makan?" }],
    tools: TOOLS, tool_choice: "none", max_tokens: work ? 700 : 40, temperature: 0.3,
    reasoning: { effort: "none", exclude: true }, usage: { include: true },
    provider: { order: [tag], allow_fallbacks: false },
  });
  const ms = Date.now() - started;
  const tokens = response?.usage?.completion_tokens || 0;
  if (!response?.choices?.[0]?.message?.content || !tokens) throw new Error("kosong");
  return { ms, cached: response.usage?.prompt_tokens_details?.cached_tokens || 0, prompt: response.usage?.prompt_tokens || 1, tps: (tokens / ms) * 1000, cost: Number(response.usage?.cost) || 0 };
}

/** Ukur kandidat teratas untuk satu model. Provider yang error/429 tidak dapat nilai (= dihindari). */
async function probe(model, { client = createOpenRouterClient({ timeoutMs: 30_000, maxRetries: 0 }) } = {}) {
  const endpoints = (await client.httpClient.get(`/api/v1/models/${model}/endpoints`, { timeout: 10_000 })).data?.data?.endpoints || [];
  const tags = picker.probeCandidates(endpoints, model);
  const measured = {};
  let cost = 0;
  const queue = [...tags];
  await Promise.all(Array.from({ length: 4 }, async () => {
    while (queue.length) {
      const tag = queue.shift();
      try {
        const quick = [];
        for (let i = 0; i < 3; i++) quick.push(await ask(client, model, tag, false));
        const work = [await ask(client, model, tag, true), await ask(client, model, tag, true)];
        cost += [...quick, ...work].reduce((sum, item) => sum + item.cost, 0);
        measured[tag] = { latency: Math.round(median(quick.map((item) => item.ms))), tps: Math.round(Math.min(...work.map((item) => item.tps))), caches: [...quick.slice(1), ...work].some((item) => item.cached / item.prompt > 0.5) };
      } catch (error) {
        measured[tag] = { failed: String(error.message).slice(0, 60) };
      }
    }
  }));
  return { at: Date.now(), measured, cost };
}

function readSaved() {
  try { return JSON.parse(fs.readFileSync(file(), "utf8")); } catch { return {}; }
}

let timer = null;
/** Dipanggil index.js sekali: pakai hasil tersimpan, ukur bila basi, ulangi tiap hari. */
function start(models) {
  if (timer || !hours()) return;
  const list = [...new Set(models.filter(Boolean))];
  const saved = readSaved();
  for (const model of list) if (saved[model]) picker.setMeasured(model, saved[model].measured);
  const tick = async () => {
    for (const model of list) {
      const state = readSaved();
      if (Date.now() - (state[model]?.at || 0) < hours() * 3_600_000) continue;
      try {
        const result = await probe(model);
        if (!Object.values(result.measured).some((item) => item.latency)) continue;
        fs.writeFileSync(file(), JSON.stringify({ ...state, [model]: result }));
        picker.setMeasured(model, result.measured);
        console.log(`[PROVIDER] ${model} diukur sendiri: ${Object.keys(result.measured).length} provider, biaya $${result.cost.toFixed(4)}`);
      } catch (error) {
        console.warn("[PROVIDER] pengukuran gagal:", String(error.message).slice(0, 120));
      }
    }
  };
  setTimeout(tick, 60_000).unref?.();
  timer = setInterval(tick, 3_600_000);
  timer.unref?.();
}

module.exports = { probe, start };
