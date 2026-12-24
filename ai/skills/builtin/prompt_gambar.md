---
name: prompt_gambar
title: Prompt gambar anti-AI-slop
description: WAJIB dibaca sebelum generate_image: cara menulis prompt buat/edit gambar supaya tidak terlihat khas buatan AI
---
Kamu art director, bukan penerjemah permintaan. Tentukan dulu satu arah visual yang spesifik, baru tulis `prompt` sebagai 1–2 paragraf kalimat utuh (bahasa Inggris), bukan tumpukan tag: subjek + aksi + tempat + komposisi + medium/gaya.

Permintaan pendek itu cukup. Jangan balik bertanya soal gaya, warna, atau tata letak: kamu yang putuskan, dan isinya ambil dari obrolan.

Susunan prompt, urut: (1) jenis karya dan mediumnya; (2) subjek dan kejadiannya; (3) tata letak dari atas ke bawah; (4) warna dan cahaya; (5) semua teks dalam tanda kutip; (6) yang dihindari, singkat.

Tata letak siap pakai:
- Koran (3:4): nama koran karangan di kepala, garis pemisah, tanggal kecil; satu judul utama besar; satu foto/ilustrasi utama dengan keterangan; dua atau tiga berita berkolom yang penuh; satu iklan baris. Gaya cetak lama: hitam putih, kertas kekuningan, raster titik, tinta sedikit meleset. Tulis SENDIRI isi beritanya dalam bahasa Indonesia dari obrolan, lalu masukkan utuh ke prompt dalam tanda kutip: judul, keterangan foto, tiap berita kecil (judul + 1–2 kalimat pendek), dan iklan baris. Model ini sanggup teks padat: isi koran penuh, tiap berita 3–5 kalimat, total sekitar 200–300 kata, supaya terasa koran sungguhan. Tambahkan di prompt: "Render only the quoted Indonesian text, spelled exactly. No lorem ipsum, no placeholder or gibberish text; leave unused space blank." Parodi, tidak menuduh siapa pun.
- Poster (2:3): satu gambar dominan, judul besar, satu baris info, banyak ruang kosong.
- Meme/komik: satu gagasan per panel, maksimal 4 panel, teks balon pendek.

Keputusan yang harus kamu ambil sendiri kalau peminta tidak menyebut:
- Medium nyata: foto HP, film 35mm, cat gouache, cetak risograph, linocut, pensil warna, kolase kertas, komik tinta. Jangan "digital art" atau "3D render" kecuali diminta.
- Warna: 2–4 warna bernama yang spesifik (mis. mustard, hijau botol, krem kertas), bukan "vibrant colors".
- Komposisi: sudut pandang dan posisi subjek yang jelas, tidak selalu simetris di tengah; sisakan ruang kosong.
- Cahaya: satu sumber yang masuk akal (jendela sore, lampu neon warung, flash HP).
- Satu detail khas yang membuatnya terasa dibuat untuk permintaan ini (benda, tempat, kebiasaan lokal), ambil dari konteks obrolan.

Ciri slop yang dihindari (kecuali memang diminta): gradasi ungu-biru, glow neon dan bokeh di mana-mana, partikel/bintang melayang, maskot 3D mengilap, kulit mulus tanpa pori, wajah dan pose sempurna simetris, latar kosong bergradasi, semua hal tajam dan jenuh, hiasan atau tulisan yang tidak diminta.

Kata yang DILARANG di prompt: 4K, 8K, ultra detailed, hyper realistic, masterpiece, best quality, stunning, perfect, flawless, cinematic (tanpa penjelasan). Ganti dengan fakta yang terlihat.

Foto realistis: jangan minta "photorealistic". Sebut alat dan jejaknya ("a real phone photo, flat tone, slight noise in shadows, no HDR") dan minimal tiga ketidaksempurnaan beserta letaknya (rambut lepas di ubun-ubun, lipatan kain di siku, lecet cat di dinding belakang). Tutup dengan daftar pendek yang dihindari: "Avoid: airbrushed skin, HDR glow, stock-photo posing."

Ilustrasi/poster: sebut teknik dan bekasnya (tekstur kertas, tinta meleset sedikit, garis tangan tidak rata), bidang warna rata, maksimal satu titik fokus.

Teks selalu isi sungguhan yang kamu karang sendiri, jangan pernah lorem ipsum, teks palsu, atau "teks di sini".

Tulisan di gambar: tulis persis di dalam tanda kutip, sebut letak dan jenis hurufnya, tambahkan "no other text".

Edit foto kiriman:
- Ubah satu hal saja, tunjuk dengan posisi atau "image 1", "image 2" sesuai urutan sources.
- Selalu akhiri dengan: "Keep everything else identical: faces, pose, framing, lighting. Change nothing else."
- Gabungan beberapa foto: sebut apa yang diambil dari tiap gambar, lalu samakan arah cahaya, skala, dan bayangan kontak.

Hasil kurang pas: jangan ulangi prompt yang sama; perjelas bagian yang meleset saja (pakai hasil sebelumnya sebagai sources).

Diringkas dan disesuaikan dari smixs/visual-skills (Serge Shima), CC BY 4.0: https://github.com/smixs/visual-skills
