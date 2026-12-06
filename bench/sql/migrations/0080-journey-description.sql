-- Description d'un parcours : nature (nominal ou autre), action de l'utilisateur en une phrase, libellé de chaque pas.
-- Écran de chaque pas des rejeux propres des parcours nominaux de navigateur. Portée journeys:write.

alter table journey add column if not exists nature text not null default 'other';
alter table journey add column if not exists intent text;
alter table journey add column if not exists step_labels jsonb not null default '[]';
alter table journey drop constraint if exists journey_nature_check;
alter table journey add constraint journey_nature_check check (
  nature in ('nominal', 'other') and jsonb_typeof(step_labels) = 'array'
  and (nature = 'other' or (intent is not null and btrim(intent) <> ''))
);
comment on column journey.nature is 'nominal : parcours qui documente comment l''utilisateur accomplit une action du produit ; other : variante, cas limite, non-régression.';
comment on column journey.intent is 'Action de l''utilisateur en une phrase (« Pour …, l''utilisateur … ») ; obligatoire pour un parcours nominal.';
comment on column journey.step_labels is 'Libellé lisible de chaque pas, dans l''ordre des pas (null : sans libellé) ; complet pour un parcours nominal.';

alter table proposal add column if not exists nature text not null default 'other';
alter table proposal add column if not exists intent text;
alter table proposal add column if not exists step_labels jsonb not null default '[]';
alter table proposal drop constraint if exists proposal_nature_check;
alter table proposal add constraint proposal_nature_check check (nature in ('nominal', 'other') and jsonb_typeof(step_labels) = 'array');
comment on column proposal.nature is 'Nature déclarée par le proposant d''une référence ; appliquée au parcours à la validation. Sans effet pour un remplacement.';

create table if not exists step_screen (
  capture_id int not null references capture (id) on delete cascade,
  ordinal int not null,
  jpeg bytea not null,
  width int not null,
  height int not null,
  created_at timestamptz not null default now(),
  primary key (capture_id, ordinal)
);
comment on table step_screen is 'Copie de la fenêtre après chaque pas du dernier rejeu propre d''un parcours nominal de navigateur.';

grant select on step_screen to bench_reader;

alter table api_token drop constraint if exists api_token_scopes_check;
alter table api_token add constraint api_token_scopes_check
  check (cardinality(scopes) > 0 and scopes <@ array['bench:read', 'events:read', 'jobs:run', 'missions:manage', 'sources:read', 'journeys:write']::text[]);
comment on column api_token.scopes is 'Portées accordées : bench:read (ressources), events:read (événements), jobs:run (déclenchement de rejeux et de baselines), missions:manage (missions d''agents), sources:read (lecture des sources et diffs), journeys:write (description des parcours).';
