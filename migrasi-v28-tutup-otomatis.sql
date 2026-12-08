-- v28: paket ujian online tertutup otomatis pukul 00.00 WIB; dibuka lagi hanya oleh Super Admin.
-- Jalankan di Supabase SQL Editor (aman diulang).
alter table public.paket_ujian add column if not exists tutup_otomatis_pada timestamptz;
alter table public.paket_ujian add column if not exists ditutup_otomatis boolean not null default false;

create or replace function public.tengah_malam_berikut() returns timestamptz language sql stable as $$
  select (date_trunc('day', now() at time zone 'Asia/Jakarta') + interval '1 day') at time zone 'Asia/Jakarta'
$$;

-- Paket yang sedang online saat migrasi: ditutup pada tengah malam berikutnya.
drop trigger if exists jaga_tutup_otomatis on public.paket_ujian;
update public.paket_ujian set tutup_otomatis_pada = public.tengah_malam_berikut()
  where status = 'siap' and tutup_otomatis_pada is null;

create or replace function public.jaga_tutup_otomatis() returns trigger language plpgsql as $$
begin
  if tg_op = 'INSERT' then
    new.ditutup_otomatis := false;
    new.tutup_otomatis_pada := case when new.status = 'siap' then public.tengah_malam_berikut() end;
    return new;
  end if;
  new.ditutup_otomatis := old.ditutup_otomatis;
  new.tutup_otomatis_pada := old.tutup_otomatis_pada;
  if old.status = 'siap' and old.tutup_otomatis_pada <= now() then
    new.status := 'ditutup';
    new.ditutup_otomatis := true;
  elsif new.status is distinct from old.status then
    if old.ditutup_otomatis and new.status <> 'ditutup'
       and coalesce(auth.role(), '') in ('anon', 'authenticated')
       and coalesce(auth.jwt() -> 'app_metadata' ->> 'role', '') <> 'superadmin' then
      raise exception 'Paket ini ditutup otomatis. Hanya Super Admin yang bisa mengaktifkannya kembali.';
    end if;
    if new.status = 'siap' then
      new.ditutup_otomatis := false;
      new.tutup_otomatis_pada := public.tengah_malam_berikut();
    end if;
  end if;
  return new;
end $$;

create trigger jaga_tutup_otomatis before insert or update on public.paket_ujian
  for each row execute function public.jaga_tutup_otomatis();

create or replace function public.tutup_paket_kedaluwarsa() returns void
language sql security definer set search_path = public as $$
  update public.paket_ujian set status = 'ditutup' where status = 'siap' and tutup_otomatis_pada <= now()
$$;
revoke all on function public.tutup_paket_kedaluwarsa() from public, anon;
grant execute on function public.tutup_paket_kedaluwarsa() to authenticated, service_role;

-- Jadwal harian 17.00 UTC = 00.00 WIB.
create extension if not exists pg_cron;
select cron.schedule('tutup-paket-ujian', '0 17 * * *', 'select public.tutup_paket_kedaluwarsa()');
