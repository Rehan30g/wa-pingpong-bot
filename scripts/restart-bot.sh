#!/usr/bin/env bash
# Restart wabot dengan aman: sintaks dicek dulu, menunggu tugas subagent selesai (maks 5 menit),
# lalu memastikan bot tersambung lagi. Owner 23 Des 2026: boleh dijalankan tanpa tanya dulu
# setelah tes hijau.
set -euo pipefail
cd "$(dirname "$0")/.."
for f in index.js ai/*.js ai/*/*.js; do node --check "$f"; done
running() { node -e 'const fs=require("fs");const d="data/subagents";console.log(fs.existsSync(d)?fs.readdirSync(d).filter(f=>/json$/.test(f)).filter(f=>JSON.parse(fs.readFileSync(d+"/"+f)).status==="running").length:0)'; }
for _ in $(seq 60); do [ "$(running)" = 0 ] && break; sleep 5; done
old=$(systemctl show wabot -p MainPID --value); kill -INT "$old"
for _ in $(seq 60); do
  sleep 2; new=$(systemctl show wabot -p MainPID --value)
  if [ "$new" != "$old" ] && [ "$new" != 0 ] && journalctl -u wabot _PID="$new" --no-pager | grep -q "Bot terhubung"; then
    sleep 8; errors=$(journalctl -u wabot _PID="$new" --no-pager | grep -cE "TypeError|ReferenceError|SyntaxError|Cannot find module" || true)
    echo "OK: $old → $new terhubung, error kode: $errors"; [ "$errors" = 0 ]; exit
  fi
done
echo "GAGAL: bot belum terhubung dalam 2 menit"; systemctl is-active wabot; exit 1
