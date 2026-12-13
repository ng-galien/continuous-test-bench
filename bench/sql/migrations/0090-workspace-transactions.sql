-- Transactions séquentielles de workspace sur tronc unique et rôles coder / reviewer.

alter table mission drop constraint if exists mission_role_check;
alter table mission add constraint mission_role_check
  check (role in ('proposer', 'validator', 'responder', 'maintainer', 'coder', 'reviewer'));

create table if not exists workspace_tx (
  id serial primary key,
  project_id int not null references project (id),
  task_ref text not null,
  declared_scope jsonb not null default '[]',
  state text not null default 'open'
    check (state in ('open', 'reviewing', 'accepted', 'changes_required', 'committed', 'rolled_back', 'expired')),
  base_state text not null,
  base_commit text not null,
  base_branch text not null,
  current_state text not null,
  candidate_state text,
  holder_agent text not null,
  holder_mission_id int references mission (id),
  writer_closed_at timestamptz,
  review_verdict text check (review_verdict in ('accept', 'changes_required')),
  review_state text,
  reviewed_by text,
  reviewed_mission_id int references mission (id),
  review_reason text,
  reviewed_at timestamptz,
  announced_vs_written jsonb,
  commit_sha text,
  commit_tree text,
  commit_message text,
  committed_at timestamptz,
  rolled_back_at timestamptz,
  rollback_reason text,
  promoted_at timestamptz,
  promoted_branch text,
  promoted_by text,
  promoted_commit text,
  pushed_remote text,
  expires_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

comment on table workspace_tx is 'Transaction séquentielle de workspace sur un projet : une seule active à la fois (open, reviewing, accepted, changes_required), de S0 vers S1 puis commit sur trunk ou rollback vers S0.';

create unique index if not exists workspace_tx_active_project
  on workspace_tx (project_id)
  where state in ('open', 'reviewing', 'accepted', 'changes_required');

create index if not exists workspace_tx_project_state on workspace_tx (project_id, state, id desc);
create index if not exists workspace_tx_candidate_state on workspace_tx (project_id, candidate_state) where candidate_state is not null;
create index if not exists workspace_tx_commit_tree on workspace_tx (project_id, commit_tree) where commit_tree is not null;

create table if not exists workspace_tx_op (
  id serial primary key,
  tx_id int not null references workspace_tx (id),
  kind text not null check (kind in ('open', 'write', 'edit', 'delete', 'exec', 'finish', 'review', 'commit', 'rollback', 'promote', 'expire')),
  actor text not null,
  mission_id int references mission (id),
  detail jsonb not null default '{}',
  before_state text,
  after_state text,
  created_at timestamptz not null default now()
);

comment on table workspace_tx_op is 'Journal d''audit des écritures, commandes proxifiées et transitions d''une transaction de workspace.';

create index if not exists workspace_tx_op_tx on workspace_tx_op (tx_id, id);

grant select on workspace_tx to bench_reader;
grant select on workspace_tx_op to bench_reader;
