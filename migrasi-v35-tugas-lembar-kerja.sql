-- ============================================================
-- MIGRASI v35 — LEMBAR KERJA DENGAN GAMBAR (AI) PADA KELOLA TUGAS
-- Jalankan SEKALI di Supabase SQL Editor. Aman dijalankan ulang (idempotent).
-- Hanya MENAMBAH 2 kolom pada tabel tugas; data lama tidak diubah.
-- Prasyarat: migrasi-v16-tugas-syarat-rapor.sql sudah dijalankan.
-- ============================================================

-- gambar_svg     : gambar pendukung tugas (kode SVG, teks) — tampil di halaman siswa dan di hasil cetak
-- kunci_jawaban  : kunci + langkah penyelesaian, HANYA untuk guru (tidak pernah dikirim ke siswa)
alter table public.tugas add column if not exists gambar_svg text;
alter table public.tugas add column if not exists kunci_jawaban text;
