#!/usr/bin/env bash
# Bagian VPS di luar folder bot (22 Des 2026: VPS berpotensi tidak diperpanjang). Dipanggil
# backup-plain.sh; menulis ke plain/server/ di repo PRIVAT yang sama.
# SENGAJA tidak ikut: login yang bisa dibuat ulang dan berbahaya bila bocor (token gh,
# ~/.claude/.credentials.json, token/sandi jembatan claude-vps, identitas Tailscale).
set -euo pipefail
OUT="${1:?folder tujuan}"
mkdir -p "$OUT/home" "$OUT/systemd" "$OUT/mosquitto" "$OUT/claude"

rsync -a --delete --exclude node_modules/ --exclude snapshot/ --exclude '*.log' \
  --exclude .token --exclude .passcode --exclude oauth.json "$HOME/claude-vps/" "$OUT/claude-vps/"
for f in .bashrc .profile .gitconfig setup-broker.sh install-warp.sh vivecraftbridge-mqtt.txt; do
  [ -f "$HOME/$f" ] && cp -p "$HOME/$f" "$OUT/home/"
done
cp -p "$HOME/.ssh/authorized_keys" "$OUT/home/authorized_keys" 2>/dev/null || true
cp -p /etc/systemd/system/wabot.service "$OUT/systemd/"
cp -rp "$HOME/.config/systemd/." "$OUT/systemd/user/" 2>/dev/null || true
cp -p /etc/mosquitto/mosquitto.conf /etc/mosquitto/conf.d/vivecraftbridge.conf "$OUT/mosquitto/" 2>/dev/null || true
crontab -l > "$OUT/crontab.txt"

# Ingatan & pengaturan Claude Code (skill dan plugin tersinkron sendiri dari akun).
cp -p "$HOME/.claude/settings.json" "$OUT/claude/" 2>/dev/null || true
(cd "$HOME/.claude/projects" && find . -path '*/memory/*.md' -exec cp --parents -p {} "$OUT/claude/" \;)

{ echo "Dicatat: $(date -u +%FT%TZ)"; . /etc/os-release; echo "OS: $PRETTY_NAME"; echo "Node: $(node --version)"
  echo "Python: $(python3 --version)"; echo "ffmpeg: $(command -v ffmpeg)"; echo "Claude Code: $("$HOME/.local/bin/claude" --version 2>/dev/null || true)"
  echo; echo "Paket apt yang dipasang manual:"; apt-mark showmanual 2>/dev/null; } > "$OUT/versi.txt"
