import { supervisorIndex } from "./requirements.ts";
/** Supervisor continuity; called only on the Lead mailbox's serialized Project/Product lane. */
import { z } from 'zod';
import { mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { atomicJson, readOptionalJson } from './core/json-store.ts';
import { loadLanes, normalizeLaneWithProviders, parseLane, saveLanes } from './core/lanes.ts';
import { normalizeLanesWithDaemon, providerCatalogForLane } from './spool.ts';
import { projectStateDir, projectNotebookPath, readProjectRegistration } from './core/project.ts';
import { clearProductMemberSupervisors, selfHealProjectSupervisorIfStale, writeNormalizedProjectRegistration } from './seat-binding.ts';
import {
  findProductByProject,
  productHandoffExtractionPath,
  productHandoffPath,
  productMailboxPath,
  readProductRegistration,
  writeProductRegistration,
  type ProductRegistration,
} from './core/products.ts';
import { buildKickoffProductTopology } from './core/product-contracts.ts';
import { clearRevivableSeat } from './core/revivable-seats.ts';
import { readLeadMailbox, requeueLeadMail, deliverLeadMail } from './core/mailbox.ts';
import { buildSeatKickoffPacket } from './core/preflight.ts';
import { isPiSeat, resolveEffectiveSupervisorStoreReleaseCapability } from './roles.ts';
import {
  capHandoffText,
  EXTRACTION_SUPERVISOR_CLAUSES,
  normalizeHandoffPaths,
  renderExtractionTaggingParagraph,
  validHandoffText,
} from './handoff-text.ts';
import { laneRef, laneValue, readHandoffProgress, writeHandoffProgress } from './handoff-progress.ts';
import {
  buildSubstituteHandover,
  DEFAULT_TIMELINE_ENTRIES,
  extractCleanTimelineText,
  readHandoverGit,
  readNotebook,
  readPriorHandoverExcerpt,
} from './substitute-handover.ts';
import type { HandoffProgress, HandoffRequest, HandoffReply } from '../shared/handoff.ts';
import type { SurfaceAgentSnapshot, SurfaceDaemonApi } from './surface-rpc.ts';
import type { LeadMailItem } from './core/mailbox.ts';
import { refetchTurnTimeline } from './turn-timeline.ts';

export const SUPERVISOR_HANDOFF_MAX_BYTES = 4 * 1024;

export interface SnapshotSupervisorSubstituteInput {
  stateDir: string;
  projectSlug: string;
  root: string;
  productSlug?: string;
  digest: string;
  tasks: string;
  notebook?: string;
  timelineEntries?: readonly unknown[];
  timelineFallback?: string;
  normalizeRoots?: readonly string[];
  maxBytes?: number;
  write?: boolean;
}

/**
 * Builds (and by default persists) a prior-preserving Supervisor `Substitute handover`
 * for standalone `supervisor-handoff.md` or Product `productHandoffPath`, bounded to
 * `SUPERVISOR_HANDOFF_MAX_BYTES` (4 KB) with up to `DEFAULT_TIMELINE_ENTRIES` (20) clean entries.
 */
export function snapshotSupervisorSubstituteHandover(
  input: SnapshotSupervisorSubstituteInput,
): { handoffPath: string; text: string } {
  const handoffPath =
    input.productSlug !== undefined
      ? productHandoffPath(input.stateDir, input.productSlug)
      : join(projectStateDir(input.stateDir, input.projectSlug), 'supervisor-handoff.md');
  const extractionPath =
    input.productSlug !== undefined
      ? productHandoffExtractionPath(input.stateDir, input.productSlug)
      : join(projectStateDir(input.stateDir, input.projectSlug), 'supervisor-handoff-extraction.json');
  const rawPrior = readPriorHandoverExcerpt([handoffPath, extractionPath]);
  const normalizeRoots = input.normalizeRoots ?? [input.root];
  const priorHandover = rawPrior !== undefined ? normalizeHandoffPaths(rawPrior, normalizeRoots) : undefined;
  const timeline =
    extractCleanTimelineText(input.timelineEntries ?? [], { maxEntries: DEFAULT_TIMELINE_ENTRIES }) ||
    input.timelineFallback ||
    '(outgoing Supervisor unavailable)';
  const text = buildSubstituteHandover({
    digest: input.digest,
    ...(input.notebook !== undefined ? { notebook: input.notebook } : {}),
    git: readHandoverGit(input.root),
    tasks: input.tasks,
    timeline,
    priorHandover,
    maxBytes: input.maxBytes ?? SUPERVISOR_HANDOFF_MAX_BYTES,
    omitKickoffDuplicates: true,
  });
  if (input.write !== false) {
    mkdirSync(dirname(handoffPath), { recursive: true });
    writeFileSync(handoffPath, text);
  }
  return { handoffPath, text };
}

export function renderSupervisorHandoffExtractionPrompt(maxBytes = SUPERVISOR_HANDOFF_MAX_BYTES): string {
  return [
    `${EXTRACTION_SUPERVISOR_CLAUSES.replyFirstPrefix} below ${maxBytes} UTF-8 bytes (4 KB) in five sections in order:`,
    '1. Owner Goals & Active Constraints',
    '2. Open Questions & Pending Confirmations',
    '3. Decisions Taken',
    '4. Active Seat & Verification State',
    '5. Next Action / Resume Cue',
    renderExtractionTaggingParagraph(
      EXTRACTION_SUPERVISOR_CLAUSES.taggingSource,
      EXTRACTION_SUPERVISOR_CLAUSES.taggingUnverified,
    ),
    `${EXTRACTION_SUPERVISOR_CLAUSES.captureProjectGoals} — ${EXTRACTION_SUPERVISOR_CLAUSES.neverRecordSchemas} ${EXTRACTION_SUPERVISOR_CLAUSES.freshToolingBoot} ${EXTRACTION_SUPERVISOR_CLAUSES.doNotDispatchLead} ${EXTRACTION_SUPERVISOR_CLAUSES.handsHeldReports}`,
  ].join('\n\n');
}
const EpisodeSchema = z.object({ outgoingId: z.string(), requestedAt: z.string(), interruptedOwnerTurn: z.boolean().optional(), successorId: z.string().optional(), toAccountSlot: z.string().optional(), text: z.string().optional(), kickoff: z.string().optional(), kickoffDelivered: z.boolean().optional(), noticeSent: z.boolean().optional() });
type Episode = z.infer<typeof EpisodeSchema>;

interface ResolvedSupervisorScope {
  key: string;
  product?: ProductRegistration;
  projectSlug: string;
  root: string;
  workspaceId?: string;
  supervisor?: string;
  lead?: string;
  handoffPath: string;
  extractionPath: string;
  mailboxPath: string;
}

export function createSupervisorHandoffRuntime(deps: {
  stateDir: string; daemon(): SurfaceDaemonApi; timeoutMs: number;
  onLane<T>(slug: string, job: () => Promise<T>): Promise<T>;
  onProductLane?<T>(productSlug: string, job: () => Promise<T>): Promise<T>;
  evidence(slug: string): { digest: string; tasks: string; events: Parameters<typeof buildSeatKickoffPacket>[0]['ledgerEvents'] };
  renderMail(items: readonly LeadMailItem[]): string;
  markKickoffSent(id: string): void;
  retire(slug: string, agent: SurfaceAgentSnapshot, productSlug?: string): Promise<void>;
  log(message: string): void;
}) {
  const timers = new Map<string, ReturnType<typeof setTimeout>>();

  const resolveScope = (slug: string): ResolvedSupervisorScope | undefined => {
    const product = findProductByProject(deps.stateDir, slug) ?? readProductRegistration(deps.stateDir, slug);
    if (product !== undefined) {
      const primaryReg = readProjectRegistration(deps.stateDir, product.primaryProject);
      if (primaryReg === undefined) return undefined;
      return {
        key: `product:${product.slug}`,
        product,
        projectSlug: primaryReg.slug,
        root: primaryReg.root,
        workspaceId: product.workspaceId ?? primaryReg.workspaceId,
        supervisor: product.supervisor,
        lead: primaryReg.lead,
        handoffPath: productHandoffPath(deps.stateDir, product.slug),
        extractionPath: productHandoffExtractionPath(deps.stateDir, product.slug),
        mailboxPath: productMailboxPath(deps.stateDir, product.slug),
      };
    }
    const reg = readProjectRegistration(deps.stateDir, slug);
    if (reg === undefined) return undefined;
    return {
      key: `project:${reg.slug}`,
      projectSlug: reg.slug,
      root: reg.root,
      workspaceId: reg.workspaceId,
      supervisor: reg.supervisor,
      lead: reg.lead,
      handoffPath: join(projectStateDir(deps.stateDir, reg.slug), 'supervisor-handoff.md'),
      extractionPath: join(projectStateDir(deps.stateDir, reg.slug), 'supervisor-handoff-extraction.json'),
      mailboxPath: join(projectStateDir(deps.stateDir, reg.slug), 'mailbox.jsonl'),
    };
  };

  const progressKeyFor = (slug: string) => {
    const scope = resolveScope(slug);
    return scope?.product !== undefined ? scope.product.slug : slug;
  };
  const handoffPathFor = (slug: string) =>
    resolveScope(slug)?.handoffPath ?? join(projectStateDir(deps.stateDir, slug), 'supervisor-handoff.md');
  const extractionPathFor = (slug: string) =>
    resolveScope(slug)?.extractionPath ?? join(projectStateDir(deps.stateDir, slug), 'supervisor-handoff-extraction.json');

  const progress = (slug: string) => readHandoffProgress(deps.stateDir, progressKeyFor(slug), 'supervisor');
  const episode = (slug: string): Episode | undefined => {
    const parsed = EpisodeSchema.safeParse(readOptionalJson(extractionPathFor(slug)));
    return parsed.success ? parsed.data : undefined;
  };
  const save = (slug: string, value: Episode) => atomicJson(extractionPathFor(slug), value);
  const update = (slug: string, patch: Partial<HandoffProgress>) => {
    const current = progress(slug);
    if (current) writeHandoffProgress(deps.stateDir, progressKeyFor(slug), { ...current, ...patch, updatedAt: new Date().toISOString() });
  };
  const active = (slug: string) => { const current = progress(slug); return current !== null && current.state !== 'done'; };
  const timerKey = (slug: string) => resolveScope(slug)?.key ?? `project:${slug}`;
  const clearTimer = (slug: string) => {
    const key = timerKey(slug);
    clearTimeout(timers.get(key));
    timers.delete(key);
  };
  const live = async () => (await deps.daemon().agents.list({ filter: { includeArchived: false, includeBackground: true } })).entries.map(e => e.agent).filter(a => !a.archivedAt);
  const textOnDisk = (slug: string) => { try { return readFileSync(handoffPathFor(slug), 'utf8'); } catch { return ''; } };

  const runOnScopeLane = <T>(slug: string, job: () => Promise<T>): Promise<T> => {
    const scope = resolveScope(slug);
    if (scope?.product !== undefined && deps.onProductLane !== undefined) {
      return deps.onProductLane(scope.product.slug, job);
    }
    return deps.onLane(scope?.projectSlug ?? slug, job);
  };

  const timelineTail = async (id: string, turnId: string | null = null) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        refetchTurnTimeline(deps.daemon().agents.ref(id).timeline, turnId),
        new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('Supervisor timeline timed out')), 1000); }),
      ]);
    } catch { return []; }
    finally { clearTimeout(timer); }
  };
  const complete = async (slug: string, extracted?: string | null, recoverCompletedReply = false, turnId: string | null = null): Promise<void> => {
    const scope = resolveScope(slug);
    const current = progress(slug);
    const data = episode(slug);
    if (!scope || !current || !data) return;
    clearTimer(slug);
    const evidence = deps.evidence(scope.projectSlug);
    const normalizeRoots = scope.product !== undefined
      ? scope.product.members
          .map(m => readProjectRegistration(deps.stateDir, m.slug)?.root)
          .filter((r): r is string => typeof r === 'string' && r !== '')
      : [scope.root];
    if (!data.text) {
      let tail: Awaited<ReturnType<typeof timelineTail>> | undefined;
      // Some SDKs omit the event timeline. Only a completed extraction may
      // recover a reply here; error/timeout tails remain substitute evidence.
      if (recoverCompletedReply && !validHandoffText(extracted, { role: 'supervisor' })) {
        tail = await timelineTail(data.outgoingId, turnId);
        extracted = tail.map(entry => entry.item ?? entry as { type?: string; text?: string })
          .findLast(item => item.type === 'assistant_message' && validHandoffText(item.text, { role: 'supervisor' }))?.text ?? null;
      }
      const source = validHandoffText(extracted, { role: 'supervisor' }) ? 'extracted' : 'substitute';
      const timeline = source === 'substitute'
        ? extractCleanTimelineText(tail ?? await timelineTail(data.outgoingId, turnId), { maxEntries: DEFAULT_TIMELINE_ENTRIES }) || '(outgoing Supervisor unavailable)'
        : '';
      const rawPrior = source === 'substitute' ? readPriorHandoverExcerpt([scope.handoffPath, scope.extractionPath]) : undefined;
      const priorHandover = rawPrior !== undefined ? normalizeHandoffPaths(rawPrior, normalizeRoots) : undefined;
      if (source === 'substitute') update(slug, { state: 'substitute' });
      data.text = source === 'extracted'
        ? capHandoffText(normalizeHandoffPaths(extracted!, normalizeRoots), SUPERVISOR_HANDOFF_MAX_BYTES)
        : buildSubstituteHandover({ ...evidence, notebook: readNotebook(projectNotebookPath(deps.stateDir, scope.projectSlug)), git: readHandoverGit(scope.root), timeline, priorHandover, maxBytes: SUPERVISOR_HANDOFF_MAX_BYTES, omitKickoffDuplicates: true });
      mkdirSync(dirname(scope.handoffPath), { recursive: true });
      writeFileSync(scope.handoffPath, data.text);
      save(slug, data); update(slug, { state: 'creating-successor', handover: source });
    }
    const agents = await live();
    let successorProvider = agents.find(a => a.id === data.successorId)?.provider;
    if (!data.successorId) {
      const rawLane = laneValue(current.toLane);
      const lane = normalizeLaneWithProviders(rawLane, await providerCatalogForLane(deps.daemon(), rawLane));
      const parsed = parseLane(lane) ?? current.toLane;
      const config = { provider: `${parsed.provider}/${parsed.model}`, ...(parsed.thinking ? { thinkingOptionId: parsed.thinking } : {}) };
      try {
        const labels: Record<string, string> = {
          seat: 'supervisor',
          project: scope.projectSlug,
          ...(scope.product !== undefined ? { product: scope.product.slug } : {}),
          ...(data.toAccountSlot !== undefined && data.toAccountSlot !== '' ? { factoryAccountSlot: data.toAccountSlot } : {}),
        };
        const input = { config, title: 'Supervisor', labels };
        const handle = scope.workspaceId && deps.daemon().workspaces
          ? await deps.daemon().workspaces!.ref(scope.workspaceId).agents.create(input)
          : await deps.daemon().agents.create({ ...input, cwd: scope.root });
        data.successorId = handle.id; save(slug, data);
        successorProvider = config.provider;
        deps.log(`Supervisor handoff: created ${handle.id} on ${lane}`);
      } catch (error) { update(slug, { state: 'failed', failure: String(error) }); return; }
    }
    if (scope.product !== undefined) {
      const latestProduct = readProductRegistration(deps.stateDir, scope.product.slug) ?? scope.product;
      const writtenProduct = writeProductRegistration(deps.stateDir, {
        ...latestProduct,
        supervisor: data.successorId,
        updatedAt: new Date().toISOString(),
      });
      clearProductMemberSupervisors(deps.stateDir, writtenProduct, { onLog: deps.log });
      clearRevivableSeat(deps.stateDir, { seatKind: 'product-supervisor', productSlug: scope.product.slug });
    } else {
      writeNormalizedProjectRegistration(
        deps.stateDir,
        scope.projectSlug,
        { root: scope.root, supervisor: data.successorId },
        { onLog: deps.log },
      );
      clearRevivableSeat(deps.stateDir, { seatKind: 'supervisor', projectSlug: scope.projectSlug });
    }
    if (!data.kickoffDelivered) {
      const mailboxPath = scope.mailboxPath;
      let mail = readLeadMailbox(mailboxPath);
      // The outgoing seat's unacknowledged turn belongs to its successor too.
      if (mail.supervisorInFlight?.toAgentId === data.outgoingId) {
        const batch = mail.supervisorInFlight;
        requeueLeadMail(mailboxPath, { to: 'supervisor', deliveryId: batch.deliveryId, mailIds: batch.items.map(i => i.mailId), reason: 'supervisor-handoff' });
        mail = readLeadMailbox(mailboxPath);
      }
      const lanes = loadLanes(deps.stateDir, scope.projectSlug);
      const normalizedLanes = lanes.ok ? await normalizeLanesWithDaemon(deps.daemon(), lanes.lanes) : undefined;
      const lead = agents.find(a => a.id === scope.lead);
      const supervisorCap = resolveEffectiveSupervisorStoreReleaseCapability(deps.stateDir, scope.projectSlug, scope.root);
      const includeDynamicStoreReleaseContract =
        isPiSeat(successorProvider ?? laneValue(current.toLane), 'supervisor', deps.stateDir, scope.projectSlug) &&
        supervisorCap.supervisorTier === 'full';
      const productTopology = scope.product !== undefined ? buildKickoffProductTopology(deps.stateDir, scope.product.slug) : undefined;
      data.kickoff ??= `${buildSeatKickoffPacket({ role: 'supervisor', projectSlug: scope.projectSlug, projectRoot: scope.root, ledgerEvents: evidence.events, ...(normalizedLanes !== undefined ? { lanes: normalizedLanes } : {}), stateDir: deps.stateDir, omitSystemPromptDuplicates: true, ...(includeDynamicStoreReleaseContract ? { includeDynamicStoreReleaseContract: true } : {}), ...(productTopology !== undefined ? { productTopology } : {}) })}\n\n# Supervisor handover\n${data.text}\n\nLive Lead: ${lead?.id ?? '(none)'}\nOpen Tasks:\n${evidence.tasks || '(none)'}\nHeld reports: ${mail.supervisorQueued.length}`;
      save(slug, data);
      // Send before marking any report delivered. A failed send keeps this exact kickoff durable.
      await deps.daemon().agents.ref(data.successorId).send(supervisorIndex(deps.stateDir,scope.projectSlug,scope.product) + data.kickoff + (mail.supervisorQueued.length ? `\n\n${deps.renderMail(mail.supervisorQueued)}` : ''));
      deps.markKickoffSent(data.successorId);
      if (mail.supervisorQueued.length) deliverLeadMail(mailboxPath, { to: 'supervisor', mailIds: mail.supervisorQueued.map(i => i.mailId), toAgentId: data.successorId });
      data.kickoffDelivered = true; save(slug, data);
    }
    const outgoing = agents.find(a => a.id === data.outgoingId);
    if (outgoing) {
      if (!data.noticeSent) {
        try { await deps.daemon().agents.ref(outgoing.id).send(`Your successor is Supervisor ${data.successorId}; this chat is released.`); } catch { /* an errored seat may reject the notice */ }
        data.noticeSent = true; save(slug, data);
      }
      await deps.retire(scope.projectSlug, outgoing, scope.product?.slug);
    }
    update(slug, { state: 'done', failure: undefined });
  };
  const arm = (slug: string, ms: number) => {
    clearTimer(slug);
    const key = timerKey(slug);
    const timer = setTimeout(() => {
      timers.delete(key);
      void runOnScopeLane(slug, () => complete(slug)).catch(error => deps.log(`Supervisor handoff resume failed: ${String(error)}`));
    }, Math.max(0, ms));
    timer.unref?.();
    timers.set(key, timer);
  };
  const pump = async (slug: string) => {
    const scope = resolveScope(slug);
    if (scope?.product !== undefined) {
      clearProductMemberSupervisors(deps.stateDir, scope.product, { onLog: deps.log });
    } else if (scope !== undefined) {
      selfHealProjectSupervisorIfStale(deps.stateDir, scope.projectSlug, { onLog: deps.log });
    }
    if (!active(slug) || progress(slug)?.state === 'failed') return;
    const data = episode(slug); if (!data) return;
    if (data.text) { await complete(slug); return; }
    const remaining = deps.timeoutMs - (Date.now() - Date.parse(data.requestedAt));
    if (remaining <= 0 || !(await live()).some(a => a.id === data.outgoingId && a.status !== 'error')) await complete(slug);
    else if (!timers.has(timerKey(slug))) arm(slug, remaining);
  };
  return {
    active, pump,
    stop() { for (const timer of timers.values()) clearTimeout(timer); timers.clear(); },
    reset(slug: string) {
      clearTimer(slug);
      writeHandoffProgress(deps.stateDir, progressKeyFor(slug), null, 'supervisor');
      rmSync(extractionPathFor(slug), { force: true });
      rmSync(handoffPathFor(slug), { force: true });
    },
    async turnEnded(slug: string, id: string, text: string | null, outcome: 'completed' | 'failed' | 'canceled', turnId: string | null = null) {
      if (!active(slug) || episode(slug)?.outgoingId !== id || progress(slug)?.state !== 'handing-over') return false;
      const data = episode(slug)!;
      // Default SDK send cancels a running Owner turn before starting extraction.
      // Consume that one lifecycle event; a later canceled extraction still falls back.
      if (data.interruptedOwnerTurn && outcome === 'canceled') {
        save(slug, { ...data, interruptedOwnerTurn: false });
        return true;
      }
      await complete(slug, outcome === 'completed' ? text : undefined, outcome === 'completed', turnId); return true;
    },
    async request(input: HandoffRequest): Promise<HandoffReply> {
      if (input.action === 'handover') return { ok: true, progress: progress(input.slug), text: textOnDisk(input.slug), source: progress(input.slug)?.handover ?? (textOnDisk(input.slug).startsWith('# Plugin-built') ? 'substitute' : 'extracted') };
      const scope = resolveScope(input.slug);
      if (!scope) return { ok: false, code: 'unknown-project', error: 'Project not registered' };
      if (scope.product !== undefined) {
        clearProductMemberSupervisors(deps.stateDir, scope.product, { onLog: deps.log });
      } else {
        selfHealProjectSupervisorIfStale(deps.stateDir, scope.projectSlug, { onLog: deps.log });
      }
      const slug = scope.product !== undefined ? scope.product.slug : scope.projectSlug;
      const current = progress(slug);
      if (input.action === 'cancel') {
        if (!current || current.state === 'done') return { ok: false, code: 'handoff-not-active', error: 'There is no Supervisor handoff to cancel' };
        const data = episode(slug);
        // A successor id means the successor exists (and may hold held reports): past the point of no return.
        if (data?.successorId) return { ok: false, code: 'handoff-past-cancel', error: 'The successor Supervisor was already created; the handoff cannot be canceled' };
        // The outgoing seat is only retired after the successor is created and kicked off, so it is still ours to hand back.
        clearTimer(slug);
        const outgoingId = data?.outgoingId ?? scope.supervisor;
        if (current.reason === 'provider-change') saveLanes(deps.stateDir, { supervisor: laneValue(current.fromLane) }, scope.projectSlug);
        writeHandoffProgress(deps.stateDir, progressKeyFor(slug), null, 'supervisor');
        rmSync(extractionPathFor(slug), { force: true });
        if (data?.text) rmSync(handoffPathFor(slug), { force: true });
        if (outgoingId) { try { await deps.daemon().agents.ref(outgoingId).send('Handoff canceled by the Owner — keep working in this chat.'); } catch { /* an errored or archived seat may reject the note */ } }
        return { ok: true, progress: null };
      }
      if (input.action === 'retry') {
        if (current?.state !== 'failed') return { ok: false, code: 'handoff-not-failed', error: 'Only a failed handoff can be retried' };
        update(slug, { state: 'creating-successor', failure: undefined }); await complete(slug); return { ok: true, progress: progress(slug) };
      }
      if (active(slug)) {
        if (input.action === 'replaceNow' && current && ['handing-over', 'substitute', 'creating-successor', 'failed'].includes(current.state)) { await complete(slug); return { ok: true, progress: progress(slug) }; }
        return { ok: false, code: 'handoff-in-progress', error: 'A Supervisor handoff is already active' };
      }
      const lanes = loadLanes(deps.stateDir, scope.projectSlug); if (!lanes.ok) return { ok: false, code: 'lanes-unreadable', error: lanes.reason };
      const outgoing = (await live()).find(a => a.id === scope.supervisor);
      if (!outgoing && !scope.supervisor) return { ok: false, code: 'no-supervisor', error: 'Start a Supervisor before handing it off' };
      const now = new Date().toISOString(); const data: Episode = { outgoingId: scope.supervisor!, requestedAt: now, interruptedOwnerTurn: outgoing?.status === 'running' || outgoing?.status === 'initializing', ...(input.toAccountSlot ? { toAccountSlot: input.toAccountSlot } : {}) };
      save(slug, data);
      const fromRef = laneRef(input.fromLane ?? lanes.lanes.supervisor);
      const toRef = laneRef(input.toLane ?? lanes.lanes.supervisor);
      if (input.toAccountSlot) toRef.accountSlot = input.toAccountSlot;
      writeHandoffProgress(deps.stateDir, progressKeyFor(slug), { seat: 'supervisor', reason: input.reason ?? 'owner', state: 'handing-over', fromLane: fromRef, toLane: toRef, startedAt: now, updatedAt: now });
      if (input.action === 'replaceNow' || !outgoing || outgoing.status === 'error') await complete(slug);
      else {
        arm(slug, deps.timeoutMs);
        try {
          await deps.daemon().agents.ref(outgoing.id).send(renderSupervisorHandoffExtractionPrompt());
        }
        catch { await complete(slug); }
      }
      return { ok: true, progress: progress(slug) };
    },
  };
}
