-- v34: angka bawaan Katrol Nilai di Pengaturan Nilai (maks. kenaikan, batas nilai tertinggi, nilai minimal).
-- Jalankan sekali di Supabase SQL Editor (aman diulang).
alter table public.pengaturan_nilai add column if not exists katrol jsonb;
