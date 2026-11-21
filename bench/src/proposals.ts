import { diffArrays } from 'diff';
import { bodyEntries, compareStep, deviationKey, mask, type Measures, type Variables } from './compare.ts';
import type { Rules } from './config.ts';
import { zoneGroups } from './response.ts';
import { all, one } from './db.ts';
import { describeAction } from './driver.ts';
import type { HttpAction } from './http.ts';
import { activeReference, ajv, BenchError, validateJourney, type JourneyDefinition, capturedNames } from './common.ts';
import type { Bench } from './engine.ts';
import { urlToSource } from './sources.ts';
import { recordingVersions } from './sessions.ts';

/** Propositions en attente sur un parcours, pour prévenir un second proposant. */
export async function pendingOn(b: Bench, journey: string, except?: number) {
  return all<{ proposal: number; kind: string; run: number | null; proposedBy: string; createdAt: Date }>(
    b.pool,
    `select id as proposal, kind, run_id as run, proposed_by as "proposedBy", created_at as "createdAt" from proposal
      where journey_name = $1 and status = 'pending' and id <> $2 order by id`,
    [journey, except ?? 0],
  );
}

const pendingWarning = (journey: string, others: { proposal: number; proposedBy: string; run: number | null }[]) =>
  others.length
    ? {
        alreadyPending: others,
        warning: `Une proposition est déjà en attente sur ${journey} : ${others.map((o) => `${o.proposal} par ${o.proposedBy}${o.run ? ` (exécution ${o.run})` : ''}`).join(', ')}. Si elle porte les mêmes écarts, la vôtre est un doublon : la première validée rend l'autre comparée à une référence remplacée.`,
      }
    : {};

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
  const versions = await recordingVersions(b.pool, s.captureId);
  await b.closeSession(sessionId, 'proposée');
  return {
    proposal: proposal!.id,
    status: 'pending',
    ...(versions.mixed ? { codeVersions: versions.groups, warning: versions.note } : {}),
    ...pendingWarning(s.journey, await pendingOn(b, s.journey, proposal!.id)),
    steps: definition.actions.map(describeAction),
    validation: `En attente de l'autorité : ctb validate ${proposal!.id} --by "<nom>" --reason "<raison>" (geste hors des outils des agents).`,
  };
}

/** Un chemin d'agent désigne un fichier : préfixe depuis la racine, ou à partir d'un dossier. */
export const matchesPath = (file: string, p: string) => file.startsWith(p) || file.includes('/' + p.replace(/^\/+/, ''));

/**
 * Origine de chaque écart d'une exécution : fichiers désignés (fonctions modifiées exécutées) et, pour une requête,
 * le fichier servi à son adresse ; avec les changements qui ont touché ces fichiers depuis la version vue par la référence.
 */
export async function originsOf(b: Bench, runId: number) {
  const rows = await all<{ id: number; measure: string; reference: unknown; observed: unknown; changed_functions: any[] }>(
    b.pool,
    'select id, measure, reference, observed, changed_functions from deviation where run_id = $1 order by id',
    [runId],
  );
  const window = await one<{ since: Date | null; until: Date }>(
    b.pool,
    `select greatest(c.finished_at, (select max(k.finished_at) from run p join capture k on k.id = p.capture_id
                                     where p.reference_id = r.reference_id and p.outcome = 'clean' and p.started_at < r.started_at)) as since,
            r.started_at as until
       from run r join reference f on f.id = r.reference_id join capture c on c.id = f.capture_id where r.id = $1`,
    [runId],
  );
  const origins = new Map<number, string[]>();
  for (const d of rows) {
    const files = new Set<string>((d.changed_functions || []).map((f: any) => f.file));
    if (d.measure === 'network') {
      for (const v of [d.observed, d.reference]) {
        const path = typeof v === 'string' ? v.split(' ')[1] : undefined;
        const source = path?.startsWith('/') ? urlToSource(b.contract, new URL(path, b.contract.baseUrl).href) : undefined;
        if (source) files.add(source.path);
      }
    }
    origins.set(d.id, [...files]);
  }
  const allFiles = [...new Set([...origins.values()].flat())];
  const changes = new Map<string, number[]>();
  for (const file of allFiles) {
    const ids = await all<{ id: number }>(
      b.pool,
      `select id from code_change where files @> jsonb_build_array(jsonb_build_object('path', $1::text))
          and ($2::timestamptz is null or detected_at > $2) and ($3::timestamptz is null or detected_at <= $3) order by id`,
      [file, window?.since ?? null, window?.until ?? null],
    );
    changes.set(file, ids.map((r) => r.id));
  }
  const byOrigin: { files: string[]; changes: number[]; deviations: number[] }[] = [];
  for (const [id, files] of origins) {
    const key = files.join(' ');
    let g = byOrigin.find((x) => x.files.join(' ') === key);
    if (!g) byOrigin.push((g = { files, changes: [...new Set(files.flatMap((f) => changes.get(f) ?? []))].sort((a, b) => a - b), deviations: [] }));
    g.deviations.push(id);
  }
  return { origins, changes, byOrigin };
}

const originText = (files: string[], changes: Map<string, number[]>) =>
  files.length ? files.map((f) => `${f}${changes.get(f)?.length ? ` (changement ${changes.get(f)!.join(', ')})` : ''}`).join(', ') : 'origine non désignée';

/**
 * Explication de chaque écart : par son numéro, ou par les fichiers de ses origines. Un écart dont une origine n'est
 * couverte par aucune explication de fichier n'est pas expliqué : il est rendu dans partial, avec ses autres origines.
 */
export function assignExplanations(
  origins: Map<number, string[]>,
  explanations: { deviation?: number; deviations?: number[]; file?: string; explanation: string }[],
) {
  const explained = new Map<number, { explanation: string; foreign?: true; origin?: string[] }>();
  const partial = new Map<number, { file: string; otherOrigins: string[] }>();
  const byFile = explanations.filter((e) => e.file?.trim() && e.explanation?.trim());
  for (const e of explanations) {
    if (!e.explanation?.trim()) continue;
    for (const id of [e.deviation, ...(e.deviations || [])].filter((x) => x !== undefined)) explained.set(Number(id), { explanation: e.explanation });
  }
  for (const [id, files] of origins) {
    if (explained.has(id)) continue;
    const hits = byFile.filter((e) => files.some((f) => matchesPath(f, e.file!)));
    if (!hits.length) continue;
    const otherOrigins = files.filter((f) => !hits.some((e) => matchesPath(f, e.file!)));
    if (otherOrigins.length) partial.set(id, { file: [...new Set(hits.map((e) => e.file!))].join(', '), otherOrigins });
    else explained.set(id, { explanation: [...new Set(hits.map((e) => e.explanation))].join(' ; ') });
  }
  return { explained, partial };
}

export async function proposeReplacement(
  b: Bench,
  input: { run: number; agent: string; reason: string; files?: string[]; explanations: { deviation?: number; deviations?: number[]; file?: string; explanation: string }[] },
) {
  if (!input.agent?.trim()) throw new BenchError('Le nom de l\'agent est obligatoire.');
  if (!input.reason?.trim()) throw new BenchError('Une raison est obligatoire.');
  const run = await one<{ id: number; journey_id: number; capture_id: number; outcome: string }>(b.pool, 'select * from run where id = $1', [input.run]);
  if (!run) throw new BenchError(`Exécution inconnue : ${input.run}.`);
  if (run.outcome === 'failed') throw new BenchError('Un pas de cette exécution n\'a pas pu être rejoué : réenregistrez le parcours en session.');
  if (run.outcome !== 'deviations') throw new BenchError('Cette exécution ne présente aucun écart : rien à remplacer.');
  const active = await activeReference(b.pool, run.journey_id);
  const runRef = await one<{ reference_id: number }>(b.pool, 'select reference_id from run where id = $1', [run.id]);
  if (active && runRef && runRef.reference_id !== active.id) {
    const by = await one<{ proposal_id: number }>(b.pool, 'select proposal_id from reference where id = $1', [active.id]);
    throw new BenchError(
      `L'exécution ${run.id} a été comparée à la référence ${runRef.reference_id}, remplacée depuis par la référence ${active.id} (proposition ${by?.proposal_id}) : rejouez le parcours ; s'il reste un écart, proposez sur la nouvelle exécution.`,
    );
  }
  const { origins, changes, byOrigin } = await originsOf(b, run.id);
  const own = (input.files ?? []).map((p) => p.trim()).filter(Boolean);
  const { explained, partial } = assignExplanations(origins, input.explanations || []);
  const foreign: number[] = [];
  if (own.length) {
    for (const [id, files] of origins) {
      if (explained.has(id) || partial.has(id) || !files.length || files.some((f) => own.some((p) => matchesPath(f, p)))) continue;
      explained.set(id, { explanation: `Hors des fichiers du proposant : écart venant de ${originText(files, changes)}.`, foreign: true, origin: files });
      foreign.push(id);
    }
  }
  const missing = [...origins.keys()].filter((id) => !explained.has(id));
  if (missing.length) {
    const parts = byOrigin
      .map((g) => ({ ...g, deviations: g.deviations.filter((id) => missing.includes(id)) }))
      .filter((g) => g.deviations.length)
      .map((g) => `${g.deviations.join(', ')} (${originText(g.files, changes)})`);
    const partly = missing.filter((id) => partial.has(id));
    const partText = partly.length
      ? ` Expliqués par un fichier, avec une autre origine sans explication : ${partly.map((id) => `${id} (fichier expliqué ${partial.get(id)!.file} ; autres origines ${partial.get(id)!.otherOrigins.join(', ')})`).join(' ; ')}.`
      : '';
    throw new BenchError(
      `Écarts sans explication : ${parts.join(' ; ')}.${partText} Une référence ne change jamais sur un écart inexpliqué. ` +
        'Une explication peut couvrir tous les écarts venant d\'un fichier ({"file": "…", "explanation": "…"}) ; avec files (vos fichiers), les écarts venant seulement des fichiers des autres sont montrés comme tels sans votre explication.',
    );
  }
  const journey = await one<{ name: string; definition: JourneyDefinition }>(b.pool, 'select name, definition from journey where id = $1', [run.journey_id]);
  const proposal = await one<{ id: number }>(
    b.pool,
    `insert into proposal (journey_name, kind, capture_id, run_id, proposed_by, reason, explanations, definition)
     values ($1, 'replacement', $2, $3, $4, $5, $6, $7) returning id`,
    [journey!.name, run.capture_id, run.id, input.agent, input.reason, JSON.stringify([...explained].map(([deviation, e]) => ({ deviation, ...e }))), journey!.definition],
  );
  await b.event('proposal', { proposal: proposal!.id, run: run.id, journey: journey!.name, actor: input.agent, detail: { kind: 'replacement', replaces: active?.id } });
  return {
    proposal: proposal!.id,
    status: 'pending',
    comparedTo: active?.id ?? null,
    ...(foreign.length ? { foreign: { deviations: foreign, note: 'Écarts venant seulement des fichiers d\'autres changements, montrés comme tels au validateur.' } } : {}),
    byOrigin: byOrigin.map((g) => ({ origin: originText(g.files, changes), deviations: g.deviations })),
    ...pendingWarning(journey!.name, await pendingOn(b, journey!.name, proposal!.id)),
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

/** Retrait d'une proposition en attente par son proposant : aucune référence ne change. */
export async function withdraw(b: Bench, proposalId: number, by: string) {
  if (!by?.trim()) throw new BenchError('Le nom de qui retire la proposition est obligatoire.');
  const proposal = await one<{ id: number; status: string; proposed_by: string; journey_name: string; run_id: number | null }>(b.pool, 'select * from proposal where id = $1', [proposalId]);
  if (!proposal) throw new BenchError(`Proposition inconnue : ${proposalId}.`);
  if (proposal.status !== 'pending') throw new BenchError(`La proposition ${proposalId} n'est plus en attente (${proposal.status}).`);
  if (by.trim() !== proposal.proposed_by.trim()) throw new BenchError(`Seul son proposant, ${proposal.proposed_by}, retire la proposition ${proposalId}.`);
  const row = await one<{ withdrawn_at: Date }>(
    b.pool,
    `update proposal set status = 'withdrawn', withdrawn_by = $2, withdrawn_at = now() where id = $1 and status = 'pending' returning withdrawn_at`,
    [proposalId, by.trim()],
  );
  if (!row) throw new BenchError(`La proposition ${proposalId} n'est plus en attente.`);
  await b.event('proposal-withdrawn', { proposal: proposalId, run: proposal.run_id ?? undefined, journey: proposal.journey_name, actor: by.trim() });
  return { proposal: proposalId, status: 'withdrawn', by: by.trim(), at: row.withdrawn_at };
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
      const masked = mask(value, measure, writtenIn(value, r.action, variables) ? noRules : b.rules, variables);
      const vars = Object.entries(variables).filter(([, v]) => v && value.includes(v)).map(([k]) => '${' + k + '}');
      if (masked.rules.length || vars.length) ignored.push({ measure, value, asCompared: masked.masked, rules: [...vars, ...masked.rules] });
    };
    note('url', m.url);
    m.aria.forEach((l) => note('aria', l));
    m.text.forEach((l) => note('text', l));
    m.network.forEach((n) => note('network', n.path));
    bodyEntries(m.http?.body).forEach((e) => note('body', `${e.path}: ${e.value}`));
    if (m.http) return { step: r.ordinal, action: describeAction(r.action), ...httpOfStep(m, r.action), invariants: r.breaches.length ? r.breaches : 'respectés', durationMs: r.duration_ms, traceId: r.trace_id, ignoredAtReplay: ignored };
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
  return all(
    b.pool,
    `select p.id, p.journey_name, p.kind, p.run_id, p.proposed_by, p.reason, p.created_at,
            (select f.id from run r join reference f on f.id = r.reference_id where r.id = p.run_id and f.replaced_at is not null) as compared_reference_replaced
       from proposal p where p.status = 'pending' order by p.id`,
  );
}

/** Attente maximale d'un outil qui attend un événement ; au-delà, l'appelant rappelle. */
export const maxWaitMs = 120000;
const pollMs = 250;

/** Attend, sans que l'appelant sonde, que `ready` rende une valeur ; rend undefined au délai. */
export async function waitFor<T>(ready: () => Promise<T | undefined>, waitMs: number, interval = pollMs, max = maxWaitMs): Promise<T | undefined> {
  const deadline = Date.now() + Math.min(Math.max(waitMs || 0, 0), max);
  for (;;) {
    const value = await ready();
    if (value !== undefined) return value;
    const left = deadline - Date.now();
    if (left <= 0) return undefined;
    await new Promise((r) => setTimeout(r, Math.min(interval, left)));
  }
}

/** Première proposition en attente de numéro supérieur à `after`, attendue au plus `waitMs`. */
/** Attente plafonnée : dite dans la réponse quand la durée demandée dépasse le plafond. */
export const capNote = (waitMs: number, max: number) =>
  waitMs > max ? { waitCappedMs: max, waitNote: `Attente demandée ${waitMs} ms, plafonnée à ${max} ms : rappelez pour attendre davantage.` } : {};

export async function awaitProposal(b: Bench, after: number | undefined, waitMs: number, max = maxWaitMs) {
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
    pollMs,
    max,
  );
  if (found) {
    const { pendingNow, ...proposal } = found;
    return { proposal, pendingNow, waitedMs: Date.now() - t0, ...capNote(waitMs, max), next: `proposal_wait {"after": ${proposal.id}} attend la suivante ; proposal_read {"proposal": ${proposal.id}} la montre.` };
  }
  return { proposal: null, waitedMs: Date.now() - t0, ...capNote(waitMs, max), note: `Aucune proposition en attente de numéro supérieur à ${after ?? 0} pendant l'attente ; rappelez avec le même after.` };
}

/** Attend la décision sur une proposition, au plus `waitMs` ; rend l'état atteint et la durée d'attente. */
export async function awaitDecision(b: Bench, id: number, waitMs: number, max = maxWaitMs) {
  const t0 = Date.now();
  if (!(await one(b.pool, 'select 1 from proposal where id = $1', [id]))) throw new BenchError(`Proposition inconnue : ${id}.`);
  const status = await waitFor(async () => {
    const row = await one<{ status: string; replaced: boolean }>(
      b.pool,
      `select p.status, exists (select 1 from run r join reference f on f.id = r.reference_id where r.id = p.run_id and f.replaced_at is not null) as replaced
         from proposal p where p.id = $1`,
      [id],
    );
    return row && row.status !== 'pending' ? row.status : row?.replaced ? 'pending, référence comparée remplacée' : undefined;
  }, waitMs, pollMs, max);
  return { status: status ?? 'pending', waitedMs: Date.now() - t0, ...capNote(waitMs, max) };
}

/** Décision d'une proposition, attendue au plus `waitMs` : statut, validateur, raison, référence née de la validation. */
export async function decisionOf(b: Bench, id: number, waitMs: number, max = maxWaitMs) {
  const wait = await awaitDecision(b, id, waitMs, max);
  const row = await one<any>(
    b.pool,
    `select p.journey_name as journey, v.validated_by as by, v.reason, v.at, (select r.id from reference r where r.proposal_id = p.id) as reference
       from proposal p left join validation v on v.proposal_id = p.id where p.id = $1`,
    [id],
  );
  return {
    proposal: id,
    journey: row.journey,
    status: wait.status,
    ...(row.by ? { by: row.by, reason: row.reason, at: row.at } : {}),
    ...(row.reference ? { reference: row.reference } : {}),
    waitedMs: wait.waitedMs,
    ...(wait.waitCappedMs ? { waitCappedMs: wait.waitCappedMs } : {}),
    view: `proposal_read {"proposal": ${id}} rend la vue complète.`,
  };
}

/** Référence contre laquelle une proposition compare, référence active du parcours et, si elles diffèrent, le remplacement survenu depuis. */
export async function comparedTo(b: Bench, proposal: { id: number; kind: string; status: string; journey_name: string; run_id: number | null; created_at: Date }) {
  const base = proposal.run_id
    ? await one<{ id: number }>(b.pool, 'select reference_id as id from run where id = $1', [proposal.run_id])
    : await one<{ id: number }>(
        b.pool,
        `select r.id from reference r join journey j on j.id = r.journey_id
          where j.name = $1 and r.created_at <= $2 and (r.replaced_at is null or r.replaced_at > $2) order by r.id desc limit 1`,
        [proposal.journey_name, proposal.created_at],
      );
  const active = await one<{ id: number; proposal_id: number; created_at: Date }>(
    b.pool,
    'select r.id, r.proposal_id, r.created_at from reference r join journey j on j.id = r.journey_id where j.name = $1 and r.replaced_at is null',
    [proposal.journey_name],
  );
  if (!base && active?.proposal_id === proposal.id) return { reference: null, active: active.id, becameReference: active.id, note: `Première référence du parcours : devenue la référence ${active.id}.` };
  if (!base) return { reference: null, active: active?.id ?? null, note: active ? `Parcours référencé depuis la proposition : référence active ${active.id}.` : 'Parcours sans référence : proposition d\'une première référence.' };
  if (base.id === active?.id) return { reference: base.id, active: active.id };
  const replaced = await one<{ replaced_at: Date; replaced_by: number; by_proposal: number }>(
    b.pool,
    'select r.replaced_at, r.replaced_by, n.proposal_id as by_proposal from reference r left join reference n on n.id = r.replaced_by where r.id = $1',
    [base.id],
  );
  if (replaced?.by_proposal === proposal.id) return { reference: base.id, active: active?.id ?? null, becameReference: replaced.replaced_by };
  return {
    reference: base.id,
    active: active?.id ?? null,
    replacedSince: replaced?.replaced_at ?? null,
    replacedBy: replaced?.replaced_by ? { reference: replaced.replaced_by, proposal: replaced.by_proposal } : null,
    note:
      `La référence ${base.id} comparée par cette proposition a été remplacée depuis par la référence ${replaced?.replaced_by} (proposition ${replaced?.by_proposal})${active && active.id !== replaced?.replaced_by ? ` ; référence active : ${active.id}` : ''}. ` +
      (proposal.status !== 'pending' ? '' : proposal.kind === 'replacement' ? 'Sa validation sera refusée : rejouez le parcours et proposez de nouveau si un écart demeure.' : 'Sa validation remplacerait la référence active sans comparaison avec elle.'),
  };
}

/** Versions des fichiers vues par une capture, par chemin, d'après sa couverture. */
async function sourcesSeen(b: Bench, captureId: number) {
  const rows = await all<{ path: string; hash: string }>(
    b.pool,
    `select distinct key as path, value->>'hash' as hash from capture_step s, jsonb_each(s.coverage) where s.capture_id = $1 and jsonb_typeof(s.coverage) = 'object'`,
    [captureId],
  );
  return new Map(rows.map((r) => [r.path, r.hash]));
}

async function currentSources(b: Bench) {
  return new Set((await all<{ path: string }>(b.pool, 'select path from source_head')).map((r) => r.path));
}

/** Un fichier vu par la référence et pas par la proposition n'est retiré que s'il n'existe plus ; sinon il est non vu par cette exécution. */
export function splitRemoved<S extends { removed: string[] }>(sources: S, existing: Set<string>): S & { notSeen?: string[] } {
  const notSeen = sources.removed.filter((p) => existing.has(p));
  return { ...sources, removed: sources.removed.filter((p) => !existing.has(p)), ...(notSeen.length ? { notSeen } : {}) };
}

/** Fichiers vus par la référence comparée et par la proposition : changés, ajoutés, retirés, et déplacés au contenu identique. */
export function compareSources(before: Map<string, string>, after: Map<string, string>) {
  const removed = [...before.keys()].filter((p) => !after.has(p));
  const added = [...after.keys()].filter((p) => !before.has(p));
  const moved: { from: string; to: string }[] = [];
  for (const to of added) {
    const from = removed.find((p) => before.get(p) === after.get(to) && !moved.some((m) => m.from === p));
    if (from) moved.push({ from, to });
  }
  return {
    unchanged: [...after.keys()].filter((p) => before.get(p) === after.get(p)).length,
    changed: [...after.keys()].filter((p) => before.has(p) && before.get(p) !== after.get(p)),
    movedIdenticalContent: moved,
    added: added.filter((p) => !moved.some((m) => m.to === p)),
    removed: removed.filter((p) => !moved.some((m) => m.from === p)),
  };
}

const networkLine = (n: { method: string; path: string; status: number; failure?: string; type?: string }) => `${n.method} ${n.path} → ${n.failure || n.status}${n.type === 'stylesheet' ? ' (feuille de style)' : ''}`;

const noRules: Rules = { version: 0, volatile: [], budgets: {} as Rules['budgets'] };

/** Valeur écrite telle quelle dans l'action du pas (le 0 de GET /api/books/0) : aucune règle volatile ne s'y applique. */
export function writtenIn(value: string, action: unknown, variables: Variables): boolean {
  let v = value.trim().replace(/^https?:\/\/[^/]+/, '');
  for (const [k, x] of Object.entries(variables)) if (x) v = v.split(x).join('${' + k + '}');
  return v.length > 1 && JSON.stringify(action).includes(JSON.stringify(v).slice(1, -1));
}

/** Échange d'un pas HTTP pour le validateur : requête envoyée (en-têtes, corps), statut, en-têtes retenus, corps, valeurs capturées. */
function httpOfStep(m: Measures, action: HttpAction) {
  const h = m.http!;
  const { headers, json, form } = action.request;
  return {
    request: `${h.method} ${h.path}`,
    ...(headers ? { requestHeaders: headers } : {}),
    ...(json !== undefined ? { requestBody: json } : form ? { requestBody: form } : {}),
    status: h.status,
    headers: h.headers,
    body: h.body,
    ...(Object.keys(h.captured).length ? { captured: h.captured } : {}),
  };
}

/** Ce qui change d'un pas au suivant : url, lignes de l'arbre ajoutées et retirées. */
export function stepChanges(previous: Measures | undefined, current: Measures) {
  if (!previous) return { url: current.url, aria: current.aria };
  const added: string[] = [];
  const removed: string[] = [];
  for (const part of diffArrays(previous.aria, current.aria)) {
    if (part.added) added.push(...part.value);
    else if (part.removed) removed.push(...part.value);
  }
  const newPage = previous.url !== current.url;
  return {
    ...(newPage ? { url: current.url } : {}),
    aria:
      added.length || removed.length
        ? { ...(added.length ? { added } : {}), ...(removed.length && !newPage ? { removed } : {}), ...(removed.length && newPage ? { removedFromPreviousPage: removed.length } : {}) }
        : 'inchangé',
  };
}

/** Vue courte d'une proposition pour le validateur ; `detail` rend la vue complète (proposalDetail). */
export async function proposalView(b: Bench, id: number) {
  const proposal = await one<any>(b.pool, 'select * from proposal where id = $1', [id]);
  if (!proposal) throw new BenchError(`Proposition inconnue : ${id}.`);
  const capture = await one<{ variables: Variables }>(b.pool, 'select variables from capture where id = $1', [proposal.capture_id]);
  const variables = capture?.variables || {};
  const rows = await all<any>(
    b.pool,
    'select ordinal, action, measures, breaches, duration_ms from capture_step where capture_id = $1 and ordinal > 0 order by ordinal',
    [proposal.capture_id],
  );
  const base = await comparedTo(b, proposal);
  const baseRef = base.reference ? await one<{ capture_id: number; selection_capture_id: number }>(b.pool, 'select capture_id, selection_capture_id from reference where id = $1', [base.reference]) : undefined;

  const ignored = new Map<string, { rule: string; count: number; steps: Set<number>; example: { measure: string; value: string; asCompared: string } }>();
  const steps = rows.map((r, i) => {
    const m = r.measures as Measures;
    const note = (measure: string, value: string) => {
      const masked = mask(value, measure, writtenIn(value, r.action, variables) ? noRules : b.rules, variables);
      const vars = Object.entries(variables).filter(([, v]) => v && value.includes(v)).map(([k]) => '${' + k + '}');
      for (const rule of [...vars, ...masked.rules]) {
        const e = ignored.get(rule) ?? { rule, count: 0, steps: new Set<number>(), example: { measure, value: value.trim(), asCompared: masked.masked.trim() } };
        e.count++;
        e.steps.add(r.ordinal);
        ignored.set(rule, e);
      }
    };
    note('url', m.url);
    m.aria.forEach((l) => note('aria', l));
    m.text.forEach((l) => note('text', l));
    m.network.forEach((n) => note('network', n.path));
    bodyEntries(m.http?.body).forEach((e) => note('body', `${e.path}: ${e.value}`));
    if (m.http) return { step: r.ordinal, action: describeAction(r.action), ...httpOfStep(m, r.action), ...(r.breaches.length ? { invariants: r.breaches } : {}), durationMs: r.duration_ms };
    return {
      step: r.ordinal,
      action: describeAction(r.action),
      ...stepChanges(i ? (rows[i - 1].measures as Measures) : undefined, m),
      network: m.network.map(networkLine),
      ...(m.console.length ? { console: m.console } : {}),
      ...(r.breaches.length ? { invariants: r.breaches } : {}),
      durationMs: r.duration_ms,
    };
  });

  let sources: (ReturnType<typeof compareSources> & { notSeen?: string[] }) | undefined;
  if (baseRef) sources = splitRemoved(compareSources(await sourcesSeen(b, baseRef.selection_capture_id), await sourcesSeen(b, proposal.capture_id)), await currentSources(b));
  const movedTo = new Map((sources?.movedIdenticalContent ?? []).map((m) => [m.to, m.from]));
  const markMoved = (fns: any[]) => fns.map((f) => (movedTo.has(f.file) ? { ...f, movedIdenticalContentFrom: movedTo.get(f.file) } : f));

  let deviations: any[] = [];
  let computedCount = 0;
  let origins: { origin: string; deviations: number[] }[] | undefined;
  let foreignIds = new Set<number>();
  if (proposal.run_id) {
    const explanations = new Map<number, string>((proposal.explanations || []).map((e: any) => [Number(e.deviation), e.explanation]));
    const { changes, byOrigin } = await originsOf(b, proposal.run_id);
    origins = byOrigin.map((g) => ({ origin: originText(g.files, changes), deviations: g.deviations }));
    foreignIds = new Set((proposal.explanations || []).filter((e: any) => e.foreign).map((e: any) => Number(e.deviation)));
    const raw = await all<any>(
      b.pool,
      `select d.id, d.ordinal as step, d.measure, d.class, d.kind, d.reference, d.observed, d.changed_functions, s.action
         from deviation d left join capture_step s on s.capture_id = $2 and s.ordinal = d.ordinal where d.run_id = $1 order by d.id`,
      [proposal.run_id, proposal.capture_id],
    );
    deviations = byExplanation(raw.map((d) => ({ ...d, changedFunctions: markMoved(d.changed_functions || []), explanation: explanations.get(d.id) ?? null })), b.rules);
  } else if (baseRef) {
    const refRows = await all<any>(b.pool, 'select ordinal, action, measures from capture_step where capture_id = $1 and ordinal > 0 order by ordinal', [baseRef.capture_id]);
    const refVars = (await one<{ variables: Variables }>(b.pool, 'select variables from capture where id = $1', [baseRef.capture_id]))?.variables || {};
    const found: any[] = [];
    for (let i = 0; i < Math.max(refRows.length, rows.length); i++) {
      const ref = refRows[i];
      const obs = rows[i];
      const step = (obs ?? ref).ordinal;
      const action = describeAction((obs ?? ref).action);
      if (!ref || !obs) {
        found.push({ step, action, measure: 'step', class: 'strict', kind: ref ? 'removed' : 'added', reference: ref ? describeAction(ref.action) : null, observed: obs ? describeAction(obs.action) : null, changedFunctions: [] });
        continue;
      }
      if (JSON.stringify(ref.action) !== JSON.stringify(obs.action)) found.push({ step, action, measure: 'action', class: 'strict', kind: 'changed', reference: describeAction(ref.action), observed: action, changedFunctions: [] });
      for (const d of compareStep(ref.measures, obs.measures, b.rules, refVars, variables, capturedNames(refRows.map((r: any) => r.action))).deviations) found.push({ step, action, ...d, changedFunctions: [] });
    }
    computedCount = found.length;
    deviations = byExplanation(found.map((d) => ({ ...d, explanation: undefined })), b.rules);
  }

  const validation = await one(b.pool, 'select decision, validated_by, reason, at from validation where proposal_id = $1', [id]);
  const versions = await recordingVersions(b.pool, proposal.capture_id);
  const deviationIds = deviations.flatMap((e) => e.ids);
  const breaches = rows.flatMap((r) => (r.breaches || []).map((x: any) => ({ step: r.ordinal, measure: x.measure, kind: x.kind, observed: x.observed })));
  const consoleSteps = rows.filter((r) => (r.measures as Measures).console.length).map((r) => ({ step: r.ordinal, messages: (r.measures as Measures).console }));
  const checks = {
    steps: rows.length,
    invariants: breaches.length ? breaches : 'respectés à chaque pas',
    console: consoleSteps.length ? consoleSteps : 'aucune erreur',
  };
  const explainedCount = proposal.run_id ? deviations.filter((e) => e.explanation).reduce((n, e) => n + e.ids.length, 0) : 0;
  return {
    proposal: { id: proposal.id, journey: proposal.journey_name, kind: proposal.kind, status: proposal.status, run: proposal.run_id, proposedBy: proposal.proposed_by, reason: proposal.reason, createdAt: proposal.created_at },
    ...(proposal.run_id ? { deviationCount: deviationIds.length, allExplained: explainedCount === deviationIds.length } : {}),
    checks,
    comparedTo: base,
    ...(versions.mixed ? { codeVersions: versions.groups, codeVersionsNote: versions.note } : { codeVersion: versions.steps[0]?.codeVersion ?? null }),
    ...(proposal.run_id ? await (async () => { const sib = await siblings(b, proposal); return sib.length ? { siblings: sib } : {}; })() : {}),
    ...(proposal.status === 'pending' ? await (async () => { const o = await pendingOn(b, proposal.journey_name, proposal.id); return o.length ? { otherPending: o } : {}; })() : {}),
    variables,
    ...(sources ? { sources } : {}),
    ...(origins ? { byOrigin: origins } : {}),
    ...(proposal.run_id ? { deviations: deviations.map((e) => (e.ids.length && e.ids.every((x: number) => foreignIds.has(x)) ? { foreign: true, ...e } : e)) } : baseRef ? { againstReference: { reference: base.reference, deviationCount: computedCount, deviations } } : {}),
    ignoredAtReplay: [...ignored.values()].map((e) => ({ rule: e.rule, count: e.count, steps: [...e.steps], example: e.example })),
    steps,
    validation,
    note:
      'Vue courte : le pas 1 donne l\'arbre entier, chaque pas suivant ce qui change par rapport au précédent ; valeurs ignorées au rejeu regroupées par règle ; ' +
      'sources : fichiers vus par la référence comparée et par la proposition, movedIdenticalContent pour un déplacement sans changement de contenu, removed pour un fichier qui n\'existe plus, notSeen pour un fichier présent que cette exécution n\'a pas exécuté. ' +
      'checks en tête : invariants globaux et erreurs console sur tous les pas ; deviationCount et allExplained ; siblings : remplacements mesurés sur la même version du code (codeVersion), avec sameExplanations. ' +
      (proposal.run_id ? '' : baseRef ? 'againstReference : comparaison pas à pas avec la référence comparée, comme au rejeu. ' : '') +
      'detail: true (ctb proposal <id> --full) rend chaque pas en entier.',
  };
}

/**
 * Remplacements nés du même changement de code : propositions dont l'exécution a été mesurée sur la même version du code
 * (dernier changement détecté avant son début), avec leur parcours, état, nombre d'écarts et si leurs explications sont
 * les mêmes que celles de cette proposition.
 */
async function siblings(b: Bench, proposal: { id: number; run_id: number; explanations: any[] }) {
  const texts = (e: any[]) => JSON.stringify([...new Set((e || []).map((x: any) => x.explanation))].sort());
  const rows = await all<{ id: number; journey: string; status: string; run: number; explanations: any[]; deviations: number; version: number | null }>(
    b.pool,
    `with v as (select (select max(c.id) from code_change c where c.detected_at <= r.started_at) as version from run r where r.id = $1)
     select p.id, p.journey_name as journey, p.status, p.run_id as run, p.explanations,
            (select count(*)::int from deviation d where d.run_id = p.run_id) as deviations, v.version
       from proposal p join run r on r.id = p.run_id, v
      where p.kind = 'replacement' and p.id <> $2
        and (select max(c.id) from code_change c where c.detected_at <= r.started_at) is not distinct from v.version
      order by p.id`,
    [proposal.run_id, proposal.id],
  );
  const own = texts(proposal.explanations);
  return rows.map((r) => ({ proposal: r.id, journey: r.journey, status: r.status, run: r.run, deviationCount: r.deviations, codeVersion: r.version, sameExplanations: texts(r.explanations) === own }));
}

/** Écarts groupés par explication, puis par zone de la page. */
function byExplanation(deviations: any[], rules?: Rules) {
  const out: { explanation: string | null | undefined; groups: any[] }[] = [];
  for (const d of deviations) {
    let e = out.find((x) => x.explanation === d.explanation);
    if (!e) out.push((e = { explanation: d.explanation, groups: [] }));
    const { key, rules: applied } = deviationKey(d, rules);
    const g = e.groups.find((x) => x.key === key);
    if (g) {
      if (applied.length && (g.reference !== d.reference || g.observed !== d.observed)) g.volatile = applied;
      g.ids.push(d.id);
      if (!g.steps.includes(d.step)) g.steps.push(d.step);
      for (const f of d.changedFunctions) if (!g.changedFunctions.some((x: any) => x.file === f.file && x.function === f.function)) g.changedFunctions.push(f);
    } else e.groups.push({ key, ids: [d.id], steps: [d.step], firstAction: d.action ? (typeof d.action === 'string' ? d.action : describeAction(d.action)) : undefined, measure: d.measure, class: d.class, kind: d.kind, reference: d.reference, observed: d.observed, changedFunctions: [...d.changedFunctions] });
  }
  return out.map((e) => {
    const zones = zoneGroups(e.groups.map(({ key, ...g }) => g)).map((z: any) => (z.ids.every((x: unknown) => x === undefined) ? (({ ids, ...rest }) => rest)(z) : z));
    return { ...(e.explanation !== undefined ? { explanation: e.explanation } : {}), ids: e.groups.flatMap((g) => g.ids).filter((x) => x !== undefined), deviations: zones };
  });
}
