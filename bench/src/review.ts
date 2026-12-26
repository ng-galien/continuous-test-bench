import type pg from 'pg';
import type { Measures, Variables } from './compare.ts';
import { treatedValues } from './compared-values.ts';
import { captureDisplay } from './display-defects.ts';
import { accountLogin, type AccountLogin } from './account-view.ts';
import { loadProject, type Rules } from './config.ts';
import { all, one } from './db.ts';
import { describeAction, journeyKind } from './driver.ts';
import { inheritedRestoreRefusal } from './restore.ts';
import type { HttpAction } from './http.ts';
import { BenchError, capturedNames, insertEvent, type JourneyDefinition } from './common.ts';
import { proposalUnit, unitsOf } from './products.ts';
import { dropDecidedScreens } from './proposal-screens.ts';
import { declaredDescription, type Description, type Nature } from './journey-description.ts';

/** Geste de l'autorité et ses lectures : propositions en attente, attente d'une proposition ou d'une décision, validation, retrait. */

export const noRules: Rules = { version: 0, volatile: [], budgets: {} as Rules['budgets'] };

/** Valeur écrite telle quelle dans l'action du pas (le 0 de GET /api/books/0) : aucune règle volatile ne s'y applique. */
export function writtenIn(value: string, action: unknown, variables: Variables, captured: string[] = []): boolean {
  let v = value.trim().replace(/^https?:\/\/[^/]+/, '');
  for (const [k, x] of Object.entries(variables)) {
    if (!x) continue;
    v = captured.includes(k) ? v.replace(new RegExp(`(?<![0-9A-Za-z])${x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![0-9A-Za-z])`, 'g'), '${' + k + '}') : v.split(x).join('${' + k + '}');
  }
  return v.length > 1 && JSON.stringify(action).includes(JSON.stringify(v).slice(1, -1));
}

/** Échange d'un pas HTTP pour le validateur : requête envoyée (en-têtes, corps), statut, en-têtes retenus, corps, valeurs capturées. */
export function httpOfStep(m: Measures, action: HttpAction) {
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

/**
 * Refus d'activer l'enregistrement d'une capture : invariant global violé à un pas (requête en échec ou statut au-delà
 * du seuil non écrit par l'auteur, erreur console), que le rejeu signalerait de même. Null quand rien ne s'y oppose.
 */
export async function activationRefusal(pool: Pick<pg.Pool, 'query'>, captureId: number): Promise<string | null> {
  const { rows } = await pool.query(
    `select s.ordinal, b->>'kind' as kind, b->'observed' as observed
       from capture_step s cross join lateral jsonb_array_elements(coalesce(s.breaches, '[]'::jsonb)) b
      where s.capture_id = $1 and b->>'kind' in ('failed-request', 'console-error') order by s.ordinal`,
    [captureId],
  );
  if (!rows.length) return null;
  const shown = rows.map((x: { ordinal: number; observed: unknown }) => `pas ${x.ordinal} : ${Array.isArray(x.observed) ? x.observed.join(', ') : JSON.stringify(x.observed)}`).join(' ; ');
  return (
    `Référence non activée : invariant global violé à l'enregistrement, le rejeu échouerait (${shown}). ` +
    "Un statut 5xx attendu s'écrit sur la ligne HTTP du pas (HTTP 503) ; sinon corrigez l'application."
  );
}

/** Défauts d'affichage bloquants d'une capture par règle : nombre et pas. */
export async function displayDefectsByRule(pool: Pick<pg.Pool, 'query'>, captureId: number): Promise<{ rule: string; n: number; steps: number[] }[]> {
  const { rows } = await pool.query(
    `select coalesce(d->>'rule', '?') as rule, count(*)::int as n, array_agg(distinct s.ordinal order by s.ordinal) as steps
       from capture_step s cross join lateral jsonb_array_elements(
         case when jsonb_typeof(s.display) = 'array' then s.display when jsonb_typeof(s.display->'defects') = 'array' then s.display->'defects' else '[]'::jsonb end) d
      where s.capture_id = $1 and coalesce(d->>'severity', 'error') <> 'indicator' group by 1 order by 2 desc, 1`,
    [captureId],
  );
  return rows;
}

/** Proposition d'un site externe qu'un autre que son proposant valide, et ce qu'il doit relire. */
type SiteReview = { proposer: string; subject: string; reading: string };

/**
 * Relecture distincte due sur un site externe : écrans en défaut d'affichage, ou parcours HTTP, dont aucune mesure
 * d'affichage ne parle. Null pour un autre projet, dont l'affichage se corrige avant toute référence.
 */
async function siteReview(pool: Pick<pg.Pool, 'query'>, captureId: number, defects: readonly { rule: string; n: number }[]): Promise<SiteReview | null> {
  const { rows: [found] } = await pool.query<{ dir: string; proposed_by: string; actions: unknown[] | null }>(
    "select p.dir, x.proposed_by, x.definition->'actions' as actions from proposal x join project p on p.id = x.project_id where x.capture_id = $1 and p.dir is not null order by x.id desc limit 1",
    [captureId],
  );
  if (!found || !loadProject(found.dir).site) return null;
  const proposer = found.proposed_by;
  const n = defects.reduce((sum, d) => sum + d.n, 0);
  if (n) return { proposer, subject: `${n} défaut${n > 1 ? 's' : ''} d'affichage du site, constats du rapport : ${defects.map((d) => `${d.rule} ${d.n}`).join(' ; ')}`, reading: 'lecture des écrans' };
  return found.actions?.length && journeyKind(found.actions) === 'http' ? { proposer, subject: 'parcours HTTP du site', reading: 'lecture des échanges' } : null;
}

/** Vrai quand la référence d'une capture attend un autre que son proposant : elle ne s'active pas à son dépôt. */
export async function awaitsOtherReviewer(pool: Pick<pg.Pool, 'query'>, captureId: number): Promise<boolean> {
  return (await siteReview(pool, captureId, await displayDefectsByRule(pool, captureId))) !== null;
}

/** Refus opposé au proposant d'une référence qu'un autre doit relire. */
async function ownReviewRefusal(pool: Pick<pg.Pool, 'query'>, captureId: number, by: string): Promise<string | null> {
  const review = await siteReview(pool, captureId, await displayDefectsByRule(pool, captureId));
  if (review?.proposer.trim() !== by.trim()) return null;
  return `${review.subject} : la référence se valide par un autre que son proposant, ${by.trim()}, après ${review.reading}.`;
}

/** Ce qui retient une proposition en attente : invariant global violé, défauts d'affichage, ou validation attendue. */
export type PendingHold = 'activation' | 'display' | 'validation';
export type Pending = { hold: PendingHold; reason: string; next: string };

/**
 * Raison d'une proposition restée en attente et commande suivante : invariant global violé (pas et message), défauts
 * d'affichage (règles et pas), ou validation de l'autorité attendue.
 */
export async function pendingReason(pool: Pick<pg.Pool, 'query'>, proposal: number, captureId: number, proposeOnly = false): Promise<Pending> {
  const refused = await activationRefusal(pool, captureId);
  if (refused) return { hold: 'activation', reason: refused, next: `corrigez puis réenregistrez le parcours ; détail : ctb proposal ${proposal}` };
  const defects = await displayDefectsByRule(pool, captureId);
  const review = await siteReview(pool, captureId, defects);
  if (review) {
    return {
      hold: 'validation',
      reason: `${review.subject} ; un autre que ${review.proposer} valide après ${review.reading}`,
      next: `ctb proposal ${proposal}, puis ctb validate ${proposal} --by "<nom>" --reason "<raison>"`,
    };
  }
  if (defects.length) {
    const n = defects.reduce((sum, d) => sum + d.n, 0);
    return {
      hold: 'display',
      reason: `${n} défaut${n > 1 ? 's' : ''} d'affichage, aucun admis pour activer : ${defects.map((d) => `${d.rule} ${d.n} (pas ${d.steps.join(', ')})`).join(' ; ')}`,
      next: `ctb proposal ${proposal} pour les éléments ; corrigez l'affichage puis réenregistrez`,
    };
  }
  return {
    hold: 'validation',
    reason: proposeOnly ? 'proposition seule demandée (proposeOnly) : validation attendue' : 'validation attendue',
    next: `ctb validate ${proposal} --by "<nom>" --reason "<raison>"`,
  };
}

/** Réponse d'un dépôt resté en attente : sa raison et la commande suivante, sans l'invitation à valider quand rien ne s'y prête. */
export function withPending<T extends { validation?: string }>(reply: T, pending: Pending) {
  const { validation, ...rest } = reply;
  return pending.hold === 'validation' ? { ...reply, pending } : { ...rest, pending };
}

/** Description déclarée par le validateur à la validation : nature, phrase, libellés ; prime sur celle de la proposition. */
export type ValidatorDescription = { nature?: unknown; intent?: unknown; labels?: unknown };

/**
 * `restoreDeclared` : l'appelant pose une remise en état redéclarée après l'activation ; sinon la proposition qui n'en
 * déclare pas hérite de celle du parcours, contrôlée (inheritedRestoreRefusal).
 */
export async function decide(
  pool: pg.Pool,
  proposalId: number,
  decision: 'validated' | 'rejected',
  by: string,
  reason: string,
  declared: ValidatorDescription = {},
  options: { restoreDeclared?: boolean } = {},
) {
  if (!by?.trim()) throw new BenchError('Le nom de celui qui valide est obligatoire (--by).');
  if (!reason?.trim()) throw new BenchError('Une raison est obligatoire (--reason).');
  const client = await pool.connect();
  try {
    await client.query('begin');
    await client.query('lock table product, product_project in share mode');
    const { rows: [proposal] } = await client.query('select * from proposal where id = $1 for update', [proposalId]);
    if (!proposal) throw new BenchError(`Proposition inconnue : ${proposalId}.`);
    if (proposal.status !== 'pending') throw new BenchError(`La proposition ${proposalId} est déjà ${proposal.status === 'validated' ? 'validée' : 'refusée'}.`);
    const validation = (
      await client.query('insert into validation (proposal_id, decision, validated_by, reason) values ($1, $2, $3, $4) returning id', [proposalId, decision, by, reason])
    ).rows[0];
    await client.query('update proposal set status = $2 where id = $1', [proposalId, decision]);
    let referenceId: number | null = null;
    let described: Record<string, unknown> | null = null;
    let nature: string | null = null;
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
    if (decision === 'validated' && proposal.kind === 'reference') {
      const refused = (await activationRefusal(client, proposal.capture_id)) ?? (await ownReviewRefusal(client, proposal.capture_id, by));
      if (refused) throw new BenchError(refused);
    }
    if (decision === 'validated') {
      const def = proposal.definition as JourneyDefinition;
      if (def.restore === undefined && !options.restoreDeclared) {
        const held = (await client.query<{ definition: JourneyDefinition }>('select definition from journey where name = $1 and project_id = $2', [def.name, proposal.project_id])).rows[0];
        const refused = inheritedRestoreRefusal(def.actions, held?.definition ?? null, `proposition ${proposalId} laissée en attente`);
        if (refused) throw new BenchError(refused);
      }
      const units = await unitsOf(client, proposal.project_id);
      const unit = await proposalUnit(client, proposal.project_id, def.name, units.find((u) => u.id === proposal.unit_id)?.name);
      const found = (
        await client.query(`select nature, intent, step_labels, jsonb_array_length(definition->'actions') as steps from journey where name = $1 and project_id = $2`, [def.name, proposal.project_id])
      ).rows[0];
      const prior = found ? { nature: found.nature as Nature, intent: found.intent as string | null, step_labels: found.step_labels as (string | null)[], steps: Number(found.steps) } : null;
      const journey = (
        await client.query(
          `insert into journey (name, title, definition, project_id, account, unit_id) values ($1, $2, $3, $4, $5, $6)
           on conflict (name) do update set title = excluded.title, account = excluded.account, unit_id = excluded.unit_id,
             definition = case when journey.definition ? 'restore' and not excluded.definition ? 'restore' then excluded.definition || jsonb_build_object('restore', journey.definition->'restore') else excluded.definition end
           where journey.project_id = excluded.project_id and journey.unit_id = excluded.unit_id returning id`,
          [def.name, def.title, def, proposal.project_id, def.account ?? null, unit.id],
        )
      ).rows[0];
      if (!journey) throw new BenchError(`Le nom de parcours ${def.name} est pris par un autre projet.`);
      if (proposal.kind === 'reference') {
        const previous = prior ? { nature: prior.nature, intent: prior.intent } : { nature: 'other', intent: null };
        // Une proposition sans description déclarée laisse celle du parcours, selon la règle du nombre de pas.
        const fromValidator = declared.nature !== undefined || declared.intent !== undefined || declared.labels !== undefined;
        let applied: Description;
        if (fromValidator) applied = declaredDescription(declared, prior, def.actions.length);
        else if (proposal.described) applied = { nature: proposal.nature, intent: proposal.intent, labels: proposal.step_labels };
        else {
          try {
            applied = declaredDescription({}, prior, def.actions.length);
          } catch (error) {
            if (prior?.nature !== 'nominal' || prior.steps === def.actions.length) throw error;
            const n = def.actions.length;
            throw new BenchError(
              `Le parcours ${def.name} est nominal et passe de ${prior.steps} à ${n} pas ; la proposition ${proposalId} ne déclare pas de description. ` +
                `Validez en déclarant les libellés des ${n} pas (ctb validate ${proposalId} --by "<nom>" --reason "<raison>" ${Array.from({ length: n }, (_, i) => `--step "${i + 1}=<libellé>"`).join(' ')}), ` +
                `ou en repassant le parcours en autre (--nature other).`,
            );
          }
        }
        await client.query('update journey set nature = $2, intent = $3, step_labels = $4 where id = $1', [journey.id, applied.nature, applied.intent, JSON.stringify(applied.labels)]);
        described = { nature: applied.nature, intent: applied.intent, steps: def.actions.length, previous, via: 'validation' };
      }
      nature = (await client.query('select nature from journey where id = $1', [journey.id])).rows[0].nature;
      await client.query('update capture set journey_id = $2 where id = $1', [proposal.capture_id, journey.id]);
      const previous = (await client.query('select id from reference where journey_id = $1 and replaced_at is null', [journey.id])).rows[0];
      if (previous) await client.query('update reference set replaced_at = now() where id = $1', [previous.id]);
      referenceId = (
        await client.query(
          `insert into reference (journey_id, capture_id, proposal_id, validation_id, selection_capture_id, project_id) values ($1, $2, $3, $4, $2, $5) returning id`,
          [journey.id, proposal.capture_id, proposalId, validation.id, proposal.project_id],
        )
      ).rows[0].id;
      if (previous) await client.query('update reference set replaced_by = $2 where id = $1', [previous.id, referenceId]);
    }
    await client.query(
      'insert into loop_event (kind, proposal_id, run_id, journey_name, actor, detail, project_id) values ($1, $2, $3, $4, $5, $6, $7)',
      [decision === 'validated' ? 'validation' : 'rejection', proposalId, proposal.run_id, proposal.journey_name, by, { reason, reference: referenceId, ...(nature ? { nature } : {}) }, proposal.project_id],
    );
    if (described) {
      await client.query('insert into loop_event (kind, proposal_id, journey_name, actor, detail, project_id) values ($1, $2, $3, $4, $5, $6)', [
        'journey-described', proposalId, proposal.journey_name, by, described, proposal.project_id,
      ]);
    }
    await dropDecidedScreens(client);
    await client.query('commit');
    return { proposal: proposalId, decision, by, reason, reference: referenceId, ...(described ? { nature: described.nature, ...(described.intent ? { intent: described.intent } : {}) } : {}) };
  } catch (error) {
    await client.query('rollback');
    throw error;
  } finally {
    client.release();
  }
}

/** Retrait d'une proposition en attente par son proposant : aucune référence ne change. */
export async function withdraw(pool: pg.Pool, proposalId: number, by: string) {
  if (!by?.trim()) throw new BenchError('Le nom de qui retire la proposition est obligatoire.');
  const proposal = await one<{ id: number; status: string; proposed_by: string; journey_name: string; run_id: number | null; project_id: number }>(pool, 'select * from proposal where id = $1', [proposalId]);
  if (!proposal) throw new BenchError(`Proposition inconnue : ${proposalId}.`);
  if (proposal.status !== 'pending') throw new BenchError(`La proposition ${proposalId} n'est plus en attente (${proposal.status}).`);
  if (by.trim() !== proposal.proposed_by.trim()) throw new BenchError(`Seul son proposant, ${proposal.proposed_by}, retire la proposition ${proposalId}.`);
  const row = await one<{ withdrawn_at: Date }>(
    pool,
    `update proposal set status = 'withdrawn', withdrawn_by = $2, withdrawn_at = now() where id = $1 and status = 'pending' returning withdrawn_at`,
    [proposalId, by.trim()],
  );
  if (!row) throw new BenchError(`La proposition ${proposalId} n'est plus en attente.`);
  await dropDecidedScreens(pool);
  await insertEvent(pool, proposal.project_id, 'proposal-withdrawn', { proposal: proposalId, run: proposal.run_id ?? undefined, journey: proposal.journey_name, actor: by.trim() });
  return { proposal: proposalId, status: 'withdrawn', by: by.trim(), at: row.withdrawn_at };
}

/** Façon de connexion du compte d'une proposition, lue dans le contrat du projet inscrit ; null sans compte ou sans contrat lisible. */
export function proposalLogin(dir: string | null | undefined, account: string | null | undefined): AccountLogin | null {
  if (!account || !dir) return null;
  try {
    return accountLogin(loadProject(dir), account);
  } catch {
    return null;
  }
}

export async function proposalDetail(pool: pg.Pool, rules: Rules, id: number, allElements = true) {
  const proposal = await one<any>(pool, 'select p.*, x.name as project, x.dir as project_dir from proposal p left join project x on x.id = p.project_id where p.id = $1', [id]);
  if (!proposal) throw new BenchError(`Proposition inconnue : ${id}.`);
  const account: string | null = proposal.definition?.account ?? null;
  const login = proposalLogin(proposal.project_dir, account);
  const capture = await one<{ variables: Variables }>(pool, 'select variables from capture where id = $1', [proposal.capture_id]);
  const variables = capture?.variables || {};
  const rows = await all<any>(
    pool,
    'select ordinal, action, measures, breaches, duration_ms, trace_id from capture_step where capture_id = $1 and ordinal > 0 order by ordinal',
    [proposal.capture_id],
  );
  const captured = capturedNames(rows.map((r) => r.action));
  const steps = rows.map((r) => {
    const m = r.measures as Measures;
    const ignored = treatedValues(m, (value) => (writtenIn(value, r.action, variables, captured) ? noRules : rules), rules, variables, captured);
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
        await all<any>(pool, 'select id, ordinal as step, measure, class, kind, reference, observed, changed_functions from deviation where run_id = $1 order by id', [
          proposal.run_id,
        ])
      ).map((d) => ({ ...d, before: d.reference, after: d.observed, explanation: explanations.get(d.id) ?? null }))
    : [];
  const validation = await one(pool, 'select decision, validated_by, reason, at from validation where proposal_id = $1', [id]);
  return {
    proposal: {
      id: proposal.id,
      project: proposal.project,
      journey: proposal.journey_name,
      ...(account ? { account, login } : {}),
      kind: proposal.kind,
      status: proposal.status,
      run: proposal.run_id,
      proposedBy: proposal.proposed_by,
      reason: proposal.reason,
      createdAt: proposal.created_at,
      ...(proposal.kind === 'reference' ? { description: proposalDescription(proposal) } : {}),
    },
    variables,
    deviations,
    ...(proposal.status === 'pending' ? { pending: await pendingReason(pool, proposal.id, proposal.capture_id) } : {}),
    ...(await captureDisplay(pool, proposal.capture_id, allElements)),
    steps,
    validation,
  };
}

/** Description déclarée par une proposition de référence, appliquée au parcours à sa validation ; null sans déclaration. */
export function proposalDescription(p: { nature: string; intent: string | null; step_labels: (string | null)[]; described?: boolean }) {
  return p.described ? { nature: p.nature, intent: p.intent ?? null, steps: p.step_labels ?? [] } : null;
}

/** Propositions en attente, d'un projet ou de tous (project nul). */
export async function pendingProposals(pool: pg.Pool, project: number | null = null) {
  return all<{ unit_id: number } & Record<string, any>>(
    pool,
    `select p.id, p.unit_id, x.name as project, p.journey_name, p.kind, p.run_id, p.proposed_by, p.reason, p.created_at,
            (select f.id from run r join reference f on f.id = r.reference_id where r.id = p.run_id and f.replaced_at is not null) as compared_reference_replaced
       from proposal p left join project x on x.id = p.project_id where p.status = 'pending' and ($1::int is null or p.project_id = $1) order by p.id`,
    [project],
  );
}

/** Attente maximale d'un outil qui attend un événement ; au-delà, l'appelant rappelle. */
export const maxWaitMs = 120000;
const pollMs = 250;

/** Pause de `ms`, écourtée quand `signal` est levé. */
export function pause(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const done = () => {
      clearTimeout(t);
      signal?.removeEventListener('abort', done);
      resolve();
    };
    const t = setTimeout(done, ms);
    signal?.addEventListener('abort', done, { once: true });
  });
}

/** Attend, sans que l'appelant sonde, que `ready` rende une valeur ; rend undefined au délai ou à l'annulation de l'appel. */
export async function waitFor<T>(ready: () => Promise<T | undefined>, waitMs: number, interval = pollMs, max = maxWaitMs, signal?: AbortSignal): Promise<T | undefined> {
  const deadline = Date.now() + Math.min(Math.max(waitMs || 0, 0), max);
  for (;;) {
    const value = await ready();
    if (value !== undefined) return value;
    const left = deadline - Date.now();
    if (left <= 0 || signal?.aborted) return undefined;
    await pause(Math.min(interval, left), signal);
    if (signal?.aborted) return undefined;
  }
}

/** Première proposition en attente de numéro supérieur à `after`, attendue au plus `waitMs`. */
/** Attente plafonnée : dite dans la réponse quand la durée demandée dépasse le plafond. */
export const capNote = (waitMs: number, max: number) =>
  waitMs > max ? { waitCappedMs: max, waitNote: `Attente demandée ${waitMs} ms, plafonnée à ${max} ms : rappelez pour attendre davantage.` } : {};

export async function awaitProposal(pool: pg.Pool, after: number | undefined, waitMs: number, max = maxWaitMs, project: number | null = null, signal?: AbortSignal) {
  const t0 = Date.now();
  const found = await waitFor(
    () =>
      one<any>(
        pool,
        `select p.id, x.name as project, p.journey_name as journey, p.kind, p.run_id as run, p.proposed_by as "proposedBy", p.reason, p.created_at as "createdAt",
                (select count(*)::int from proposal q where q.status = 'pending' and ($2::int is null or q.project_id = $2)) as "pendingNow"
           from proposal p left join project x on x.id = p.project_id
          where p.status = 'pending' and p.id > $1 and ($2::int is null or p.project_id = $2) order by p.id limit 1`,
        [after ?? 0, project],
      ),
    waitMs,
    pollMs,
    max,
    signal,
  );
  if (found) {
    const { pendingNow, ...proposal } = found;
    return { proposal, pendingNow, waitedMs: Date.now() - t0, ...capNote(waitMs, max), next: `proposal_wait {"after": ${proposal.id}} attend la suivante ; proposal_read {"proposal": ${proposal.id}} la montre.` };
  }
  return { proposal: null, waitedMs: Date.now() - t0, ...capNote(waitMs, max), note: `Aucune proposition en attente de numéro supérieur à ${after ?? 0} pendant l'attente ; rappelez avec le même after.` };
}

/** Attend la décision sur une proposition, au plus `waitMs` ; rend l'état atteint et la durée d'attente. */
export async function awaitDecision(pool: pg.Pool, id: number, waitMs: number, max = maxWaitMs, signal?: AbortSignal) {
  const t0 = Date.now();
  if (!(await one(pool, 'select 1 from proposal where id = $1', [id]))) throw new BenchError(`Proposition inconnue : ${id}.`);
  const status = await waitFor(async () => {
    const row = await one<{ status: string; replaced: boolean }>(
      pool,
      `select p.status, exists (select 1 from run r join reference f on f.id = r.reference_id where r.id = p.run_id and f.replaced_at is not null) as replaced
         from proposal p where p.id = $1`,
      [id],
    );
    return row && row.status !== 'pending' ? row.status : row?.replaced ? 'pending, référence comparée remplacée' : undefined;
  }, waitMs, pollMs, max, signal);
  return { status: status ?? 'pending', waitedMs: Date.now() - t0, ...capNote(waitMs, max) };
}

/** Décision d'une proposition, attendue au plus `waitMs` : statut, validateur, raison, référence née de la validation. */
export async function decisionOf(pool: pg.Pool, id: number, waitMs: number, max = maxWaitMs, signal?: AbortSignal) {
  const wait = await awaitDecision(pool, id, waitMs, max, signal);
  const row = await one<any>(
    pool,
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


/**
 * Retire un parcours de son projet : sa référence active cesse de l'être (remplacée par aucune), avec l'auteur et la
 * raison consignés en événement `journey-retired` ; ses références, exécutions et propositions restent en base. Un
 * parcours retiré n'est plus listé, rejoué par produit ni projeté ; une nouvelle référence validée le remet en service.
 */
export async function retireJourney(
  pool: pg.Pool,
  project: { id: number; name: string },
  input: { journey: string; agent: string; reason: string; mission?: number | null },
) {
  const by = input.agent?.trim();
  const reason = input.reason?.trim();
  if (!by) throw new BenchError("Le nom de l'acteur (--by / agent) est obligatoire.");
  if (!reason) throw new BenchError('La raison du retrait (--reason) est obligatoire.');
  const client = await pool.connect();
  try {
    await client.query('begin');
    const journey = (await client.query('select id, name from journey where project_id = $1 and name = $2', [project.id, input.journey])).rows[0];
    if (!journey) {
      const known = (
        await client.query('select j.name from journey j join reference r on r.journey_id = j.id and r.replaced_at is null where j.project_id = $1 order by j.name', [project.id])
      ).rows.map((r) => r.name);
      throw new BenchError(`Parcours inconnu dans ${project.name} : ${input.journey}.${known.length ? ` Parcours actifs : ${known.join(', ')}.` : ''}`);
    }
    const active = (await client.query('select id from reference where journey_id = $1 and replaced_at is null for update', [journey.id])).rows[0];
    if (!active) throw new BenchError(`Parcours ${input.journey} sans référence active dans ${project.name} : déjà retiré, ou jamais validé.`);
    await client.query('update reference set replaced_at = now() where id = $1', [active.id]);
    await insertEvent(client, project.id, 'journey-retired', { journey: journey.name, actor: by, detail: { reason, reference: active.id }, mission: input.mission ?? null });
    await client.query('commit');
    return { journey: journey.name, project: project.name, reference: active.id, retired: true };
  } catch (e) {
    await client.query('rollback').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}
