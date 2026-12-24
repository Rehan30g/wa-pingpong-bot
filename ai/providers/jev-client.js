const { createOpenRouterClient, OpenRouterError } = require("./openrouter-client");

function choiceConfidence(answer) {
  if (!answer) return 0;
  if (Number.isFinite(answer.confidence)) return answer.confidence;
  return Number(answer.probabilities?.[answer.choice]) || 0;
}

// Model keputusan utama + cadangan (owner 26 Nov: Decider v1.3 hanya ada versi
// :free, tanpa SLA). Bila model utama gagal (error/429/503/dicabut/jawaban rusak),
// keputusan yang sama diulang ke JEV_FALLBACK_MODEL, dan model utama diistirahatkan
// JEV_FALLBACK_COOLDOWN_MIN menit supaya tiap pesan tidak menunggu model yang down.
const primaryDownUntil = new Map(); // model → epoch ms

function fallbackConfig() {
  const raw = String(process.env.JEV_FALLBACK_COOLDOWN_MIN ?? "").trim();
  const minutes = raw === "" ? 10 : Number(raw);
  return {
    model: String(process.env.JEV_FALLBACK_MODEL || "").trim(),
    cooldownMs: Math.max(0, Number.isFinite(minutes) ? minutes : 10) * 60_000,
  };
}

function resetFallbackState() {
  primaryDownUntil.clear();
}

function createJevClient(options = {}) {
  const defaultModel = options.model || process.env.JEV_MODEL || "typesafe/jev-1.13";
  const openrouterClient = options.client || createOpenRouterClient(options);
  // Model utama tidak diulang-ulang di klien HTTP: lebih cepat langsung ke cadangan.
  const primaryClient = options.client || (fallbackConfig().model ? createOpenRouterClient({ ...options, maxRetries: 0 }) : openrouterClient);

  async function decide(args = {}) {
    const primary = args.model || defaultModel;
    const { model: fallback, cooldownMs } = fallbackConfig();
    if (!fallback || fallback === primary) return decideWith(openrouterClient, { ...args, model: primary });
    if ((primaryDownUntil.get(primary) || 0) > Date.now()) {
      return { ...(await decideWith(openrouterClient, { ...args, model: fallback })), fallbackFrom: primary };
    }
    try {
      const result = await decideWith(primaryClient, { ...args, model: primary });
      primaryDownUntil.delete(primary);
      return result;
    } catch (error) {
      // Pertanyaan kosong = kesalahan pemanggil, bukan model: jangan disamarkan.
      if (!args.questions || typeof args.questions !== "object" || Object.keys(args.questions).length === 0) throw error;
      if (cooldownMs > 0) primaryDownUntil.set(primary, Date.now() + cooldownMs);
      console.warn(`[JEV] ${primary} gagal (${error.category || "error"}${error.status ? ` ${error.status}` : ""}); pakai cadangan ${fallback}${cooldownMs ? ` selama ${Math.round(cooldownMs / 60_000)} menit` : ""}`);
      return { ...(await decideWith(openrouterClient, { ...args, model: fallback })), fallbackFrom: primary };
    }
  }

  // Pertanyaan boleh ditandai { optional: true } (tidak dikirim ke API): jawaban
  // yang hilang tidak menggagalkan seluruh keputusan, cukup dilewati.
  async function decideWith(httpClient, { model = defaultModel, sessionId, state, questions, user }) {
    if (!questions || typeof questions !== "object" || Object.keys(questions).length === 0) {
      throw new OpenRouterError("Parameter 'questions' wajib diisi untuk keputusan Jev", {
        category: "invalid_request",
      });
    }

    const start = Date.now();
    const payload = {
      model,
      session_id: String(sessionId || "default-session").slice(0, 256),
      state: state || {},
      questions: Object.fromEntries(Object.entries(questions || {}).map(([key, { optional, ...question }]) => [key, question])),
    };
    if (user) payload.user = String(user);

    const raw = await httpClient.post("/api/alpha/decisions", payload);
    const latencyMs = Date.now() - start;

    if (!raw || typeof raw !== "object") {
      throw new OpenRouterError("Respons Jev bukan objek JSON valid", {
        category: "malformed_response",
      });
    }

    const answers = raw.answers;
    if (!answers || typeof answers !== "object") {
      throw new OpenRouterError("Respons Jev tidak memiliki properti 'answers'", {
        category: "malformed_response",
        data: raw,
      });
    }

    const validatedAnswers = {};
    for (const [key, qConfig] of Object.entries(questions)) {
      const ans = answers[key];
      if ((!ans || typeof ans !== "object") && qConfig?.optional) continue;
      if (!ans || typeof ans !== "object") {
        throw new OpenRouterError(`Jawaban Jev untuk pertanyaan '${key}' tidak ditemukan`, {
          category: "malformed_response",
          data: answers,
        });
      }

      const choice = ans.choice;
      if (typeof choice !== "string") {
        throw new OpenRouterError(`Pilihan Jev untuk '${key}' tidak valid`, {
          category: "malformed_response",
          data: ans,
        });
      }

      // Validasi choice terhadap kriteria yang didaftarkan caller
      const allowedChoices = qConfig.criteria ? Object.keys(qConfig.criteria) : null;
      if (allowedChoices && !allowedChoices.includes(choice)) {
        throw new OpenRouterError(
          `Pilihan Jev '${choice}' untuk '${key}' tidak terdaftar dalam kriteria caller (${allowedChoices.join(", ")})`,
          {
            category: "malformed_response",
            data: { choice, allowedChoices },
          },
        );
      }

      const conf = choiceConfidence(ans);
      const probabilities = ans.probabilities && typeof ans.probabilities === "object" ? ans.probabilities : {};

      validatedAnswers[key] = {
        choice,
        confidence: conf,
        probabilities,
        type: ans.type || "choice",
      };
    }

    return {
      id: raw.id || null,
      sessionId,
      model: raw.model || model,
      provider: raw.provider || "OpenRouter",
      latencyMs,
      usage: raw.usage || { input_tokens: 0, output_tokens: 0, cost: 0 },
      answers: validatedAnswers,
    };
  }

  return {
    decide,
    choiceConfidence,
    client: openrouterClient,
  };
}

module.exports = {
  createJevClient,
  choiceConfidence,
  resetFallbackState,
};
