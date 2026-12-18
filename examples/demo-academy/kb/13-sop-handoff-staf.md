---
id: kb-staff-handoff-sop
title: SOP Internal Eskalasi dan Handoff Staf
owner: tim-operasional
audience: staff
status: published
effective_date: 2026-11-01
review_date: 2027-05-01
lang: id
---

# SOP Internal Eskalasi dan Handoff Staf

> **Khusus Staf Internal (`audience: staff`).** Dokumen ini tidak boleh dibagikan, dikutip, atau diakses oleh pengguna publik maupun agen dukungan publik.

## Jawaban Singkat

Setiap percakapan yang dialihkan ke mode `human` masuk ke grup Telegram staf (diatur di konfigurasi deployment) dengan kode eskalasi internal. Staf wajib menanggapi dalam maksimal **2 jam** pada jam operasional (Senin–Jumat, 09:00–17:00 WIB), menyelesaikan tindakan di sistem, lalu mengembalikan mode percakapan ke `ai` hanya setelah masalah tuntas.

## Kode Eskalasi Internal

| Kode | Pemicu | Pemilik Penanganan |
|---|---|---|
| `ESC-ADMIN` | Pengguna meminta berbicara dengan admin/staf secara eksplisit | Tim Dukungan |
| `ESC-REFUND` | Permintaan refund, pengecualian batas waktu, atau verifikasi cicilan | Tim Keuangan |
| `ESC-DISPUTE` | Komplain layanan, kualitas pengajar, atau sengketa tagihan | Lead Operasional |
| `ESC-PRIVACY` | Permintaan hapus data pribadi, koreksi izin wali, atau keluhan opt-out | Tim Operasional |
| `ESC-TECH` | Kegagalan sistem pembayaran, tautan kelas rusak, atau outbox `unknown` | Tim Operasional |

## Prosedur Pengambilan Alih Percakapan

1. Terima notifikasi handoff di Telegram staf beserta ringkasan konteks, ID percakapan terpseudonim, dan kode eskalasi.
2. Pastikan status `conversation_controls.mode` berada pada `human` sebelum membalas pelanggan agar balasan otomatis tidak keluar bersamaan.
3. Untuk status pengiriman `unknown` dari rekonsiliasi outbox, periksa riwayat kanal secara manual sebelum memutuskan mengirim ulang; **jangan pernah** mengirim ulang tanpa verifikasi.
4. Untuk permintaan pengecualian refund di luar kebijakan standar (misalnya setelah sesi ke-2 dengan surat keterangan dokter), wajib memperoleh persetujuan tertulis dari Lead Operasional sebelum mengonfirmasi ke peserta.

## Verifikasi Supresi dan Opt-Out Manual

- Jika pelanggan menyampaikan keberatan menerima pesan tanpa mengetik kata kunci tepat (`berhenti`/`stop`), staf wajib menambahkan nomor/akun tersebut ke tabel `app.suppressions` secara manual pada sesi yang sama.
- Pencabutan status supresi hanya boleh dilakukan jika pelanggan sendiri meminta secara eksplisit dan tercatat dengan tanggal persetujuan baru.

## Penutupan Handoff dan Pengembalian ke Mode AI

- Setelah kasus selesai dan pelanggan mengonfirmasi tidak ada pertanyaan lanjutan, catat ringkasan resolusi singkat di log internal.
- Kembalikan mode percakapan ke `ai` agar pertanyaan FAQ berikutnya kembali dilayani otomatis.
- Jangan mengembalikan mode ke `ai` pada kasus sengketa yang masih terbuka atau menunggu bukti transfer dari tim keuangan.
