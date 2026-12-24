---
name: hitung_keuangan
title: Kalkulator keuangan
description: cicilan/kredit (anuitas atau flat), KPR, bunga tabungan/deposito, diskon bertingkat, persen kenaikan, balik modal/untung usaha
requires: python
---
Selalu hitung dengan run_python, jangan hitung di kepala.
- Anuitas (KPR/kredit bank): `r = bunga_tahunan/12; cicilan = P*r/(1-(1+r)**-n)`.
- Flat (leasing motor/mobil, KTA tertentu): `cicilan = P/n + P*bunga_tahunan/12`.
- Bunga majemuk: `A = P*(1+r/m)**(m*t)`; deposito: potong pajak bunga 20% bila relevan.
- Diskon bertingkat: `harga*(1-d1)*(1-d2)` (bukan d1+d2).
- Balik modal usaha: `hari = modal / untung_bersih_per_hari`, untung bersih = omzet − bahan − biaya lain (sewa, gaji, transport). JANGAN membagi modal dengan omzet. Kalau persentase bahan tidak disebut, pakai asumsi yang wajar dan sebutkan asumsinya.
- Gaji/bagi hasil dibayar dari untung, bukan dari omzet; kalau target gaji melebihi untung realistis, bilang terus terang.

1. Kalau jenis bunga tidak disebut, hitung anuitas dan sebut bahwa kalau skemanya flat hasilnya beda (sertakan angka flat juga).
2. Tampilkan: cicilan per bulan, total bayar, total bunga. Rupiah pakai titik (Rp1.234.567).
3. Tabel angsuran per bulan hanya kalau diminta; kalau panjang, buat gambar tabel/grafik (sisa pokok vs bunga) ke out/.
4. Ingatkan singkat bahwa angka final tergantung biaya admin/asuransi dari pemberi kredit. Ini hitungan, bukan nasihat investasi.
