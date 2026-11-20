import { mask, type Measures, type Variables } from './compare.ts';
import { all, one } from './db.ts';
import { describeAction } from './browser.ts';
import { activeReference, ajv, BenchError, validateJourney, type JourneyDefinition } from './common.ts';
import type { Bench } from './engine.ts';

export async function proposeReference(b: Bench, sessionId: string, agent: string, reason: string) {
  const s = b.session(sessionId);
  if (!reason?.trim()) throw new BenchError('Une raison est obligatoire.');
  if (!s.steps.length) throw new BenchError('La session ne contient aucun pas réussi.');
  const definition: JourneyDefinition = { name: s.journey, title: s.title, variables: s.variables, actions: s.steps.map((st) => st.action) };
  if (!validateJourney(definition)) throw new BenchError(`Parcours invalide : ${ajv.errorsText(validateJourney.errors)}`);
  const proposal = await one<{ id: number }>(
    b.pool,
    `insert into proposal (journey_name, kind, capture_id, proposed_by, reason, definition) values ($1, 'reference', $2, $3, $4, $5) returning id`,
    [s.journey, s.captureId, agent || s.agent, reason, definition],
  );
  await b.event('proposal', { proposal: proposal!.id, journey: s.journey, actor: agent || s.agent, detail: { kind: 'reference', steps: s.steps.length } });
  await b.closeSession(sessionId, 'proposée');
  return {
    proposal: proposal!.id,
    status: 'pending',
    steps: definition.actions.map(describeAction),
    validation: `En attente de l'autorité : ctb validate ${proposal!.id} --by "<nom>" --reason "<raison>" (geste hors des outils des agents).`,
  };
}

export async function proposeReplacement(b: Bench, input: { run: number; agent: string; reason: string; explanations: { deviation?: number; deviations?: number[]; explanation: string }[] }) {
  if (!input.agent?.trim()) throw new BenchError('Le nom de l\'agent est obligatoire.');
  if (!input.reason?.trim()) throw new BenchError('Une raison est obligatoire.');
  const run = await one<{ id: number; journey_id: number; capture_id: number; outcome: string }>(b.pool, 'select * from run where id = $1', [input.run]);
  if (!run) throw new BenchError(`Exécution inconnue : ${input.run}.`);
  if (run.outcome === 'failed') throw new BenchError('Un pas de cette exécution n\'a pas pu être rejoué : réenregistrez le parcours en session.');
  if (run.outcome !== 'deviations') throw new BenchError('Cette exécution ne présente aucun écart : rien à remplacer.');
  const active = await activeReference(b.pool, run.journey_id);
  const ofRun = await all<{ id: number }>(b.pool, 'select id from deviation where run_id = $1 order by id', [run.id]);
  const explained = new Map<number, string>();
  for (const e of input.explanations || []) {
    if (!e.explanation?.trim()) continue;
    for (const id of [e.deviation, ...((e as any).deviations || [])].filter((x) => x !== undefined)) explained.set(Number(id), e.explanation);
  }
  const missing = ofRun.filter((d) => !explained.has(d.id)).map((d) => d.id);
  if (missing.length) throw new BenchError(`Écarts sans explication : ${missing.join(', ')}. Une référence ne change jamais sur un écart inexpliqué.`);
  const journey = await one<{ name: string; definition: JourneyDefinition }>(b.pool, 'select name, definition from journey where id = $1', [run.journey_id]);
  const proposal = await one<{ id: number }>(
    b.pool,
    `insert into proposal (journey_name, kind, capture_id, run_id, proposed_by, reason, explanations, definition)
     values ($1, 'replacement', $2, $3, $4, $5, $6, $7) returning id`,
    [journey!.name, run.capture_id, run.id, input.agent, input.reason, JSON.stringify([...explained].map(([deviation, explanation]) => ({ deviation, explanation }))), journey!.definition],
  );
  await b.event('proposal', { proposal: proposal!.id, run: run.id, journey: journey!.name, actor: input.agent, detail: { kind: 'replacement', replaces: active?.id } });
  return {
    proposal: proposal!.id,
    status: 'pending',
    validation: `En attente de l'autorité : ctb validate ${proposal!.id} --by "<nom>" --reason "<raison>" (geste hors des outils des agents).`,
  };
}

export async function decide(b: Bench, proposalId: number, decision: 'validated' | 'rejected', by: string, reason: string) {
  if (!by?.trim()) throw new BenchError('Le nom de celui qui valide est obligatoire (--by).');
  if (!reason?.trim()) throw new BenchError('Une raison est obligatoire (--reason).');
  const proposal = await one<any>(b.pool, 'select * from proposal where id = $1', [proposalId]);
  if (!proposal) throw new BenchError(`Proposition inconnue : ${proposalId}.`);
  if (proposal.status !== 'pending') throw new BenchError(`La proposition ${proposalId} est déjà ${proposal.status === 'validated' ? 'validée' : 'refusée'}.`);
  if (by.trim() === proposal.proposed_by.trim()) throw new BenchError('Aucun agent ne valide sa propre proposition : le nom de celui qui valide est celui du proposant.');
  const client = await b.pool.connect();
  try {
    await client.query('begin');
    const validation = (
      await client.query('insert into validation (proposal_id, decision, validated_by, reason) values ($1, $2, $3, $4) returning id', [proposalId, decision, by, reason])
    ).rows[0];
    await client.query('update proposal set status = $2 where id = $1', [proposalId, decision]);
    let referenceId: number | null = null;
    if (decision === 'validated' && proposal.kind === 'replacement') {
      const base = (
        await client.query(
          'select r.reference_id, (select id from reference a where a.journey_id = r.journey_id and a.replaced_at is null) as active from run r where r.id = $1',
          [proposal.run_id],
        )
      ).rows[0];
      if (base.reference_id !== base.active) {
        throw new BenchError(
          `L'exécution ${proposal.run_id} a été comparée à la référence ${base.reference_id}, qui n'est plus la référence active (${base.active}) : rejouez et proposez de nouveau.`,
        );
      }
    }
    if (decision === 'validated') {
      const def = proposal.definition as JourneyDefinition;
      const journey = (
        await client.query(
          `insert into journey (name, title, definition) values ($1, $2, $3)
           on conflict (name) do update set title = excluded.title, definition = excluded.definition returning id`,
          [def.name, def.title, def],
        )
      ).rows[0];
      await client.query('update capture set journey_id = $2 where id = $1', [proposal.capture_id, journey.id]);
      const previous = (await client.query('select id from reference where journey_id = $1 and replaced_at is null', [journey.id])).rows[0];
      if (previous) await client.query('update reference set replaced_at = now() where id = $1', [previous.id]);
      referenceId = (
        await client.query(
          `insert into reference (journey_id, capture_id, proposal_id, validation_id, selection_capture_id) values ($1, $2, $3, $4, $2) returning id`,
          [journey.id, proposal.capture_id, proposalId, validation.id],
        )
      ).rows[0].id;
      if (previous) await client.query('update reference set replaced_by = $2 where id = $1', [previous.id, referenceId]);
    }
    await client.query(
      'insert into loop_event (kind, proposal_id, run_id, journey_name, actor, detail) values ($1, $2, $3, $4, $5, $6)',
      [decision === 'validated' ? 'validation' : 'rejection', proposalId, proposal.run_id, proposal.journey_name, by, { reason, reference: referenceId }],
    );
    await client.query('commit');
    return { proposal: proposalId, decision, by, reason, reference: referenceId };
  } catch (error) {
    await client.query('rollback');
    throw error;
  } finally {
    client.release();
  }
}

export async function proposalDetail(b: Bench, id: number) {
  const proposal = await one<any>(b.pool, 'select * from proposal where id = $1', [id]);
  if (!proposal) throw new BenchError(`Proposition inconnue : ${id}.`);
  const capture = await one<{ variables: Variables }>(b.pool, 'select variables from capture where id = $1', [proposal.capture_id]);
  const variables = capture?.variables || {};
  const rows = await all<any>(
    b.pool,
    'select ordinal, action, measures, breaches, duration_ms, trace_id from capture_step where capture_id = $1 and ordinal > 0 order by ordinal',
    [proposal.capture_id],
  );
  const steps = rows.map((r) => {
    const m = r.measures as Measures;
    const ignored: { measure: string; value: string; asCompared: string; rules: string[] }[] = [];
    const note = (measure: string, value: string) => {
      const masked = mask(value, measure, b.rules, variables);
      const vars = Object.entries(variables).filter(([, v]) => v && value.includes(v)).map(([k]) => '${' + k + '}');
      if (masked.rules.length || vars.length) ignored.push({ measure, value, asCompared: masked.masked, rules: [...vars, ...masked.rules] });
    };
    note('url', m.url);
    m.aria.forEach((l) => note('aria', l));
    m.text.forEach((l) => note('text', l));
    m.network.forEach((n) => note('network', n.path));
    return {
      step: r.ordinal,
      action: describeAction(r.action),
      url: m.url,
      aria: m.aria,
      network: m.network.filter((n) => n.type !== 'stylesheet').map((n) => `${n.method} ${n.path} → ${n.failure || n.status} (${n.durationMs} ms)`),
      console: m.console,
      invariants: r.breaches.length ? r.breaches : 'respectés',
      pageHeight: m.pageHeight,
      durationMs: r.duration_ms,
      traceId: r.trace_id,
      ignoredAtReplay: ignored,
    };
  });
  const explanations = new Map((proposal.explanations || []).map((e: any) => [Number(e.deviation), e.explanation]));
  const deviations = proposal.run_id
    ? (
        await all<any>(b.pool, 'select id, ordinal as step, measure, class, kind, reference, observed, changed_functions from deviation where run_id = $1 order by id', [
          proposal.run_id,
        ])
      ).map((d) => ({ ...d, before: d.reference, after: d.observed, explanation: explanations.get(d.id) ?? null }))
    : [];
  const validation = await one(b.pool, 'select decision, validated_by, reason, at from validation where proposal_id = $1', [id]);
  return {
    proposal: {
      id: proposal.id,
      journey: proposal.journey_name,
      kind: proposal.kind,
      status: proposal.status,
      run: proposal.run_id,
      proposedBy: proposal.proposed_by,
      reason: proposal.reason,
      createdAt: proposal.created_at,
    },
    variables,
    deviations,
    steps,
    validation,
  };
}

export async function pendingProposals(b: Bench) {
  return all(b.pool, `select id, journey_name, kind, run_id, proposed_by, reason, created_at from proposal where status = 'pending' order by id`);
}

/** Attente maximale d'un outil qui attend un événement ; au-delà, l'appelant rappelle. */
export const maxWaitMs = 120000;
const pollMs = 250;

/** Attend, sans que l'appelant sonde, que `ready` rende une valeur ; rend undefined au délai. */
export async function waitFor<T>(ready: () => Promise<T | undefined>, waitMs: number, interval = pollMs): Promise<T | undefined> {
  const deadline = Date.now() + Math.min(Math.max(waitMs || 0, 0), maxWaitMs);
  for (;;) {
    const value = await ready();
    if (value !== undefined) return value;
    const left = deadline - Date.now();
    if (left <= 0) return undefined;
    await new Promise((r) => setTimeout(r, Math.min(interval, left)));
  }
}

/** Première proposition en attente de numéro supérieur à `after`, attendue au plus `waitMs`. */
export async function awaitProposal(b: Bench, after: number | undefined, waitMs: number) {
  const t0 = Date.now();
  const found = await waitFor(
    () =>
      one<any>(
        b.pool,
        `select id, journey_name as journey, kind, run_id as run, proposed_by as "proposedBy", reason, created_at as "createdAt",
                (select count(*)::int from proposal q where q.status = 'pending') as "pendingNow"
           from proposal where status = 'pending' and id > $1 order by id limit 1`,
        [after ?? 0],
      ),
    waitMs,
  );
  if (found) {
    const { pendingNow, ...proposal } = found;
    return { proposal, pendingNow, waitedMs: Date.now() - t0, next: `proposal_wait {"after": ${proposal.id}} attend la suivante ; proposal_read {"proposal": ${proposal.id}} la montre.` };
  }
  return { proposal: null, waitedMs: Date.now() - t0, note: `Aucune proposition en attente de numéro supérieur à ${after ?? 0} pendant l'attente ; rappelez avec le même after.` };
}

/** Attend la décision sur une proposition, au plus `waitMs` ; rend l'état atteint et la durée d'attente. */
export async function awaitDecision(b: Bench, id: number, waitMs: number) {
  const t0 = Date.now();
  if (!(await one(b.pool, 'select 1 from proposal where id = $1', [id]))) throw new BenchError(`Proposition inconnue : ${id}.`);
  const status = await waitFor(async () => {
    const row = await one<{ status: string }>(b.pool, 'select status from proposal where id = $1', [id]);
    return row && row.status !== 'pending' ? row.status : undefined;
  }, waitMs);
  return { status: status ?? 'pending', waitedMs: Date.now() - t0 };
}
