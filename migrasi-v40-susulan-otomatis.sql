-- ============================================================
-- v40 - Susulan OTOMATIS
-- Jalankan SEKALI di Supabase SQL Editor (aman diulang). Butuh migrasi-v39 sudah dijalankan.
-- Siswa yang ditandai "Susulan" pada paket tertentu (menu Belum Mengikuti Ujian) otomatis
-- dikenai aturan susulan ketika nilainya dihitung. Awalnya NONAKTIF; aktifkan di menu Arsip Nilai.
-- ============================================================
create table if not exists public.pengaturan_susulan (
  id int primary key default 1 check (id = 1),
  aktif boolean not null default false,
  aturan text not null default 'kkm' check (aturan in ('kkm','maks','potong')),
  nilai numeric,
  diubah_oleh text,
  diubah_pada timestamptz not null default now()
);
insert into public.pengaturan_susulan (id) values (1) on conflict (id) do nothing;
alter table public.pengaturan_susulan enable row level security;
drop policy if exists "guru login baca pengaturan susulan" on public.pengaturan_susulan;
drop policy if exists "guru login tulis pengaturan susulan" on public.pengaturan_susulan;
create policy "guru login baca pengaturan susulan" on public.pengaturan_susulan for select using (auth.role() = 'authenticated');
create policy "guru login tulis pengaturan susulan" on public.pengaturan_susulan for all
  using (auth.role() = 'authenticated') with check (auth.role() = 'authenticated');

-- Pengecualian per baris: "Bukan susulan" (mengecualikan satu nilai dari aturan otomatis)
alter table public.arsip_penyesuaian add column if not exists bukan_susulan boolean not null default false;
