#!/usr/bin/env bash
# Dipanggil crontab @reboot: buka Claude Code + Remote Control di tmux setelah VPS menyala.
# Masuk ke sesinya: tmux attach -t claudegrad
export PATH="/home/ubuntu/.local/bin:/usr/local/bin:/usr/bin:/bin"
export LANG="${LANG:-C.UTF-8}"
NAMA="${1:-claudegrad}"
tmux has-session -t "=$NAMA" 2>/dev/null && exit 0
# Setelah claude keluar, shell tetap terbuka supaya pesan errornya masih terbaca.
tmux -u new-session -d -s "$NAMA" -x 200 -y 50 -c /home/ubuntu/wa-pingpong-bot \
  "claude --remote-control $NAMA; exec bash"
