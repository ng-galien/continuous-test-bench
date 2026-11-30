-- Missions d'agents : rôle, objectif, identité prouvée par un jeton. S'applique après bench/sql/schema.sql.

create table if not exists mission (
  id serial primary key,
  role text not null check (role in ('proposer', 'validator', 'responder', 'maintainer')),
  project_id int references project (id),
  product_id int references product (id),
  unit_id int references product_unit (id),
  objective text not null,
  limits jsonb not null default '[]',
  agent text not null,
  state text not null default 'created' check (state in ('created', 'running', 'ended', 'stopped', 'expired')),
  created_by text,
  created_at timestamptz not null default now(),
  started_at timestamptz,
  last_seen_at timestamptz,
  expires_at timestamptz,
  ended_at timestamptz,
  result jsonb,
  stopped_by text
);
comment on table mission is 'Mission d''agent : rôle, projet, produit, unité, objectif, limites, nom d''agent et état. Une mission en cours (created, running) tient son nom d''agent.';

create unique index if not exists mission_agent_live on mission (agent) where state in ('created', 'running');
create index if not exists mission_state on mission (state, id);

create table if not exists mission_token (
  hash text primary key,
  mission_id int not null references mission (id),
  issued_at timestamptz not null default now(),
  revoked_at timestamptz
);
comment on table mission_token is 'Empreinte SHA-256 du jeton d''une mission ; le jeton lui-même n''est jamais gardé.';
create index if not exists mission_token_mission on mission_token (mission_id);

alter table capture add column if not exists mission_id int references mission (id);
alter table proposal add column if not exists mission_id int references mission (id);
alter table run add column if not exists mission_id int references mission (id);
alter table feedback add column if not exists mission_id int references mission (id);
alter table loop_event add column if not exists mission_id int references mission (id);
create index if not exists loop_event_mission on loop_event (mission_id, id) where mission_id is not null;

grant select on mission to bench_reader;
revoke all on mission_token from bench_reader;
