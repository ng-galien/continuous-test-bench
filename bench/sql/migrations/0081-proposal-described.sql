-- Une proposition de référence porte une description seulement quand son proposant l'a déclarée.

alter table proposal add column if not exists described boolean not null default false;
update proposal set described = true
 where kind = 'reference' and not described
   and (nature = 'nominal' or intent is not null or exists (select 1 from jsonb_array_elements(step_labels) l where l <> 'null'::jsonb));
comment on column proposal.described is 'Vrai quand le proposant a déclaré la description (nature, intent ou libellés) : la validation l''applique au parcours. Faux : la description courante du parcours reste à la validation.';
