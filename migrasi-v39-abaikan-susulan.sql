-- ============================================================
-- v39 - Arsip Nilai: "Abaikan nilai" dan penanda "Susulan"
-- Jalankan SEKALI di Supabase SQL Editor (aman diulang).
-- Tabel arsip_nilai TIDAK diubah. Penanda disimpan terpisah, per sesi (sesi_id),
-- sehingga nilai asli tetap utuh dan penanda bisa dibatalkan kapan saja.
-- ============================================================
create table if not exists public.arsip_penyesuaian (
  sesi_id uuid primary key,
  siswa_nisn text, siswa_nama text, paket_judul text, mapel_nama text,
  abaikan boolean not null default false,
  alasan_abaikan text,
  susulan boolean not null default false,
  susulan_aturan text check (susulan_aturan in ('kkm','maks','potong')),
  susulan_nilai numeric,
  alasan_susulan text,
  diubah_oleh text,
  diubah_pada timestamptz not null default now(),
  check (not abaikan or char_length(btrim(coalesce(alasan_abaikan,''))) >= 10),
  check (not susulan or (susulan_aturan is not null and char_length(btrim(coalesce(alasan_susulan,''))) >= 10)),
  check (susulan_aturan is null or susulan_aturan = 'kkm' or susulan_nilai is not null)
);
create index if not exists arsip_penyesuaian_nisn_idx on public.arsip_penyesuaian (siswa_nisn);

alter table public.arsip_penyesuaian enable row level security;
drop policy if exists "guru login baca penyesuaian arsip" on public.arsip_penyesuaian;
drop policy if exists "guru login tulis penyesuaian arsip" on public.arsip_penyesuaian;
create policy "guru login baca penyesuaian arsip" on public.arsip_penyesuaian for select
  using (auth.role() = 'authenticated');
-- Pembatasan "hanya Admin / Super Admin" ditegakkan di aplikasi (sama seperti katrol dan nilai manual).
create policy "guru login tulis penyesuaian arsip" on public.arsip_penyesuaian for all
  using (auth.role() = 'authenticated') with check (auth.role() = 'authenticated');
