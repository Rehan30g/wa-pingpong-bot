# CLAUDE.md

Panduan teknis lengkap proyek ada di AGENTS.md (dimuat otomatis di bawah). File ini hanya berisi hal khusus cara kerja Claude Code di repo ini. Bila AGENTS.md bertentangan dengan file ini soal VPS/restart/git (bagian itu usang), file ini yang berlaku.

@AGENTS.md

## Cara kerja di repo ini

- **Bahasa**: komentar kode, pesan log, dan teks ke pengguna WhatsApp dalam bahasa Indonesia santai-sopan; ikuti gaya sekitar (komentar menjelaskan *kenapa*, bukan *apa*).
- **Lingkungan (29 Nov 2026)**: bot produksi jalan di VPS ini (Ubuntu, Node 22) sebagai service systemd `wabot` dari `/home/ubuntu/wa-pingpong-bot`. Bagian "Sesi tmux", "Restart Bot", dan `GITKARA2.1` di AGENTS.md sudah tidak berlaku. Jam server/journal = UTC; WIT = UTC+9. Laptop Windows dulu dipakai pengembangan, sebagian file masih berakhiran CRLF.
- **Feature first**: setiap milestone ditutup dengan fitur yang aktif dan terasa di WhatsApp, bukan infrastruktur yang dimatikan. Status milestone ada di `Plan.md`.

## Menjalankan & restart bot

- Log: `journalctl -u wabot` (UTC). Status: `systemctl is-active wabot`. Service jalan lagi sendiri saat VPS boot (VPS pernah mati mendadak 28 Nov karena reset penyedia).
- **Restart tidak perlu izin lagi** (owner, 23 Des 2026: "lain kali ga usah tunggu approval"). Setelah perubahan selesai dan `npm test` hijau, jalankan `scripts/restart-bot.sh` lalu laporkan. Tetap tanya dulu bila tes gagal, atau perubahannya menghapus data/mengubah hal yang tidak diminta owner. Izin ini hanya untuk restart.
- Cara restart yang benar: `OLD=$(systemctl show wabot -p MainPID --value); kill -INT $OLD`, lalu tunggu baris "Bot terhubung!" di journal.
- **Jangan pernah** menjalankan `npm start` / `node index.js` kedua selama service hidup (sesi WA `auth/` saling tendang). Simulasi/tes aman karena tidak memakai `auth/`.
- Bot memakai riwayat obrolan aktif dari RAM, juga disimpan ke `data/chat-history.json` (dimuat lagi saat start). Yang hilang saat restart: data URL gambar/video & audio mentah di riwayat, timer pesan menggantung, sesi suara polling yang belum tenang, dan penjaga jadwal dalam memori.
- Proxy (`OPENROUTER_PROXY_URL`) hanya bila IP VPS diblok OpenRouter; cek `.env` tanpa mencetak isinya.

## Git, GitHub, dan backup

- `/home/ubuntu/wa-pingpong-bot` **bukan repo git**. Kode publik ada di `github.com/Rehan30g/wa-pingpong-bot` (**PUBLIK**). Cara kirim yang dipakai: clone repo ke scratchpad, lalu `git --git-dir=<clone>/.git --work-tree=/home/ubuntu/wa-pingpong-bot` dengan `core.autocrlf=input`; buat branch baru + PR, jangan push langsung ke `main`. `gh` ada di `~/.local/bin/gh` (login Rehan30g).
- Jangan commit/push tanpa diminta. `.env`, `auth/`, `data/`, `data.json`, `ai-memory.json`, `agent-jobs.json`, `features.json` tidak boleh masuk repo kode.
- **Sebelum push ke repo publik**, scan: nilai secret `.env` dan pola key, nomor HP/LID asli, ID grup asli, dan **nama asli member grup** (pernah ketemu nama member + statistik kebiasaan chatnya di komentar/tes; diganti nama samaran). Tes, simulasi, dan contoh selalu pakai nama/nomor karangan.
- Backup: `scripts/backup-plain.sh` lewat crontab (sejak 22 Des tiap 6 jam karena VPS bisa berakhir 26 Des; biasanya harian 03.00 WIT) → repo **privat** `Rehan30g/grad-backup` folder `plain/grad/` + `plain/server/` (`backup-server.sh`; panduan pindah: `PINDAH-SERVER.md` di repo itu), tanpa enkripsi (keputusan owner), commit biasa tanpa force-push; log `~/.local/state/grad-backup.log`. Skrip menolak jalan bila repo itu tidak privat. Data rahasia hanya boleh ke repo privat ini.
- Edit file berakhiran CRLF: Edit biasa aman. Bila mengedit lewat skrip, pertahankan line ending aslinya.

## Privasi

- Data chat tidak boleh dikirim ke layanan eksternal di luar fungsi bot. Jangan membaca/mencetak `.env`, `auth/`, `data/chat-history.json`, `ai-memory.json`, `data.json` tanpa perlu; jangan pernah mencetak API key.
- Member grup (bukan tester) hanya boleh dianalisis sebagai statistik agregat; jangan kutip nama/nomor/isi pesan mereka di laporan, tes, atau commit.

## Sebelum menyatakan selesai

1. `node --check` untuk file yang diubah (minimal checklist di AGENTS.md).
2. `npm test` harus hijau (22 Des: 488). Tes alur pesan memanggil `processGroupMessage`/`processDirectMessage` dengan mock socket dan `test/helpers/mock-openrouter.js`; jangan pernah memakai key asli di tes (`test/helpers/test-env.js` mengosongkannya).
3. Perubahan perilaku AI divalidasi dengan API nyata lewat `npm run simulate:*` (daftar di `package.json`: `ai`, `dm`, `agent`, `ghost`, `schedules`, `dangling`, `polls`, `buttons`, `decency`, `honest`, `approach`, `skills`, `documents`, …; plus `probe:cache`) — laporkan hasil nyata, termasuk yang gagal.
4. Perbarui `AGENTS.md`/`Plan.md`/`README.md`/`/menu` bila menambah fitur atau command.

## Jebakan yang sudah pernah terjadi

- Menyisipkan kode lewat heredoc + string JS sering menghilangkan backslash (`\d`, `\n`) atau mengubah `\b` menjadi karakter backspace tak terlihat — untuk regex dan template literal pakai Edit/Write langsung, lalu `node --check` (cek juga `grep -c $'\x08' <file>`).
- Parser env: `Number("")` = 0; pakai pola `envNumber` yang mengabaikan string kosong. Di tes, pulihkan env dengan `delete` bila nilai lama `undefined`.
- GLM mengabaikan `response_format` saat tools aktif → jawaban akhir loop teks bebas + penanda `[[reply:#id]]`.
- Prompt cache: jangan taruh nilai yang berubah (jam, hitungan, acak) di depan prompt; yang berubah di akhir (detail di AGENTS.md).
- DNS lokal bisa mengembalikan IPv6 privat (`fd00::`) bersama IPv4 publik; `resolvePublic` memilih yang publik.
- Node ≥20 memanggil `lookup` dengan `{all:true}`; lookup kustom harus mendukung bentuk array.
- `npm install`/update Baileys menjalankan `scripts/patch-baileys.js` (postinstall); cek log `[PATCH]` sesudahnya.
