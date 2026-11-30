-- Baselines d'un produit : demande, issue, versions attestées et rejeux.

create table if not exists baseline (
  id serial primary key,
  product_id int not null references product(id),
  requested_by text,
  started_at timestamptz not null default now(),
  finished_at timestamptz,
  outcome text check (outcome in ('accepted', 'refused', 'error')),
  reason text,
  versions jsonb not null default '[]',
  check ((outcome is null) = (finished_at is null))
);
comment on table baseline is 'Baseline d''un produit ; outcome nul tant qu''elle tourne. versions : empreinte, pid et génération attestés par projet.';
comment on column baseline.requested_by is 'Demandeur de la baseline ; nul quand l''appelant ne le donne pas.';

create table if not exists baseline_run (
  baseline_id int not null references baseline(id),
  project text not null,
  journey text not null,
  run_id int not null references run(id),
  primary key (baseline_id, project, journey)
);
comment on table baseline_run is 'Rejeux d''une baseline, un par référence rejouée.';

grant select on baseline, baseline_run to bench_reader;
