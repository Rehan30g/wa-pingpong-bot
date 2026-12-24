---
name: stiker_kustom
title: Stiker kustom dari gambar/video
description: jadiin foto/video/GIF stiker WA (bisa animasi), potong satu lembar berisi banyak gambar jadi stiker satu per satu, atau hapus latar bila diminta
requires: edit_media
---
LATAR: bawaan = APA ADANYA. Jangan membuang latar kecuali peminta menyebutnya ("hapus latar", "transparan", "background ilangin"). Foto yang tidak persegi: muat utuh ke 512×512 dengan sisi kosong transparan, jangan dipotong.

SATU LEMBAR BANYAK GAMBAR → stiker satu per satu (subagent, di /work):
a. Lihat gambarnya (view_image), hitung ada berapa gambar dan susunannya (baris × kolom).
b. Potong per sel/panel. Cari batasnya dari garis atau warna sela antar panel (profil baris/kolom), bukan angka tebakan. Latar panelnya ikut.
c. Tiap hasil: muat utuh ke 512×512 webp, susun satu lembar kontak, cek dengan view_image: jumlah pas, tidak ada yang terpotong, tidak ada sisa panel sebelah.
d. submit_file as=sticker satu per satu, urut kiri→kanan atas→bawah.

KALAU DIMINTA LATAR TRANSPARAN:
- Latar polos satu warna, atau tiap gambar punya garis pinggir putih tebal → opencv/numpy (warna latar + komponen tersambung).
- Latar bermotif, bergradasi, foto, atau tepi berbulu → kalau generate_image tersedia, LANGSUNG pakai SEKALI: transparent=true, sources = seluruh gambar, prompt: buang latar saja; posisi, jumlah, dan gambar tidak boleh berubah; sisakan jarak antar gambar. Lalu pisahkan tiap gambar dari alpha-nya (cv2.connectedComponents).
- Cara opencv sudah 3× diperbaiki dan masih kotor → pindah ke generate_image. Tidak tersedia: cv2.grabCut per sel. Jangan mengunduh model AI besar.
- Membuang latar bisa ikut menghapus benda di gambar (kasur, kursi): sebut di laporan apa yang hilang.

STIKER DARI SATU FOTO/VIDEO:
1. Tentukan sumber: pesan media yang di-reply atau disebut (#nomor). Kalau tidak jelas yang mana, pakai media terakhir dari peminta.
2. media_edit dengan output "sticker":
   - video/GIF: trim ke bagian yang diminta, maksimal 6 detik (default 3 detik pertama bila tidak disebut); kalau peminta ingin "seluruhnya" tapi terlalu panjang, pakai speed ≤ 2 dulu;
   - teks: op text (position bottom default, top bila diminta), teks singkat HURUF BESAR untuk meme;
   - crop_square hanya kalau diminta "kotak/fokus tengah".
3. Kalau gagal karena ukuran, ulangi dengan trim lebih pendek atau resize width 384.
4. Jawab sangat singkat ("nih stikernya"); stiker terkirim di bawah.
5. Kalau diminta sekalian disimpan ke koleksi Grad, bilang bisa disimpan setelah stikernya muncul di chat (reply stikernya + "simpan").
