-- Une proposition en attente dont la description recopie celle de son parcours n'a rien déclaré : sa validation laisse
-- la description courante du parcours.

update proposal p set described = false
  from journey j
 where j.name = p.journey_name and j.project_id = p.project_id
   and p.kind = 'reference' and p.status = 'pending' and p.described
   and p.nature = j.nature and p.intent is not distinct from j.intent and p.step_labels = j.step_labels;
