-- Jetons d'accès de l'API d'intégration : empreinte du secret, portées, révocation.

create table if not exists api_token (
  id serial primary key,
  label text not null check (length(trim(label)) > 0),
  token_hash text not null unique,
  scopes text[] not null check (cardinality(scopes) > 0 and scopes <@ array['bench:read', 'events:read']::text[]),
  created_at timestamptz not null default now(),
  revoked_at timestamptz
);
comment on table api_token is 'Jeton de l''API : seule l''empreinte SHA-256 du secret est gardée ; révoqué quand revoked_at est renseigné.';
comment on column api_token.scopes is 'Portées accordées : bench:read (ressources), events:read (événements).';

grant select on api_token to bench_reader;
