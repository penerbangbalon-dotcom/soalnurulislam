-- ============================================================
-- v37 — Hari efektif semester SERAGAM untuk semua kelas
-- Jalankan SEKALI di Supabase SQL Editor (aman diulang).
-- Hari efektif = hari aktif sekolah (Senin-Jumat, dari school_settings.hari_aktif)
-- dalam rentang semester, dikurangi tanggal pada tabel hari_libur
-- (hari libur nasional, cuti bersama, dan libur kalender pendidikan).
-- ============================================================
create table if not exists public.kalender_semester (
  tahun_ajaran text not null,
  semester text not null check (semester in ('Ganjil','Genap')),
  mulai date not null,
  selesai date not null,
  updated_at timestamptz not null default now(),
  primary key (tahun_ajaran, semester),
  check (selesai >= mulai)
);
alter table public.kalender_semester enable row level security;
drop policy if exists "guru login bisa akses semua" on public.kalender_semester;
create policy "guru login bisa akses semua" on public.kalender_semester for all using (auth.role() = 'authenticated');

create or replace function public.hari_efektif(p_start date, p_end date)
returns integer
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_hari int[];
  v_n int;
begin
  if coalesce(auth.role(), '') not in ('authenticated', 'service_role') then
    raise exception 'Tidak diizinkan' using errcode = '42501';
  end if;
  if p_start is null or p_end is null or p_end < p_start then
    return 0;
  end if;
  v_hari := coalesce((select hari_aktif from school_settings where id = 1), '{1,2,3,4,5}');
  select count(*)::int into v_n
  from generate_series(p_start, p_end, interval '1 day') as d
  where extract(isodow from d)::int = any (v_hari)
    and not exists (select 1 from hari_libur hl where hl.tanggal = d::date);
  return v_n;
end;
$$;
grant execute on function public.hari_efektif(date, date) to authenticated;
