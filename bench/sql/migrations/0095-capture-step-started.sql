-- Durées du banc sur une fenêtre récente (ctb perf : écart entre deux pas, attente de stabilisation) : lecture des pas par
-- leur début, sans parcourir toute la table.
create index if not exists capture_step_started on capture_step (started_at);
