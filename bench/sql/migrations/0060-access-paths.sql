-- Index des chemins d'accès du banc : clés de jointure, dernières lignes d'un parcours ou d'une référence, lignes ouvertes.

create index if not exists deviation_run on deviation (run_id, ordinal);

create index if not exists run_capture on run (capture_id);
create index if not exists run_journey on run (journey_id, id);
create index if not exists run_reference on run (reference_id, id);
create index if not exists run_change on run (change_id) where change_id is not null;
create index if not exists run_open on run (id) where finished_at is null;
create index if not exists run_mission on run (mission_id) where mission_id is not null;

create index if not exists capture_open on capture (id) where finished_at is null;
create index if not exists capture_session on capture (id) where origin = 'session';
create index if not exists capture_mission on capture (mission_id) where mission_id is not null;

create index if not exists proposal_capture on proposal (capture_id);
create index if not exists proposal_run on proposal (run_id) where run_id is not null;
create index if not exists proposal_pending on proposal (project_id, id) where status = 'pending';
create index if not exists proposal_mission on proposal (mission_id) where mission_id is not null;
create index if not exists validation_proposal on validation (proposal_id);
create index if not exists reference_journey on reference (journey_id, id);
create index if not exists reference_proposal on reference (proposal_id);

create index if not exists code_change_detected on code_change (project_id, detected_at);
create index if not exists code_change_from_state on code_change (project_id, from_state);

create index if not exists loop_event_project_kind on loop_event (project_id, kind, id);
create index if not exists loop_event_feedback on loop_event ((detail->>'feedback')) where kind in ('feedback', 'feedback-follow-up');

create index if not exists feedback_mission on feedback (mission_id) where mission_id is not null;
create index if not exists loop_event_agent on loop_event (at)
  where actor is not null and kind in ('session-opened', 'proposal', 'proposal-withdrawn', 'validation', 'rejection', 'feedback', 'replay-started');
