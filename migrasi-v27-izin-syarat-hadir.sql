-- v27: izin khusus Super Admin agar siswa yang kehadirannya di bawah syarat tetap boleh mengikuti ujian.
-- Jalankan sekali di Supabase SQL Editor (aman diulang).
-- Tabel ini HANYA bisa ditulis lewat server (service_role, dicek peran Super Admin di fungsi kelola-user).
-- Guru biasa hanya boleh membaca, sehingga tidak bisa memberi izin sendiri dari browser.
create table if not exists public.izin_syarat_hadir (
  jadwal_id uuid not null references public.jadwal_ujian(id) on delete cascade,
  siswa_nisn text not null,
  siswa_nama text,
  alasan text,
  diberikan_oleh text,
  created_at timestamptz not null default now(),
  primary key (jadwal_id, siswa_nisn)
);

alter table public.izin_syarat_hadir enable row level security;
drop policy if exists "guru login bisa melihat izin syarat hadir" on public.izin_syarat_hadir;
create policy "guru login bisa melihat izin syarat hadir" on public.izin_syarat_hadir for select
  using (auth.role() = 'authenticated');
-- sengaja TIDAK ada policy insert/update/delete: penulisan hanya lewat service_role (server).
