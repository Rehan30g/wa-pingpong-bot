// Penyedia model obrolan/tugas (CHAT_MODEL). Owner 26 Nov 2026: LLM utama lewat
// NanoGPT (z-ai/glm-5.3-flash-uncensored), sedangkan model keputusan (Jev), audio,
// video, OCR, dan web search tetap lewat OpenRouter karena hanya ada di sana.
//
// LLM_PROVIDER: "nanogpt" | "openrouter" | kosong (= nanogpt bila NANOGPT_API_KEY terisi).

const NANOGPT_DEFAULT_BASE_URL = "https://nano-gpt.com";
// Model OpenRouter untuk web search saat obrolan lewat NanoGPT (id NanoGPT seperti
// "-uncensored" tidak ada di OpenRouter).
const OPENROUTER_SEARCH_DEFAULT_MODEL = "z-ai/glm-5.3-flash";

function chatProvider() {
  const raw = String(process.env.LLM_PROVIDER || "").trim().toLowerCase();
  const hasNanoKey = String(process.env.NANOGPT_API_KEY || "").trim() !== "";
  if (raw === "openrouter") return "openrouter";
  if (raw === "nanogpt") return hasNanoKey ? "nanogpt" : "openrouter";
  return hasNanoKey ? "nanogpt" : "openrouter";
}

function nanogptConfig() {
  return {
    baseURL: String(process.env.NANOGPT_BASE_URL || "").trim() || NANOGPT_DEFAULT_BASE_URL,
    apiKey: String(process.env.NANOGPT_API_KEY || "").trim(),
  };
}

// Model yang dipakai untuk panggilan OpenRouter atas nama "model obrolan" (web search).
function openrouterChatModel() {
  const explicit = String(process.env.OPENROUTER_CHAT_MODEL || "").trim();
  if (explicit) return explicit;
  if (chatProvider() === "nanogpt") return OPENROUTER_SEARCH_DEFAULT_MODEL;
  return process.env.CHAT_MODEL || OPENROUTER_SEARCH_DEFAULT_MODEL;
}

module.exports = { NANOGPT_DEFAULT_BASE_URL, chatProvider, nanogptConfig, openrouterChatModel };
