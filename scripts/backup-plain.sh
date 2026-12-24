#!/usr/bin/env bash
# Backup harian Grad ke repo PRIVAT Rehan30g/grad-backup, folder plain/grad/, TANPA enkripsi
# (keputusan owner 28 Nov 2026 setelah VPS mati mendadak: "jangan terenkripsi, trauma data hilang").
# Commit biasa (tanpa force-push) supaya setiap hari tersimpan sebagai versi di riwayat git.
# Cron: 0 18 * * * (= 03.00 WIT). Log: ~/.local/state/grad-backup.log
set -euo pipefail

BOT_DIR="${BOT_DIR:-/home/ubuntu/wa-pingpong-bot}"
REPO_DIR="${GRAD_BACKUP_REPO:-$HOME/grad-backup}"
REPO="Rehan30g/grad-backup"
export PATH="$HOME/.local/bin:/usr/local/bin:/usr/bin:/bin"
STAMP="$(date -u +%Y%m%dT%H%MZ)"

log() { echo "[$(date -u +%FT%TZ)] $*"; }

# Pengaman: data rahasia hanya boleh ke repo yang PRIVAT.
visibility="$(gh api "repos/$REPO" --jq .visibility)"
if [ "$visibility" != "private" ]; then
  log "GAGAL: repo $REPO tidak privat ($visibility) — backup dibatalkan"
  exit 1
fi

if [ ! -d "$REPO_DIR/.git" ]; then
  gh repo clone "$REPO" "$REPO_DIR" -- -q
fi
cd "$REPO_DIR"
git pull -q --ff-only

mkdir -p plain/grad
# node_modules & cache Pyodide dibuat ulang saat pulih; DB stiker disalin terpisah supaya utuh (WAL).
rsync -a --delete \
  --exclude node_modules/ --exclude data/pyodide-cache/ --exclude data/logs/ --exclude data/kandang/ --exclude data/kirim-owner/ --exclude 'data/archive/index.db*' \
  --exclude 'data/stickers/stickers.db*' --exclude '*.tmp' \
  "$BOT_DIR/" plain/grad/

if [ -f "$BOT_DIR/data/stickers/stickers.db" ]; then
  rm -f plain/grad/data/stickers/stickers.db
  node --no-warnings -e '
    const { DatabaseSync } = require("node:sqlite");
    const [src, dst] = process.argv.slice(1);
    new DatabaseSync(src, { readOnly: true }).prepare("VACUUM INTO ?").run(dst);
    const ok = new DatabaseSync(dst, { readOnly: true }).prepare("PRAGMA integrity_check").get();
    if (ok.integrity_check !== "ok") { console.error("integrity_check gagal"); process.exit(1); }
  ' "$BOT_DIR/data/stickers/stickers.db" plain/grad/data/stickers/stickers.db
fi

# Service, crontab, claude-vps, broker MQTT, ingatan Claude Code → plain/server/.
"$BOT_DIR/scripts/backup-server.sh" "$REPO_DIR/plain/server" || log "PERINGATAN: sebagian isi server gagal disalin (data bot tetap dibackup)"

# -f: plain/grad/.gitignore milik bot mengabaikan .env, auth/, data/ — justru itu yang wajib ikut.
git add -f -A plain RESTORE.md PINDAH-SERVER.md
for f in .env auth/creds.json data.json ai-memory.json; do
  if [ -f "$BOT_DIR/$f" ] && ! git ls-files --error-unmatch "plain/grad/$f" >/dev/null 2>&1; then
    log "GAGAL: $f tidak masuk backup"
    exit 1
  fi
done

if git diff --cached --quiet; then
  log "OK: tidak ada perubahan sejak backup terakhir"
  exit 0
fi

size="$(du -sh plain | cut -f1)"
git -c user.name=Rehan30g -c user.email=rehan30g@users.noreply.github.com \
  commit -q -m "Backup tanpa enkripsi $STAMP (plain/grad, $size)"
git push -q origin HEAD

if [ "$(git ls-remote origin HEAD | cut -c1-40)" != "$(git rev-parse HEAD)" ]; then
  log "GAGAL: commit belum sampai di GitHub"
  exit 1
fi
log "OK: $STAMP $size $(git rev-parse --short HEAD)"
