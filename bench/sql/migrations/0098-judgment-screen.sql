-- Un défaut vu sur plusieurs écrans ou plusieurs parcours est un seul jugement : ses écrans de plus, chacun avec sa zone
-- et l'image jugée copiée. Le premier écran d'un jugement reste sur sa ligne (judgment, judgment_image).

create table if not exists judgment_screen (
  id serial primary key,
  judgment_id int not null references judgment (id) on delete cascade,
  at timestamptz not null default now(),
  added_by text not null check (btrim(added_by) <> ''),
  note text,
  journey_id int references journey (id) on delete set null,
  run_id int references run (id) on delete set null,
  step int check (step > 0),
  zone jsonb,
  mime text check (mime in ('image/jpeg', 'image/png')),
  content bytea,
  width int,
  height int,
  constraint judgment_screen_image check (num_nulls(mime, content, width, height) in (0, 4))
);

create index if not exists judgment_screen_judgment on judgment_screen (judgment_id);
create index if not exists judgment_screen_run on judgment_screen (run_id) where run_id is not null;

comment on table judgment_screen is 'Écran de plus d''un jugement : même défaut vu sur un autre écran, un autre parcours ou un autre rejeu.';
comment on column judgment_screen.note is 'Ce qui se voit sur cet écran, quand il le précise ; pour un jugement réuni à un autre, son constat.';
comment on column judgment_screen.zone is 'Zone de l''image, en pixels de cette image : { x, y, width, height }.';

grant select on judgment_screen to bench_reader;
