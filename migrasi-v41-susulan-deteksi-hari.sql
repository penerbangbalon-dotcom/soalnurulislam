-- v41 - Deteksi susulan otomatis dari HARI PENGERJAAN (UTS/UAS). Jalankan SEKALI (aman diulang). Butuh v40.
-- Tidak mengubah data lama. Awalnya NONAKTIF; aktifkan di menu Arsip Nilai > kartu "Susulan otomatis".
alter table public.pengaturan_susulan add column if not exists deteksi_jadwal boolean not null default false;
alter table public.pengaturan_susulan add column if not exists toleransi_hari int not null default 0 check (toleransi_hari between 0 and 14);
