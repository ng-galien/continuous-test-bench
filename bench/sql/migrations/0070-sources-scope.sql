-- Portée sources:read sur les jetons de l'API d'intégration (fournisseur de sources en lecture seule).

alter table api_token drop constraint if exists api_token_scopes_check;
alter table api_token add constraint api_token_scopes_check
  check (cardinality(scopes) > 0 and scopes <@ array['bench:read', 'events:read', 'jobs:run', 'missions:manage', 'sources:read']::text[]);
comment on column api_token.scopes is 'Portées accordées : bench:read (ressources), events:read (événements), jobs:run (déclenchement de rejeux et de baselines), missions:manage (missions d''agents), sources:read (lecture des sources et diffs).';
