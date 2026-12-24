// Pustaka Python bersama untuk kandang subagent (22 Des 2026): tanpa ini tiap chat memasang
// pip + numpy/pillow/opencv dari nol (±1–2 menit per tugas pertama, kadang macet).
// Dipasang DARI DALAM kandang (hanya wheel, tanpa skrip setup), lalu dipasang read-only di
// /opt/pylib. Ditaruh di luar folder bot supaya tidak ikut backup harian.
// Pemakaian: npm run kandang:setup
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const target = process.env.KANDANG_PYLIB || path.join(os.homedir(), ".local", "share", "grad-kandang", "pylib");
const temp = fs.mkdtempSync(path.join(os.homedir(), ".local", "share", "kandang-setup-"));
process.env.KANDANG_DIR = temp;
process.env.KANDANG_PYLIB = path.join(temp, "belum-ada");
process.env.KANDANG_MAX_TIMEOUT_SEC = "1500";
const kandang = require("../ai/agent/kandang");

const PACKAGES = ["pip", "numpy", "scipy", "pillow", "opencv-python-headless", "pandas", "matplotlib", "openpyxl", "xlsxwriter", "requests", "beautifulsoup4", "lxml", "pypdf", "pymupdf", "python-docx", "python-pptx", "reportlab", "fpdf2", "qrcode", "pydub", "yt-dlp"];

(async () => {
  try {
    const run = await kandang.exec({
      chatId: "setup",
      timeoutSec: 1_500,
      command: `set -e; curl -sSf https://bootstrap.pypa.io/get-pip.py -o /tmp/gp.py; python3 /tmp/gp.py --user -q; python3 -m pip install -q --only-binary :all: --no-compile --target /work/pylib ${PACKAGES.join(" ")}; PYTHONPATH=/work/pylib python3 -c "import numpy, scipy, PIL, cv2, pandas, matplotlib, openpyxl, requests, bs4, lxml, pypdf, fitz, docx, pptx, reportlab, fpdf, qrcode; print('impor ok')"; du -sm /work/pylib | cut -f1`,
    });
    if (run.exit_code !== 0) throw new Error(`${run.error || ""} ${run.stderr || run.stdout}`.slice(-1_500));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const old = `${target}.lama`;
    fs.rmSync(old, { recursive: true, force: true });
    if (fs.existsSync(target)) fs.renameSync(target, old);
    fs.renameSync(path.join(temp, "setup", "pylib"), target);
    fs.rmSync(old, { recursive: true, force: true });
    console.log(`Selesai: ${target}\n${run.stdout.trim()} MB`);
  } catch (error) {
    console.error("Gagal:", error.message);
    process.exitCode = 1;
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
})();
