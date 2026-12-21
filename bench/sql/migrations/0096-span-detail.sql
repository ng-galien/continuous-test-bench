-- Trace complète d'un span reçu : événements (exceptions comprises), liens vers d'autres traces, message de statut et
-- attributs de ressource. Les traces visées par les liens sont recopiées en tableau indexé : un traitement asynchrone
-- lié à la trace d'un pas se retrouve par cette trace.

alter table span add column if not exists status_message text;
alter table span add column if not exists events jsonb not null default '[]';
alter table span add column if not exists links jsonb not null default '[]';
alter table span add column if not exists resource jsonb not null default '{}';
alter table span add column if not exists link_trace_ids text[] not null default '{}';

comment on column span.events is 'Événements du span, dans l''ordre reçu : [{ name, timeNs, attributes }] ; une exception porte exception.type, exception.message, exception.stacktrace.';
comment on column span.links is 'Liens du span vers d''autres spans : [{ traceId, spanId, attributes }].';
comment on column span.status_message is 'Message du statut OTLP, présent surtout sur un statut en erreur.';
comment on column span.resource is 'Attributs de ressource du service émetteur (service.name, service.version, hôte…).';
comment on column span.link_trace_ids is 'Traces visées par les liens du span, recopiées de links pour la recherche par trace.';

create index if not exists span_link_trace_ids on span using gin (link_trace_ids);
