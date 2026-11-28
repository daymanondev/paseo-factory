/** Supervisor continuity; called only on the Lead mailbox's serialized Project lane. */
import { z } from 'zod';
import { readFileSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { atomicJson, readOptionalJson } from './core/json-store.ts';
import { loadLanes, normalizeLaneWithProviders, parseLane, saveLanes } from './core/lanes.ts';
import { normalizeLanesWithDaemon, providerCatalogForLane } from './spool.ts';
import { projectStateDir, projectNotebookPath, readProjectRegistration, writeProjectRegistration } from './core/project.ts';
import { readLeadMailbox, requeueLeadMail, deliverLeadMail } from './core/mailbox.ts';
import { buildSeatKickoffPacket } from './core/preflight.ts';
import { isPiSeat } from './roles.ts';
import {
  capHandoffText,
  EXTRACTION_SUPERVISOR_CLAUSES,
  normalizeHandoffPaths,
  renderExtractionTaggingParagraph,
  validHandoffText,
} from './handoff-text.ts';
import { laneRef, laneValue, readHandoffProgress, writeHandoffProgress } from './handoff-progress.ts';
import { buildSubstituteHandover, extractCleanTimelineText, readHandoverGit, readNotebook } from './substitute-handover.ts';
import type { HandoffProgress, HandoffRequest, HandoffReply } from '../shared/handoff.ts';
import type { SurfaceAgentSnapshot, SurfaceDaemonApi } from './surface-rpc.ts';
import type { LeadMailItem } from './core/mailbox.ts';
import { refetchTurnTimeline } from './turn-timeline.ts';

export const SUPERVISOR_HANDOFF_MAX_BYTES = 4 * 1024;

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
const EpisodeSchema = z.object({ outgoingId: z.string(), requestedAt: z.string(), interruptedOwnerTurn: z.boolean().optional(), successorId: z.string().optional(), text: z.string().optional(), kickoff: z.string().optional(), kickoffDelivered: z.boolean().optional(), noticeSent: z.boolean().optional() });
type Episode = z.infer<typeof EpisodeSchema>;
export function createSupervisorHandoffRuntime(deps: {
  stateDir: string; daemon(): SurfaceDaemonApi; timeoutMs: number;
  onLane<T>(slug: string, job: () => Promise<T>): Promise<T>;
  evidence(slug: string): { digest: string; tasks: string; events: Parameters<typeof buildSeatKickoffPacket>[0]['ledgerEvents'] };
  renderMail(items: readonly LeadMailItem[]): string;
  markKickoffSent(id: string): void;
  retire(slug: string, agent: SurfaceAgentSnapshot): Promise<void>;
  log(message: string): void;
}) {
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const path = (slug: string, name: string) => join(projectStateDir(deps.stateDir, slug), name);
  const progress = (slug: string) => readHandoffProgress(deps.stateDir, slug, 'supervisor');
  const episode = (slug: string): Episode | undefined => { const parsed = EpisodeSchema.safeParse(readOptionalJson(path(slug, 'supervisor-handoff-extraction.json'))); return parsed.success ? parsed.data : undefined; };
  const save = (slug: string, value: Episode) => atomicJson(path(slug, 'supervisor-handoff-extraction.json'), value);
  const update = (slug: string, patch: Partial<HandoffProgress>) => {
    const current = progress(slug); if (current) writeHandoffProgress(deps.stateDir, slug, { ...current, ...patch, updatedAt: new Date().toISOString() });
  };
  const active = (slug: string) => { const current = progress(slug); return current !== null && current.state !== 'done'; };
  const clearTimer = (slug: string) => { clearTimeout(timers.get(slug)); timers.delete(slug); };
  const live = async () => (await deps.daemon().agents.list({ filter: { includeArchived: false, includeBackground: true } })).entries.map(e => e.agent).filter(a => !a.archivedAt);
  const textOnDisk = (slug: string) => { try { return readFileSync(path(slug, 'supervisor-handoff.md'), 'utf8'); } catch { return ''; } };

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
    const reg = readProjectRegistration(deps.stateDir, slug); const current = progress(slug); const data = episode(slug);
    if (!reg || !current || !data) return;
    clearTimer(slug);
    const evidence = deps.evidence(slug);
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
        ? extractCleanTimelineText(tail ?? await timelineTail(data.outgoingId, turnId)) || '(outgoing Supervisor unavailable)'
        : '';
      if (source === 'substitute') update(slug, { state: 'substitute' });
      data.text = source === 'extracted' ? capHandoffText(normalizeHandoffPaths(extracted!, [reg.root]), SUPERVISOR_HANDOFF_MAX_BYTES) : buildSubstituteHandover({ ...evidence, notebook: readNotebook(projectNotebookPath(deps.stateDir, slug)), git: readHandoverGit(reg.root), timeline, maxBytes: SUPERVISOR_HANDOFF_MAX_BYTES, omitKickoffDuplicates: true });
      writeFileSync(path(slug, 'supervisor-handoff.md'), data.text);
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
        const input = { config, title: 'Supervisor', labels: { seat: 'supervisor', project: slug } };
        const handle = reg.workspaceId && deps.daemon().workspaces
          ? await deps.daemon().workspaces!.ref(reg.workspaceId).agents.create(input)
          : await deps.daemon().agents.create({ ...input, cwd: reg.root });
        data.successorId = handle.id; save(slug, data);
        successorProvider = config.provider;
        deps.log(`Supervisor handoff: created ${handle.id} on ${lane}`);
      } catch (error) { update(slug, { state: 'failed', failure: String(error) }); return; }
    }
    writeProjectRegistration(deps.stateDir, slug, { root: reg.root, supervisor: data.successorId });
    if (!data.kickoffDelivered) {
      const mailboxPath = path(slug, 'mailbox.jsonl');
      let mail = readLeadMailbox(mailboxPath);
      // The outgoing seat's unacknowledged turn belongs to its successor too.
      if (mail.supervisorInFlight?.toAgentId === data.outgoingId) {
        const batch = mail.supervisorInFlight;
        requeueLeadMail(mailboxPath, { to: 'supervisor', deliveryId: batch.deliveryId, mailIds: batch.items.map(i => i.mailId), reason: 'supervisor-handoff' });
        mail = readLeadMailbox(mailboxPath);
      }
      const lanes = loadLanes(deps.stateDir, slug);
      const normalizedLanes = lanes.ok ? await normalizeLanesWithDaemon(deps.daemon(), lanes.lanes) : undefined;
      const lead = agents.find(a => a.id === reg.lead);
      const includeDynamicStoreReleaseContract = isPiSeat(successorProvider ?? laneValue(current.toLane), 'supervisor', deps.stateDir, slug);
      data.kickoff ??= `${buildSeatKickoffPacket({ role: 'supervisor', projectSlug: slug, projectRoot: reg.root, ledgerEvents: evidence.events, ...(normalizedLanes !== undefined ? { lanes: normalizedLanes } : {}), stateDir: deps.stateDir, omitSystemPromptDuplicates: true, ...(includeDynamicStoreReleaseContract ? { includeDynamicStoreReleaseContract: true } : {}) })}\n\n# Supervisor handover\n${data.text}\n\nLive Lead: ${lead?.id ?? '(none)'}\nOpen Tasks:\n${evidence.tasks || '(none)'}\nHeld reports: ${mail.supervisorQueued.length}`;
      save(slug, data);
      // Send before marking any report delivered. A failed send keeps this exact kickoff durable.
      await deps.daemon().agents.ref(data.successorId).send(data.kickoff + (mail.supervisorQueued.length ? `\n\n${deps.renderMail(mail.supervisorQueued)}` : ''));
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
      await deps.retire(slug, outgoing);
    }
    update(slug, { state: 'done', failure: undefined });
  };
  const arm = (slug: string, ms: number) => {
    clearTimer(slug); const timer = setTimeout(() => { timers.delete(slug); void deps.onLane(slug, () => complete(slug)).catch(error => deps.log(`Supervisor handoff resume failed: ${String(error)}`)); }, Math.max(0, ms)); timer.unref?.(); timers.set(slug, timer);
  };
  const pump = async (slug: string) => {
    if (!active(slug) || progress(slug)?.state === 'failed') return;
    const data = episode(slug); if (!data) return;
    if (data.text) { await complete(slug); return; }
    const remaining = deps.timeoutMs - (Date.now() - Date.parse(data.requestedAt));
    if (remaining <= 0 || !(await live()).some(a => a.id === data.outgoingId && a.status !== 'error')) await complete(slug);
    else if (!timers.has(slug)) arm(slug, remaining);
  };
  return {
    active, pump,
    stop() { for (const timer of timers.values()) clearTimeout(timer); timers.clear(); },
    reset(slug: string) { clearTimer(slug); writeHandoffProgress(deps.stateDir, slug, null, 'supervisor'); rmSync(path(slug, 'supervisor-handoff-extraction.json'), { force: true }); rmSync(path(slug, 'supervisor-handoff.md'), { force: true }); },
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
      const slug = input.slug; const reg = readProjectRegistration(deps.stateDir, slug); if (!reg) return { ok: false, code: 'unknown-project', error: 'Project not registered' };
      const current = progress(slug);
      if (input.action === 'cancel') {
        if (!current || current.state === 'done') return { ok: false, code: 'handoff-not-active', error: 'There is no Supervisor handoff to cancel' };
        const data = episode(slug);
        // A successor id means the successor exists (and may hold held reports): past the point of no return.
        if (data?.successorId) return { ok: false, code: 'handoff-past-cancel', error: 'The successor Supervisor was already created; the handoff cannot be canceled' };
        // The outgoing seat is only retired after the successor is created and kicked off, so it is still ours to hand back.
        clearTimer(slug);
        const outgoingId = data?.outgoingId ?? reg.supervisor;
        if (current.reason === 'provider-change') saveLanes(deps.stateDir, { supervisor: laneValue(current.fromLane) }, slug);
        writeHandoffProgress(deps.stateDir, slug, null, 'supervisor');
        rmSync(path(slug, 'supervisor-handoff-extraction.json'), { force: true });
        if (data?.text) rmSync(path(slug, 'supervisor-handoff.md'), { force: true });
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
      const lanes = loadLanes(deps.stateDir, slug); if (!lanes.ok) return { ok: false, code: 'lanes-unreadable', error: lanes.reason };
      const outgoing = (await live()).find(a => a.id === reg.supervisor);
      if (!outgoing && !reg.supervisor) return { ok: false, code: 'no-supervisor', error: 'Start a Supervisor before handing it off' };
      const now = new Date().toISOString(); const data: Episode = { outgoingId: reg.supervisor!, requestedAt: now, interruptedOwnerTurn: outgoing?.status === 'running' || outgoing?.status === 'initializing' };
      save(slug, data);
      writeHandoffProgress(deps.stateDir, slug, { seat: 'supervisor', reason: input.reason ?? 'owner', state: 'handing-over', fromLane: laneRef(input.fromLane ?? lanes.lanes.supervisor), toLane: laneRef(input.toLane ?? lanes.lanes.supervisor), startedAt: now, updatedAt: now });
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
