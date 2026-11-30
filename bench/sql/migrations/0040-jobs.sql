-- Tâches déclenchées par l'API, exécutées par le banc ; portées des jetons étendues au déclenchement et aux missions.

create table if not exists job (
  id serial primary key,
  kind text not null check (kind in ('replay', 'baseline')),
  project_id int references project (id),
  journey text,
  account text,
  product_id int references product (id),
  state text not null default 'queued' check (state in ('queued', 'running', 'succeeded', 'failed')),
  requested_by text not null,
  token_id int references api_token (id),
  idempotency_key text,
  request_hash text not null,
  created_at timestamptz not null default now(),
  started_at timestamptz,
  finished_at timestamptz,
  run_id int references run (id),
  baseline_id int references baseline (id),
  error text,
  check ((kind = 'replay') = (project_id is not null and journey is not null)),
  check ((kind = 'baseline') = (product_id is not null)),
  check ((state in ('succeeded', 'failed')) = (finished_at is not null))
);
comment on table job is 'Tâche demandée par l''API : rejeu d''un parcours ou baseline d''un produit ; le banc la prend, l''exécute et la clôt.';
comment on column job.requested_by is 'Libellé du jeton qui a inscrit la tâche.';
comment on column job.idempotency_key is 'Clé d''idempotence donnée par l''appelant, unique par jeton ; la même demande avec la même clé rend la même tâche.';

create unique index if not exists job_idempotency on job (token_id, idempotency_key) where idempotency_key is not null;
create index if not exists job_pending on job (state, id) where state in ('queued', 'running');
create index if not exists job_product on job (product_id, id) where product_id is not null;

alter table api_token drop constraint if exists api_token_scopes_check;
alter table api_token add constraint api_token_scopes_check
  check (cardinality(scopes) > 0 and scopes <@ array['bench:read', 'events:read', 'jobs:run', 'missions:manage']::text[]);
comment on column api_token.scopes is 'Portées accordées : bench:read (ressources), events:read (événements), jobs:run (déclenchement de rejeux et de baselines), missions:manage (missions d''agents).';

grant select on job to bench_reader;
