const fs = require("fs");
const path = require("path");
const os = require("os");

function setupSimulatorEnv() {
  const prodMemoryPath = path.resolve("./ai-memory.json");
  const prodJobsPath = path.resolve("./agent-jobs.json");

  let tempDir = null;
  if (!process.env.AI_MEMORY_FILE || !process.env.AGENT_JOBS_FILE) {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-sim-"));
    if (!process.env.AI_MEMORY_FILE) {
      process.env.AI_MEMORY_FILE = path.join(tempDir, "sim-ai-memory.json");
    }
    if (!process.env.AGENT_JOBS_FILE) {
      process.env.AGENT_JOBS_FILE = path.join(tempDir, "sim-agent-jobs.json");
    }
  }

  // Riwayat obrolan di disk (ai/memory/history-store.js): simulator tidak boleh membaca
  // atau menimpa riwayat produksi.
  if (!process.env.HISTORY_FILE || path.resolve(process.env.HISTORY_FILE) === path.resolve("./data/chat-history.json")) {
    if (!tempDir) tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-sim-"));
    process.env.HISTORY_FILE = path.join(tempDir, "sim-chat-history.json");
  }
  if (!process.env.POLLS_FILE || path.resolve(process.env.POLLS_FILE) === path.resolve("./data/polls.json")) {
    if (!tempDir) tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-sim-"));
    process.env.POLLS_FILE = path.join(tempDir, "sim-polls.json");
  }

  // Rombak 21 Des: arsip episode, folder kandang subagent, dan notebook juga terpisah dari produksi.
  for (const [name, prod, temp] of [["EPISODES_FILE", "./data/episodes.jsonl", "sim-episodes.jsonl"], ["KANDANG_DIR", "./data/kandang", "sim-kandang"], ["SKILLS_LEARNED_DIR", "./data/skills-grad", "sim-skills-grad"], ["ARCHIVE_DIR", "./data/archive", "sim-archive"], ["COUNTERS_FILE", "./data/counters.json", "sim-counters.json"], ["SUBAGENT_DIR", "./data/subagents", "sim-subagents"], ["NOTEBOOK_FILE", "./data/notebook.json", "sim-notebook.json"]]) {
    if (!process.env[name] || path.resolve(process.env[name]) === path.resolve(prod)) {
      if (!tempDir) tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-sim-"));
      process.env[name] = path.join(tempDir, temp);
    }
  }

  const resolvedMemory = path.resolve(process.env.AI_MEMORY_FILE);
  const resolvedJobs = path.resolve(process.env.AGENT_JOBS_FILE);
  const allowProd = process.env.ALLOW_PRODUCTION_SIMULATION === "true";

  if ((resolvedMemory === prodMemoryPath || resolvedJobs === prodJobsPath) && !allowProd) {
    if (tempDir) {
      try {
        fs.rmSync(tempDir, { recursive: true, force: true });
      } catch {}
    }
    throw new Error(
      `[SIMULATOR GUARD] DITOLAK: Simulator terdeteksi mengarah ke file produksi (${resolvedMemory} atau ${resolvedJobs}). Gunakan direktori terisolasi atau set ALLOW_PRODUCTION_SIMULATION=true jika benar-benar disengaja.`,
    );
  }

  function cleanup() {
    if (tempDir && fs.existsSync(tempDir)) {
      try {
        fs.rmSync(tempDir, { recursive: true, force: true });
      } catch {}
    }
  }

  return { tempDir, cleanup };
}

module.exports = {
  setupSimulatorEnv,
};
