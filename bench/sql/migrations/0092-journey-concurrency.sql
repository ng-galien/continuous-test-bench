-- Concurrence d'un parcours : exclusif (seul dans son projet) ou groupe d'état nommé (pas de chevauchement entre ses parcours).

alter table journey add column if not exists exclusive boolean not null default false;
alter table journey add column if not exists state_group text;
alter table journey drop constraint if exists journey_concurrency_check;
alter table journey add constraint journey_concurrency_check check (
  (state_group is null or state_group ~ '^[a-z0-9][a-z0-9-]*$') and not (exclusive and state_group is not null)
);
comment on column journey.exclusive is 'Le parcours change un état global du serveur : aucun autre parcours du même projet ne tourne en même temps.';
comment on column journey.state_group is 'Groupe d''état nommé : les parcours d''un même groupe ne se chevauchent pas entre eux et tournent avec le reste.';
