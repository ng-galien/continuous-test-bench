-- Rétention et chemins d'accès des relevés volumineux : empreinte des images d'affichage, index de purge des traces,
-- décompte des rejeux par parcours et par issue, statistiques des requêtes.

alter table display_image add column if not exists hash bytea;
comment on column display_image.hash is 'Empreinte SHA-256 du JPEG : une image identique n''est stockée qu''une fois et garde son numéro.';
create index if not exists display_image_hash on display_image (hash) where hash is not null;
create index if not exists display_image_capture on display_image (capture_id);
create index if not exists display_image_created on display_image (created_at);

create index if not exists span_received on span (received_at);

create index if not exists run_journey_outcome on run (journey_id, outcome) where outcome is not null;

do $$
begin
  create extension if not exists pg_stat_statements;
exception when others then
  raise notice 'pg_stat_statements non installée : %', sqlerrm;
end $$;

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'bench_reader') then
    grant pg_read_all_stats to bench_reader;
  end if;
exception when others then
  raise notice 'pg_read_all_stats non accordé à bench_reader : %', sqlerrm;
end $$;
