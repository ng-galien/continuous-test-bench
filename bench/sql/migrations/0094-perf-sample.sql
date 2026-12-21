-- Relevés de performance enregistrés par le banc à intervalle fixe, gardés 30 jours.
create table perf_sample (
  at timestamptz primary key default now(),
  sample jsonb not null
);

comment on table perf_sample is 'Relevé compact de la base et du banc, une ligne par intervalle (perf.sampleMs) ; lu par ctb perf history.';
