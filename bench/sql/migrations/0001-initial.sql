create table if not exists journey (
  id serial primary key,
  name text not null unique,
  title text not null,
  definition jsonb not null,
  created_at timestamptz not null default now()
);

create table if not exists ruleset (
  hash text primary key,
  kind text not null check (kind in ('rules', 'invariants')),
  content jsonb not null,
  first_seen timestamptz not null default now()
);

create table if not exists source_blob (
  hash text primary key,
  path text not null,
  content text not null
);

create table if not exists source_head (
  path text primary key,
  hash text not null references source_blob (hash),
  observed_at timestamptz not null default now()
);

create table if not exists capture (
  id serial primary key,
  journey_id int references journey (id),
  journey_name text not null,
  origin text not null check (origin in ('session', 'run')),
  agent text,
  variables jsonb not null default '{}',
  rules_hash text references ruleset (hash),
  started_at timestamptz not null default now(),
  finished_at timestamptz
);

create table if not exists capture_step (
  capture_id int not null references capture (id) on delete cascade,
  ordinal int not null,
  action jsonb not null,
  outcome text not null check (outcome in ('done', 'failed')),
  error text,
  measures jsonb not null,
  breaches jsonb not null default '[]',
  coverage jsonb not null default '{}',
  trace_id text not null,
  started_at timestamptz not null,
  duration_ms int not null,
  primary key (capture_id, ordinal)
);

create table if not exists span (
  trace_id text not null,
  span_id text not null,
  parent_span_id text,
  source text not null check (source in ('bench', 'browser', 'server')),
  service text,
  name text not null,
  kind int,
  start_ns numeric not null,
  end_ns numeric not null,
  status_code int,
  attributes jsonb not null default '{}',
  received_at timestamptz not null default now(),
  primary key (trace_id, span_id)
);

create table if not exists code_change (
  id serial primary key,
  detected_at timestamptz not null,
  files jsonb not null,
  ready_at timestamptz
);

create table if not exists proposal (
  id serial primary key,
  journey_name text not null,
  kind text not null check (kind in ('reference', 'replacement')),
  capture_id int not null references capture (id),
  run_id int,
  proposed_by text not null,
  reason text not null,
  explanations jsonb not null default '[]',
  definition jsonb not null,
  status text not null default 'pending' check (status in ('pending', 'validated', 'rejected')),
  created_at timestamptz not null default now()
);

create table if not exists validation (
  id serial primary key,
  proposal_id int not null references proposal (id),
  decision text not null check (decision in ('validated', 'rejected')),
  validated_by text not null,
  reason text not null,
  at timestamptz not null default now()
);

create table if not exists reference (
  id serial primary key,
  journey_id int not null references journey (id),
  capture_id int not null references capture (id),
  proposal_id int not null references proposal (id),
  validation_id int not null references validation (id),
  selection_capture_id int not null references capture (id),
  created_at timestamptz not null default now(),
  replaced_at timestamptz,
  replaced_by int references reference (id)
);

create unique index if not exists reference_active on reference (journey_id) where replaced_at is null;

create table if not exists run (
  id serial primary key,
  journey_id int not null references journey (id),
  reference_id int not null references reference (id),
  capture_id int not null references capture (id),
  change_id int references code_change (id),
  trigger text not null check (trigger in ('change', 'agent')),
  requested_by text,
  outcome text check (outcome in ('clean', 'deviations', 'failed')),
  started_at timestamptz not null default now(),
  finished_at timestamptz
);

create table if not exists run_step (
  run_id int not null references run (id) on delete cascade,
  ordinal int not null,
  volatile_ignored jsonb not null default '[]',
  primary key (run_id, ordinal)
);

create table if not exists deviation (
  id serial primary key,
  run_id int not null references run (id) on delete cascade,
  ordinal int not null,
  measure text not null,
  class text not null check (class in ('strict', 'budget', 'invariant')),
  kind text not null,
  reference jsonb,
  observed jsonb,
  trace_id text,
  changed_functions jsonb not null default '[]'
);

create table if not exists response (
  id serial primary key,
  change_id int not null unique references code_change (id),
  ready_at timestamptz not null default now(),
  delay_ms int not null,
  body jsonb not null
);

create table if not exists loop_event (
  id serial primary key,
  at timestamptz not null default now(),
  kind text not null,
  change_id int,
  run_id int,
  proposal_id int,
  journey_name text,
  actor text,
  detail jsonb not null default '{}'
);

create table if not exists feedback (
  id serial primary key,
  at timestamptz not null default now(),
  agent text not null,
  nature text not null check (nature in ('lent', 'pénible', 'ambigu', 'manquant', 'utile')),
  text text not null,
  about text,
  delay_ms int
);

alter table code_change add column if not exists origin text not null default 'watch';
alter table code_change add column if not exists includes jsonb not null default '[]';
alter table run add column if not exists error text;
alter table capture_step add column if not exists code_version int;
comment on column capture_step.code_version is 'Version du code au moment du pas : numéro du dernier code_change détecté au plus tard au début du pas (null : aucun avant).';
alter table run drop constraint if exists run_outcome_check;
alter table run add constraint run_outcome_check check (outcome in ('clean', 'deviations', 'failed', 'interrupted', 'error'));

alter table proposal add column if not exists withdrawn_by text;
alter table proposal add column if not exists withdrawn_at timestamptz;
alter table proposal drop constraint if exists proposal_status_check;
alter table proposal add constraint proposal_status_check check (status in ('pending', 'validated', 'rejected', 'withdrawn'));
alter table feedback add column if not exists status text;
alter table feedback add column if not exists fix_commit text;
alter table feedback add column if not exists reason text;
alter table feedback add column if not exists settled_by text;
alter table feedback add column if not exists settled_at timestamptz;
update feedback set status = 'ouvert' where status is null and nature <> 'utile';
alter table feedback add column if not exists source text not null default 'agent' check (source in ('agent', 'humain'));
insert into loop_event (at, kind, actor, detail)
select f.settled_at, 'feedback-follow-up', f.settled_by,
       jsonb_strip_nulls(jsonb_build_object('feedback', f.id, 'status', f.status, 'commit', f.fix_commit, 'reason', f.reason))
  from feedback f
 where f.settled_at is not null and f.settled_by is not null
   and not exists (select 1 from loop_event e where e.kind = 'feedback-follow-up' and (e.detail->>'feedback')::int = f.id);
alter table feedback drop constraint if exists feedback_status_check;
alter table feedback add constraint feedback_status_check check (
  case
    when nature = 'utile' then status is null or (status = 'corrigé' and fix_commit is not null and settled_by is not null)
    when status = 'ouvert' then fix_commit is null
    when status = 'corrigé' then fix_commit is not null and settled_by is not null
    when status = 'non retenu' then reason is not null and settled_by is not null
    else false
  end
);

comment on column reference.capture_id is 'Enregistrement validé : les pas auxquels chaque rejeu est comparé.';
comment on column reference.selection_capture_id is 'Version vue par la référence : capture de son dernier passage propre, l''enregistrement validé puis chaque rejeu sans écart.';

alter table capture_step add column if not exists display jsonb;
comment on column capture_step.display is 'Affichage mesuré du pas : largeurs et durée de chacune, défauts par règle avec l''image de leur largeur (null : non mesuré).';
create table if not exists display_image (
  id serial primary key,
  capture_id int not null references capture (id) on delete cascade,
  ordinal int not null,
  width int not null,
  jpeg bytea not null,
  created_at timestamptz not null default now()
);

create table if not exists bench_state (
  id int primary key check (id = 1),
  phase text not null,
  phase_since timestamptz not null,
  active_runs jsonb not null default '[]',
  app_reachable boolean not null,
  app_since timestamptz not null,
  app_pid int,
  updated_at timestamptz not null default now()
);

alter table bench_state add column if not exists sessions jsonb not null default '[]';
alter table bench_state add column if not exists bench_since timestamptz;

do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'bench_reader') then
    create role bench_reader login;
  end if;
end $$;

grant usage on schema public to bench_reader;
grant select on all tables in schema public to bench_reader;

create table if not exists project (
  id serial primary key,
  name text not null unique,
  dir text,
  registered_at timestamptz,
  retired_at timestamptz,
  created_at timestamptz not null default now()
);
comment on table project is 'Projet observé : dossier qui porte bench/contract.json. Inscrit : dir connu et retired_at nul.';

do $$
begin
  if not exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'journey' and column_name = 'project_id') then
    if exists (select 1 from journey) or exists (select 1 from code_change) or exists (select 1 from capture) then
      insert into project (name, created_at)
      values ('sample-app', least((select min(created_at) from journey), (select min(detected_at) from code_change), (select min(started_at) from capture), now()))
      on conflict (name) do nothing;
    end if;
    alter table journey add column project_id int references project (id);
    alter table capture add column project_id int references project (id);
    alter table run add column project_id int references project (id);
    alter table reference add column project_id int references project (id);
    alter table code_change add column project_id int references project (id);
    alter table proposal add column project_id int references project (id);
    alter table loop_event add column project_id int references project (id);
    alter table feedback add column project_id int references project (id);
    update journey set project_id = (select id from project where name = 'sample-app');
    update capture set project_id = (select id from project where name = 'sample-app');
    update run set project_id = (select id from project where name = 'sample-app');
    update reference set project_id = (select id from project where name = 'sample-app');
    update code_change set project_id = (select id from project where name = 'sample-app');
    update proposal set project_id = (select id from project where name = 'sample-app');
    update loop_event set project_id = (select id from project where name = 'sample-app')
     where change_id is not null or run_id is not null or proposal_id is not null or journey_name is not null
        or kind like 'app-%' or kind like 'contract-%' or kind like 'session-%' or kind like 'change-%';
    update feedback f set project_id = (select id from project where name = 'sample-app')
     where exists (select 1 from journey j where position(j.name in coalesce(f.about, '') || ' ' || f.text) > 0);
  end if;
end $$;

create index if not exists journey_project on journey (project_id);
create index if not exists run_project on run (project_id, id);
create index if not exists code_change_project on code_change (project_id, id);
create index if not exists proposal_project on proposal (project_id, id);

alter table capture_step add column if not exists warnings jsonb not null default '[]';
comment on column capture_step.warnings is 'Avertissements du pas : traces serveur reçues en nombre insuffisant, couverture serveur absente.';
alter table bench_state add column if not exists projects jsonb not null default '[]';
comment on column bench_state.projects is 'État de chaque projet inscrit : phase, rejeux en cours, sessions, instance joignable ou non.';

create or replace view reference_seen_source as
select j.name as journey, r.id as reference, c.id as capture, c.origin, run.id as run, c.finished_at as seen_at,
       f.key as path, f.value->>'hash' as hash, count(*)::int as steps, j.project_id
  from reference r
  join journey j on j.id = r.journey_id
  join capture c on c.id = r.selection_capture_id
  left join run on run.capture_id = c.id
  join capture_step s on s.capture_id = c.id and s.ordinal > 0
  cross join lateral jsonb_each(s.coverage) f
 where r.replaced_at is null
 group by j.name, r.id, c.id, c.origin, run.id, c.finished_at, f.key, f.value->>'hash', j.project_id;

grant select on all tables in schema public to bench_reader;

alter table journey add column if not exists account text;
comment on column journey.account is 'Compte sous lequel le parcours tourne (comptes du projet) ; nul sans compte. Le nom du parcours est alors parcours@compte.';

create table if not exists product (
  id serial primary key,
  name text not null unique,
  label text not null,
  repository text not null,
  projection text not null,
  retired_at timestamptz,
  unique (repository, projection)
);

create table if not exists product_project (
  product_id int not null references product(id),
  project_id int primary key references project(id)
);

create table if not exists product_unit (
  id serial primary key,
  product_id int not null references product(id),
  name text not null,
  label text not null,
  ci boolean not null,
  position int not null,
  unique (product_id, name)
);

alter table journey add column if not exists unit_id int references product_unit(id);
alter table proposal add column if not exists unit_id int references product_unit(id);
grant select on product, product_project, product_unit to bench_reader;
