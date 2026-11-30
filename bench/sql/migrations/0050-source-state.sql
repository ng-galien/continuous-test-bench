-- États nommés des sources de chaque projet ; états portés par les changements, les captures et les rejeux.

create table if not exists source_state (
  project_id int not null references project (id),
  state text not null,
  algorithm text not null check (algorithm in ('sha1', 'sha256')),
  prefix text not null default '',
  files jsonb not null,
  untracked jsonb not null default '[]',
  repository_commit text,
  first_seen_at timestamptz not null default now(),
  primary key (project_id, state)
);
comment on table source_state is 'État des sources d''un projet : empreinte de l''arbre Git de ses fichiers sources, commités ou non.';
comment on column source_state.prefix is 'Chemin du dossier du projet dans son dépôt Git ; vide à la racine ou sans dépôt.';
comment on column source_state.files is 'Fichiers de l''état : chemin dans le dépôt, mode Git, empreinte Git du contenu, empreinte de la version gardée par le banc.';
comment on column source_state.untracked is 'Fichiers sources que Git ne suit pas ou ignore : aucun commit ne livre cet état.';
comment on column source_state.repository_commit is 'Commit qui garde l''état dans le dépôt du projet, sous refs/ctb/states/<projet> ; nul sans dépôt.';

alter table code_change add column if not exists from_state text;
alter table code_change add column if not exists to_state text;
alter table code_change add column if not exists operation jsonb;
comment on column code_change.from_state is 'État des sources du projet avant le changement.';
comment on column code_change.to_state is 'État des sources du projet après le changement.';
comment on column code_change.operation is 'Opération de gestion de versions reconnue : changement de branche, retour à un commit ; nulle pour une écriture de code.';

alter table capture add column if not exists state text;
comment on column capture.state is 'État des sources du projet à l''ouverture de la capture ; une référence porte l''état de sa capture.';
alter table run add column if not exists state text;
comment on column run.state is 'État des sources du projet au départ du rejeu.';

create index if not exists code_change_states on code_change (project_id, to_state);
create index if not exists run_state on run (project_id, state);
create index if not exists capture_state on capture (project_id, state);

grant select on source_state to bench_reader;
