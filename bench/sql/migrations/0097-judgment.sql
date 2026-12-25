-- Jugements sur le produit observé : ce qu'un relecteur constate en regardant un écran, au regard d'un critère qualitatif
-- que le projet déclare (contrat, criteria). Même mécanisme que les retours sur le banc (table feedback) : une ligne par
-- jugement, son histoire dans loop_event ('judgment', 'judgment-follow-up').

create table if not exists judgment (
  id serial primary key,
  at timestamptz not null default now(),
  project_id int not null references project (id),
  unit_id int references product_unit (id) on delete set null,
  criterion text not null check (criterion ~ '^[a-z0-9][a-z0-9-]*$'),
  verdict text not null check (verdict in ('défaut', 'insuffisant', 'satisfaisant')),
  severity text check (severity in ('bloquant', 'majeur', 'mineur')),
  priority int check (priority between 1 and 4),
  observation text not null check (btrim(observation) <> ''),
  evidence text,
  measure text,
  owner_words text,
  author text not null check (btrim(author) <> ''),
  role text not null check (role in ('critique', 'relecteur', 'propriétaire')),
  journey_id int references journey (id) on delete set null,
  run_id int references run (id) on delete set null,
  step int check (step > 0),
  zone jsonb,
  status text check (status in ('ouvert', 'correction lancée', 'corrigé', 'revérifié', 'non retenu')),
  fix text,
  fixed_by text,
  measured_by text check (measured_by ~ '^(point|règle|affichage|parcours):\S+$'),
  rechecks_id int references judgment (id) on delete cascade,
  mission_id int references mission (id),
  -- Un jugement favorable et une revérification n'attendent pas de suite ; tout autre jugement en attend une.
  constraint judgment_status_expected check ((status is null) = (verdict = 'satisfaisant' or rechecks_id is not null)),
  constraint judgment_defect_ranked check (verdict = 'satisfaisant' or (severity is not null and priority is not null)),
  constraint judgment_fix_told check (status is distinct from 'corrigé' or (fix is not null and fixed_by is not null))
);

-- Image jugée, copiée dans le jugement : elle reste quand le banc remplace les écrans du rejeu.
create table if not exists judgment_image (
  judgment_id int primary key references judgment (id) on delete cascade,
  mime text not null check (mime in ('image/jpeg', 'image/png')),
  content bytea not null,
  width int not null,
  height int not null
);

create index if not exists judgment_project_status on judgment (project_id, status);
create index if not exists judgment_rechecks on judgment (rechecks_id) where rechecks_id is not null;
create index if not exists judgment_run on judgment (run_id) where run_id is not null;
create index if not exists loop_event_judgment on loop_event ((detail->>'judgment')) where kind in ('judgment', 'judgment-follow-up');

comment on table judgment is 'Jugement qualitatif sur le produit observé, au regard d''un critère déclaré par son projet.';
comment on column judgment.priority is 'Rang de traitement : 1 d''abord, 4 en dernier.';
comment on column judgment.owner_words is 'Mots du propriétaire, tels quels.';
comment on column judgment.zone is 'Zone de l''image jugée, en pixels de cette image : { x, y, width, height }.';
comment on column judgment.measured_by is 'Ce qui mesure désormais le constat : point:<jeu>/<point>, règle:<id>, affichage:<règle>, parcours:<nom>.';
comment on column judgment.rechecks_id is 'Jugement que celui-ci revérifie ; son auteur est distinct de qui a corrigé.';

grant select on judgment, judgment_image to bench_reader;
