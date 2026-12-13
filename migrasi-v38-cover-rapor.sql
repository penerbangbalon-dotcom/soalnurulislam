-- ============================================================
-- v38 - Cover Rapor: Identitas Sekolah & Identitas Peserta Didik
-- Jalankan SEKALI di Supabase SQL Editor (aman diulang).
-- Data inti siswa (nama, NIPD, tempat/tanggal lahir, alamat, HP) tetap di tabel students.
-- Tabel di bawah hanya menyimpan isian tambahan untuk cover rapor.
-- ============================================================
create table if not exists public.rapor_identitas_sekolah (
  id int primary key default 1 check (id = 1),
  nama_satuan text, npsn text, alamat1 text, alamat2 text, kode_pos text,
  website text, email text, telepon text, prefix_no_rapor text,
  updated_at timestamptz not null default now()
);
insert into public.rapor_identitas_sekolah (id, nama_satuan, npsn, alamat1, alamat2, kode_pos, website, email, telepon, prefix_no_rapor)
values (1, 'PKBM NURUL ISLAM', 'P9934650', 'Dusun Sindangpalay RT.009 RW.003', 'Kab. Karawang Prov. Jawa Barat', '41381',
        'https://www.pkbmnurulislam.sch.id', 'pkbm.nurulislam@gmail.com', '081399911353', '018')
on conflict (id) do nothing;

create table if not exists public.rapor_identitas_siswa (
  siswa_nisn text primary key,
  no_rapor text, judul_program text,
  agama text, anak_ke text, telepon_rumah text,
  diterima_kelas text, diterima_tanggal date, diterima_sebagai text,
  nama_ayah text, nama_ibu text, pekerjaan_ayah text, pekerjaan_ibu text,
  nama_wali text, pekerjaan_wali text,
  updated_at timestamptz not null default now()
);

-- aman bila tabel sudah terlanjur dibuat dengan versi sebelumnya
alter table public.rapor_identitas_siswa add column if not exists telepon_rumah text;
alter table public.rapor_identitas_siswa add column if not exists diterima_sebagai text;

alter table public.rapor_identitas_sekolah enable row level security;
alter table public.rapor_identitas_siswa enable row level security;
drop policy if exists "guru login bisa akses identitas sekolah rapor" on public.rapor_identitas_sekolah;
create policy "guru login bisa akses identitas sekolah rapor" on public.rapor_identitas_sekolah for all
  using (auth.role() = 'authenticated') with check (auth.role() = 'authenticated');
drop policy if exists "guru login bisa akses identitas siswa rapor" on public.rapor_identitas_siswa;
create policy "guru login bisa akses identitas siswa rapor" on public.rapor_identitas_siswa for all
  using (auth.role() = 'authenticated') with check (auth.role() = 'authenticated');
