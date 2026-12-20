-- Étend la liste des types d'opérations de workspace_tx_op (scope, move, mkdir, sync).

alter table workspace_tx_op drop constraint if exists workspace_tx_op_kind_check;
alter table workspace_tx_op add constraint workspace_tx_op_kind_check
  check (kind in ('open', 'scope', 'write', 'edit', 'delete', 'move', 'mkdir', 'exec', 'finish', 'review', 'commit', 'rollback', 'promote', 'sync', 'expire'));
