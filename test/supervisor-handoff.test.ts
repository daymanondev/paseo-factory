import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createFactory } from '../plugin/server/core/factory.ts';
import { createSurfaceHandlers, type SurfaceAgentSnapshot, type SurfaceDaemonApi } from '../plugin/server/surface-rpc.ts';
import { createLeadMailRuntime } from '../plugin/server/lead-mailbox.ts';
import { resolveProject, projectStateDir, writeProjectRegistration, readProjectRegistration } from '../plugin/server/core/project.ts';
import { readLeadMailbox } from '../plugin/server/core/mailbox.ts';
import { loadLanes, saveLanes } from '../plugin/server/core/lanes.ts';
import { SUPERVISOR_HANDOFF_MARK_TOKENS, LEAD_ROTATE_TOKENS, PEER_CONTEXT_MARK_TOKENS, handoffMarkTokens } from '../plugin/server/handoff-limits.ts';
import { readHandoffProgress } from '../plugin/server/handoff-progress.ts';
import { disposeDir, gitCommitAll, makeTempDir } from './helpers.ts';

function fixture(t: TestContext, options: { parented?: boolean; backgroundLead?: boolean; timeout?: number } = {}) {
  const dir = makeTempDir(); disposeDir(t, dir);
  const root = join(dir, 'repo'); mkdirSync(root); writeFileSync(join(root, 'README.md'), 'hello\n'); gitCommitAll(root);
  const project = resolveProject(root); assert.ok(project.ok);
  const stateDir = join(dir, 'state'); const factory = createFactory({ stateDir });
  saveLanes(stateDir, { supervisor: 'pi/zai/glm-5.3', lead: 'pi/zai/glm-5.3' });
  writeProjectRegistration(stateDir, project.slug, { root: project.root, supervisor: 'old', lead: 'lead', workspaceId: 'workspace' });
  const agents: SurfaceAgentSnapshot[] = ['old', 'lead'].map(id => ({ id, provider: 'pi/zai/glm-5.3', title: id, status: 'idle', model: 'zai/glm-5.3', labels: { seat: id === 'old' ? 'supervisor' : 'lead', project: project.slug }, archivedAt: null, requiresAttention: false, attentionReason: null, updatedAt: new Date().toISOString(), cwd: project.root, workspaceId: 'workspace', ...(id === 'lead' && options.parented ? { parentAgentId: 'old' } : {}) }));
  const sent: { id: string; text: string }[] = []; const archived: string[] = []; const stopped: string[] = []; const created: { provider: string }[] = [];
  let failCreate = false; let failSend = false;
  const daemon: SurfaceDaemonApi = {
    agents: {
      list: async input => ({ entries: agents.filter(a => !a.archivedAt && (!options.backgroundLead || a.id !== "lead" || input?.filter?.includeBackground === true)).map(agent => ({ agent })) }),
      create: async input => { if (failCreate) throw new Error('provider unavailable'); const id = `successor-${created.length + 1}`; created.push(input.config); agents.push({ ...agents[0]!, id, provider: input.config.provider, labels: input.labels ?? {}, archivedAt: null }); return { id }; },
      ref: id => ({ send: async text => { if (failSend && id.startsWith('successor')) throw new Error('send unavailable'); sent.push({ id, text }); }, archive: async () => { archived.push(id); agents.find(a => a.id === id)!.archivedAt = new Date().toISOString(); return { archivedAt: new Date().toISOString() }; }, timeline: { refetch: async () => ({ entries: [] }) } }),
    },
    providers: { listAvailable: async () => ({ providers: [{ provider: 'pi', available: true }, { provider: 'claude', available: true }] }), listModels: async () => ({ models: [] }) },
  };
  const surface = createSurfaceHandlers({ factory, stateDir, home: dir, daemon, handoff: input => runtime.handoff(input), stopAgent: async id => { stopped.push(id); return { ok: true }; } });
  const makeRuntime = () => createLeadMailRuntime({ factory, stateDir, daemon, home: dir, ensureLead: input => surface.leadEnsure(input), retireLead: input => surface.leadRotate(input), ownerHandoffTimeoutMs: options.timeout ?? 10000, stopAgent: async id => { stopped.push(id); return { ok: true }; } });
  let runtime = makeRuntime();
  t.after(() => runtime.stop());
  return { ...project, stateDir, surface, get runtime() { return runtime; }, restart() { runtime.stop(); runtime = makeRuntime(); runtime.startupRecovery(); }, sent, archived, stopped, created, agents, factory, daemon, mailbox: () => readLeadMailbox(join(projectStateDir(stateDir, project.slug), 'mailbox.jsonl')), failCreate: (value: boolean) => { failCreate = value; }, failSend: (value: boolean) => { failSend = value; } };
}

test('Supervisor provider handoff carries Owner goals and held reports into its successor while the Lead keeps working', async t => {
  const f = fixture(t);
  const changed = await f.surface.lanesSet({ projectRoot: f.root, lane: 'supervisor', value: 'claude/opus-4-8' }); assert.equal(changed.ok, true);
  assert.equal(f.created.length, 0);
  assert.match(f.sent[0]?.text ?? '', /1\. Owner Goals & Active Constraints[\s\S]*2\. Open Questions & Pending Confirmations[\s\S]*3\. Decisions Taken[\s\S]*4\. Active Seat & Verification State[\s\S]*5\. Next Action \/ Resume Cue/i);
  const report = await f.runtime.reportSupervisor({ id: 'report', kind: 'supervisor_report', project: f.slug, message: 'Wave is ready' }); assert.equal(report.ok, true);
  assert.equal(f.mailbox().supervisorQueued.length, 1);
  await f.runtime.onLeadTurnEnded({ agentId: 'old', outcome: { kind: 'completed' }, timeline: [{ type: 'assistant_message', text: '1. Owner Goals & Active Constraints\nShip safely\n2. Open Questions & Pending Confirmations\nNone\n3. Decisions Taken\nUse new lane' }] });
  assert.equal(f.created[0]?.provider, 'claude/opus-4-8');
  const kickoff = f.sent.find(s => s.id === 'successor-1')!.text;
  assert.match(kickoff, /seat kickoff packet/); assert.match(kickoff, /Ship safely/); assert.match(kickoff, /live Lead: lead/i); assert.match(kickoff, /Held reports: 1/); assert.match(kickoff, /Wave is ready/);
  assert.ok(kickoff.indexOf('Ship safely') < kickoff.indexOf('Wave is ready'));
  assert.deepEqual(f.archived, ['old']); assert.deepEqual(f.stopped, ['old']); assert.equal(f.sent.some(s => s.id === 'lead'), false);
  assert.equal(f.mailbox().supervisorInFlight?.toAgentId, 'successor-1');
  assert.equal(readProjectRegistration(f.stateDir, f.slug)?.supervisor, 'successor-1');
  assert.match(readFileSync(join(projectStateDir(f.stateDir, f.slug), 'supervisor-handoff.md'), 'utf8'), /Ship safely/);
});

test('legacy Supervisor revoke RPC starts a continuity handoff instead of retiring the chat', async t => {
  const f = fixture(t);
  const { registerSurfaceRpc } = await import('../plugin/server/surface-rpc.ts');
  let revoke: ((input: { projectRoot: string }, context: unknown) => Promise<unknown>) | undefined;
  registerSurfaceRpc({ handle: (rpc: { name: string }, handler: typeof revoke) => { if (rpc.name === 'factory.supervisor.revoke') revoke = handler; } } as never, f.surface);
  assert.ok(revoke); await revoke({ projectRoot: f.root }, {});
  assert.deepEqual(f.archived, []);
  assert.match(f.sent[0]?.text ?? '', /Owner Goals & Active Constraints/);
});

test('Supervisor near its mark raises a Hand off now suggestion without creating a successor', async t => {
  const f = fixture(t);
  f.agents[0]!.lastUsage = { contextWindowUsedTokens: 102400, contextWindowMaxTokens: 128000 };
  await f.runtime.pumpAll();
  const snapshot = await f.surface.snapshot({ projectRoot: f.root }); assert.ok(snapshot.ok);
  const suggestion = snapshot.view.panel?.needsYou.find(item => item.kind === 'supervisor-near-mark');
  assert.ok(suggestion); assert.equal(suggestion.action.kind, 'handoff-supervisor'); assert.equal(suggestion.action.label, 'Hand off now');
  assert.equal(f.created.length, 0); assert.deepEqual(f.archived, []);
});

test('Supervisor ensure cannot bypass an in-flight provider handoff', async t => {
  const f = fixture(t);
  await f.surface.lanesSet({ projectRoot: f.root, lane: 'supervisor', value: 'claude/opus-4-8' });
  const ensured = await f.surface.supervisorEnsure({ projectRoot: f.root });
  assert.equal(ensured.ok, false); assert.deepEqual(f.archived, []); assert.equal(f.created.length, 0);
});

test('Replace now uses a bounded substitute and releases a Supervisor with a parented live Lead', async t => {
  const f = fixture(t, { parented: true, backgroundLead: true });
  const started = await f.surface.handoff({ projectRoot: f.root, seat: 'supervisor' }, 'start'); assert.ok(started.ok); assert.equal(started.progress?.state, 'handing-over');
  const replaced = await f.surface.handoff({ projectRoot: f.root, seat: 'supervisor' }, 'replaceNow'); assert.ok(replaced.ok); assert.equal(replaced.progress?.state, 'done'); assert.equal(replaced.progress?.handover, 'substitute');
  const handover = await f.surface.handoff({ projectRoot: f.root, seat: 'supervisor' }, 'handover'); assert.ok(handover.ok); assert.equal(handover.source, 'substitute');
  assert.ok(Buffer.byteLength(handover.text!) <= 4096);
  for (const section of ['Plugin-built handover', 'Dirty worktree delta', 'Open Tasks', 'Recent timeline']) assert.ok(handover.text!.includes(section));
  for (const dup of ['## Ledger digest', '## Project notebook', '## Git state']) assert.equal(handover.text!.includes(dup), false);
  assert.deepEqual(f.archived, []); assert.deepEqual(f.stopped, []); assert.equal(f.sent.some(s => s.id === 'lead'), false);
  assert.equal(readProjectRegistration(f.stateDir, f.slug)?.releasedSupervisors?.[0]?.waitingOnLead, 'lead');
  assert.match(f.sent.find(s => s.id === 'old' && /successor-1/.test(s.text))?.text ?? '', /successor-1/);
});

test('successor creation failure holds queued and unacknowledged reports until Try again succeeds with the stored handover', async t => {
  const f = fixture(t);
  await f.runtime.reportSupervisor({ id: 'first', kind: 'supervisor_report', project: f.slug, message: 'Unacknowledged report' });
  assert.equal(f.mailbox().supervisorInFlight?.toAgentId, 'old');
  f.failCreate(true);
  const failed = await f.surface.handoff({ projectRoot: f.root, seat: 'supervisor' }, 'replaceNow'); assert.ok(failed.ok); assert.equal(failed.progress?.state, 'failed');
  await f.runtime.reportSupervisor({ id: 'second', kind: 'supervisor_report', project: f.slug, message: 'Held after create failure' });
  assert.equal(f.created.length, 0); assert.deepEqual(f.archived, []);
  const before = await f.surface.handoff({ projectRoot: f.root, seat: 'supervisor' }, 'handover'); assert.ok(before.ok);
  f.failCreate(false);
  const retry = await f.surface.handoff({ projectRoot: f.root, seat: 'supervisor' }, 'retry'); assert.ok(retry.ok); assert.equal(retry.progress?.state, 'done');
  const kickoff = f.sent.find(s => s.id === 'successor-1')!.text;
  assert.ok(kickoff.includes(before.text!)); assert.match(kickoff, /Held reports: 2/); assert.match(kickoff, /Unacknowledged report/); assert.match(kickoff, /Held after create failure/);
  assert.equal(f.mailbox().supervisorInFlight?.items.length, 2); assert.equal(f.mailbox().supervisorQueued.length, 0); assert.equal(f.sent.some(s => s.id === 'lead'), false);
});

test('no extraction reply falls back once within the Owner window', async t => {
  const f = fixture(t, { timeout: 20 });
  const started = await f.surface.handoff({ projectRoot: f.root, seat: 'supervisor' }, 'start'); assert.ok(started.ok); assert.equal(started.progress?.state, 'handing-over');
  const deadline = Date.now() + 2000;
  while (!f.created.length && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(f.created.length, 1);
  const handover = await f.surface.handoff({ projectRoot: f.root, seat: 'supervisor' }, 'handover'); assert.ok(handover.ok); assert.equal(handover.progress?.state, 'done'); assert.equal(handover.source, 'substitute');
  assert.equal(f.sent.filter(s => s.id === 'old' && /reply first/.test(s.text)).length, 1);
});

test('a failed successor kickoff survives restart and resumes with the same successor and held reports', async t => {
  const f = fixture(t);
  await f.surface.handoff({ projectRoot: f.root, seat: 'supervisor' }, 'start');
  await f.runtime.reportSupervisor({ id: 'held', kind: 'supervisor_report', project: f.slug, message: 'Retain this report' });
  f.failSend(true);
  await f.runtime.onLeadTurnEnded({ agentId: 'old', outcome: { kind: 'completed' }, timeline: [{ type: 'assistant_message', text: '1. Owner Goals & Active Constraints\nResume the same work\n2. Open Questions & Pending Confirmations\nNone\n3. Decisions Taken\nKeep the Lead' }] });
  assert.equal(f.created.length, 1); assert.equal(f.sent.some(s => s.id === 'successor-1'), false); assert.equal(f.mailbox().supervisorQueued.length, 1);
  f.restart(); f.failSend(false); await f.runtime.pumpProjectSupervisor(f.slug);
  assert.equal(f.created.length, 1); assert.equal(f.sent.filter(s => s.id === 'successor-1').length, 1);
  assert.match(f.sent.find(s => s.id === 'successor-1')!.text, /Resume the same work[\s\S]*Retain this report/);
  assert.equal(f.mailbox().supervisorInFlight?.toAgentId, 'successor-1'); assert.deepEqual(f.archived, ['old']);
});

test('Supervisor ensure never drops an errored chat history to create a replacement', async t => {
  const f = fixture(t); f.agents[0]!.status = 'error';
  const reply = await f.surface.supervisorEnsure({ projectRoot: f.root });
  assert.equal(reply.ok, false); assert.deepEqual(f.archived, []); assert.equal(f.created.length, 0);
});

test('Lead ensure cannot bypass handoff for an errored standing seat', async t => {
  const f = fixture(t); f.agents.find(agent => agent.id === 'lead')!.status = 'error';
  const reply = await f.surface.leadEnsure({ projectRoot: f.root });
  assert.equal(reply.ok, false); assert.deepEqual(f.archived, []); assert.equal(f.created.length, 0);
});

test('Replace now recovers a failed Supervisor successor through the public handoff door', async t => {
  const f = fixture(t);
  f.failCreate(true);
  const failed = await f.surface.handoff({ projectRoot: f.root, seat: 'supervisor' }, 'replaceNow');
  assert.ok(failed.ok); assert.equal(failed.progress?.state, 'failed');
  const before = await f.surface.handoff({ projectRoot: f.root, seat: 'supervisor' }, 'handover');
  assert.ok(before.ok);
  f.failCreate(false);
  const replaced = await f.surface.handoff({ projectRoot: f.root, seat: 'supervisor' }, 'replaceNow');
  assert.ok(replaced.ok); assert.equal(replaced.progress?.state, 'done');
  assert.equal(f.created.length, 1);
  assert.ok(f.sent.find(s => s.id === 'successor-1')?.text.includes(before.text!));
});

test('panel exposes recovery actions on failed handoffs independently of live seat rows', async t => {
  const f = fixture(t);
  f.failCreate(true);
  await f.surface.handoff({ projectRoot: f.root, seat: 'supervisor' }, 'replaceNow');
  f.agents[0]!.archivedAt = new Date().toISOString();
  const snapshot = await f.surface.snapshot({ projectRoot: f.root });
  assert.ok(snapshot.ok);
  assert.deepEqual(snapshot.view.panel?.handoffs[0]?.allowedActions, ['replace-now', 'retry', 'cancel', 'view-handover']);
});


test('running Supervisor ignores the interrupted Owner turn and hands over only after its extraction reply', async t => {
  const f = fixture(t);
  f.agents[0]!.status = 'running';
  const started = await f.surface.handoff({ projectRoot: f.root, seat: 'supervisor' }, 'start');
  assert.ok(started.ok); assert.equal(started.progress?.state, 'handing-over');
  // SDK default send interrupts the previous Owner turn before the extraction turn ends.
  await f.runtime.onLeadTurnEnded({ agentId: 'old', outcome: { kind: 'canceled' }, timeline: [] });
  const waiting = await f.surface.handoff({ projectRoot: f.root, seat: 'supervisor' }, 'handover');
  assert.ok(waiting.ok); assert.equal(waiting.progress?.state, 'handing-over');
  assert.equal(f.created.length, 0); assert.deepEqual(f.archived, []);
  await f.runtime.onLeadTurnEnded({ agentId: 'old', outcome: { kind: 'completed' }, timeline: [{ type: 'assistant_message', text: '1. Owner Goals & Active Constraints\nPreserve the active conversation\n2. Open Questions & Pending Confirmations\nNext milestone\n3. Decisions Taken\nKeep the Lead working' }] });
  const completed = await f.surface.handoff({ projectRoot: f.root, seat: 'supervisor' }, 'handover');
  assert.ok(completed.ok); assert.equal(completed.progress?.state, 'done'); assert.equal(completed.source, 'extracted');
  assert.match(f.sent.find(s => s.id === 'successor-1')?.text ?? '', /Preserve the active conversation/);
  assert.deepEqual(f.archived, ['old']);
});


for (const extractionOutcome of ['failed', 'canceled', 'timeout'] as const) {
  test(`running Supervisor falls back after Owner cancellation when extraction ${extractionOutcome}`, async t => {
    const f = fixture(t, { timeout: extractionOutcome === 'timeout' ? 25 : 10000 });
    f.agents[0]!.status = 'running';
    await f.surface.handoff({ projectRoot: f.root, seat: 'supervisor' }, 'start');
    await f.runtime.onLeadTurnEnded({ agentId: 'old', outcome: { kind: 'canceled' }, timeline: [] });
    assert.equal(f.created.length, 0);
    const ref = f.daemon.agents.ref;
    f.daemon.agents.ref = id => ({ ...ref(id), timeline: { refetch: async () => ({ entries: [{ item: { type: 'assistant_message', text: '# Previous Owner turn\nThis is old conversation evidence.' } }] }) } });
    if (extractionOutcome === 'timeout') {
      const deadline = Date.now() + 2000;
      while (!f.created.length && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
    } else await f.runtime.onLeadTurnEnded({ agentId: 'old', outcome: { kind: extractionOutcome }, timeline: [] });
    const handover = await f.surface.handoff({ projectRoot: f.root, seat: 'supervisor' }, 'handover');
    assert.ok(handover.ok); assert.equal(handover.progress?.state, 'done'); assert.equal(handover.source, 'substitute');
    assert.equal(f.created.length, 1);
    assert.equal(f.sent.filter(s => s.id === 'old' && /reply first/.test(s.text)).length, 1);
  });
}


test('Supervisor handoff survives restart and recovers an empty completed event from the SDK tail', async t => {
  const f = fixture(t);
  f.agents[0]!.status = 'initializing';
  await f.surface.handoff({ projectRoot: f.root, seat: 'supervisor' }, 'start');
  f.restart();
  await f.runtime.pumpProjectSupervisor(f.slug);
  await f.runtime.onLeadTurnEnded({ agentId: 'old', outcome: { kind: 'canceled' }, timeline: [] });
  assert.equal(f.created.length, 0);
  const ref = f.daemon.agents.ref;
  f.daemon.agents.ref = id => ({ ...ref(id), timeline: { refetch: async () => ({ entries: [{ item: { type: 'assistant_message', text: '1. Owner Goals & Active Constraints\nFinish the SDK-compatible handoff\n2. Open Questions & Pending Confirmations\nNone\n3. Decisions Taken\nKeep the running Lead' } }] }) } });
  await f.runtime.onLeadTurnEnded({ agentId: 'old', outcome: { kind: 'completed' }, timeline: [] });
  const handover = await f.surface.handoff({ projectRoot: f.root, seat: 'supervisor' }, 'handover');
  assert.ok(handover.ok); assert.equal(handover.progress?.state, 'done'); assert.equal(handover.source, 'extracted');
  assert.match(f.sent.find(s => s.id === 'successor-1')?.text ?? '', /Finish the SDK-compatible handoff/);
});


test('Supervisor completed extraction still finishes with a Substitute when its SDK tail never answers', async t => {
  const f = fixture(t);
  await f.surface.handoff({ projectRoot: f.root, seat: 'supervisor' }, 'start');
  const ref = f.daemon.agents.ref;
  f.daemon.agents.ref = id => ({ ...ref(id), timeline: { refetch: () => new Promise(() => {}) } });
  let guard: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      f.runtime.onLeadTurnEnded({ agentId: 'old', outcome: { kind: 'completed' }, timeline: [] }),
      new Promise<never>((_, reject) => { guard = setTimeout(() => reject(new Error('Supervisor timeline stalled recovery')), 2500); }),
    ]);
  } finally { clearTimeout(guard); }
  const handover = await f.surface.handoff({ projectRoot: f.root, seat: 'supervisor' }, 'handover');
  assert.ok(handover.ok); assert.equal(handover.progress?.state, 'done'); assert.equal(handover.source, 'substitute');
});

test('panel offers cancel for a handing-over Supervisor and for a failed Lead, but never for a handing-over Lead', async t => {
  const f = fixture(t);
  await f.surface.handoff({ projectRoot: f.root, seat: 'supervisor' }, 'start');
  const stateDir = projectStateDir(f.stateDir, f.slug);
  const lane = { provider: 'pi', model: 'zai/glm-5.3' };
  const lead = { seat: 'lead', reason: 'owner', fromLane: lane, toLane: lane, startedAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
  writeFileSync(join(stateDir, 'handoff-lead.json'), JSON.stringify({ ...lead, state: 'handing-over' }));
  const handingOver = await f.surface.snapshot({ projectRoot: f.root }); assert.ok(handingOver.ok);
  const actionsOf = (seat: string) => handingOver.view.panel?.handoffs.find(h => h.seat === seat)?.allowedActions;
  assert.deepEqual(actionsOf('supervisor'), ['replace-now', 'cancel']);
  assert.deepEqual(actionsOf('lead'), ['replace-now']);
  writeFileSync(join(stateDir, 'handoff-lead.json'), JSON.stringify({ ...lead, state: 'failed' }));
  const failed = await f.surface.snapshot({ projectRoot: f.root }); assert.ok(failed.ok);
  assert.deepEqual(failed.view.panel?.handoffs.find(h => h.seat === 'lead')?.allowedActions, ['replace-now', 'retry', 'cancel']);
});

test('Owner cancel during extraction restores the provider-change lane, clears progress, nudges the seat and ignores a late reply', async t => {
  const f = fixture(t);
  const original = loadLanes(f.stateDir, f.slug); assert.ok(original.ok);
  const changed = await f.surface.lanesSet({ projectRoot: f.root, lane: 'supervisor', value: 'claude/opus-4-8' }); assert.equal(changed.ok, true);
  const before = loadLanes(f.stateDir, f.slug); assert.ok(before.ok); assert.equal(before.lanes.supervisor, 'claude/opus-4-8');
  const episodePath = join(projectStateDir(f.stateDir, f.slug), 'supervisor-handoff-extraction.json');
  assert.ok(existsSync(episodePath));
  const canceled = await f.surface.handoff({ projectRoot: f.root, seat: 'supervisor' }, 'cancel');
  assert.deepEqual(canceled, { ok: true, progress: null });
  const lanes = loadLanes(f.stateDir, f.slug); assert.ok(lanes.ok); assert.equal(lanes.lanes.supervisor, original.lanes.supervisor);
  assert.equal(readHandoffProgress(f.stateDir, f.slug, 'supervisor'), null); assert.equal(existsSync(episodePath), false);
  assert.equal(readProjectRegistration(f.stateDir, f.slug)?.supervisor, 'old');
  assert.match(f.sent.filter(s => s.id === 'old').at(-1)?.text ?? '', /Handoff canceled by the Owner — keep working in this chat\./);
  // A late extraction reply is not a handoff any more.
  await f.runtime.onLeadTurnEnded({ agentId: 'old', outcome: { kind: 'completed' }, timeline: [{ type: 'assistant_message', text: '## Owner goals\nLate\n## Decisions taken\nLate\n## Open questions\nLate' }] });
  assert.equal(f.created.length, 0); assert.deepEqual(f.archived, []);
  assert.equal(readProjectRegistration(f.stateDir, f.slug)?.supervisor, 'old');
  assert.equal(readHandoffProgress(f.stateDir, f.slug, 'supervisor'), null);
  // The Owner can choose a model again straight away.
  const again = await f.surface.lanesSet({ projectRoot: f.root, lane: 'supervisor', value: 'claude/opus-4-8' }); assert.equal(again.ok, true);
  assert.equal(readHandoffProgress(f.stateDir, f.slug, 'supervisor')?.state, 'handing-over');
});

test('Owner cancel of a failed Supervisor handoff clears the dead end, drops the half-written handover and restores the lane', async t => {
  const f = fixture(t);
  const original = loadLanes(f.stateDir, f.slug); assert.ok(original.ok);
  f.failCreate(true);
  const changed = await f.surface.lanesSet({ projectRoot: f.root, lane: 'supervisor', value: 'claude/opus-4-8' }); assert.equal(changed.ok, true);
  const failed = await f.surface.handoff({ projectRoot: f.root, seat: 'supervisor' }, 'replaceNow'); assert.ok(failed.ok); assert.equal(failed.progress?.state, 'failed');
  const handoverPath = join(projectStateDir(f.stateDir, f.slug), 'supervisor-handoff.md'); assert.ok(existsSync(handoverPath));
  const canceled = await f.surface.handoff({ projectRoot: f.root, seat: 'supervisor' }, 'cancel'); assert.deepEqual(canceled, { ok: true, progress: null });
  assert.equal(readHandoffProgress(f.stateDir, f.slug, 'supervisor'), null); assert.equal(existsSync(handoverPath), false);
  const lanes = loadLanes(f.stateDir, f.slug); assert.ok(lanes.ok); assert.equal(lanes.lanes.supervisor, original.lanes.supervisor);
  assert.equal(readProjectRegistration(f.stateDir, f.slug)?.supervisor, 'old'); assert.deepEqual(f.archived, []);
  f.failCreate(false);
  const next = await f.surface.handoff({ projectRoot: f.root, seat: 'supervisor' }, 'start'); assert.ok(next.ok); assert.equal(next.progress?.state, 'handing-over');
});

test('Owner cancel is refused once the successor exists, and when no handoff is active', async t => {
  const f = fixture(t);
  const idle = await f.surface.handoff({ projectRoot: f.root, seat: 'supervisor' }, 'cancel'); assert.equal(idle.ok, false); assert.equal(!idle.ok && idle.code, 'handoff-not-active');
  f.failSend(true);
  await f.surface.handoff({ projectRoot: f.root, seat: 'supervisor' }, 'start');
  await f.runtime.onLeadTurnEnded({ agentId: 'old', outcome: { kind: 'completed' }, timeline: [{ type: 'assistant_message', text: '## Owner goals\nKeep going\n## Decisions taken\nNone\n## Open questions\nNone' }] });
  assert.equal(f.created.length, 1);
  const past = await f.surface.handoff({ projectRoot: f.root, seat: 'supervisor' }, 'cancel'); assert.equal(past.ok, false); assert.equal(!past.ok && past.code, 'handoff-past-cancel');
  assert.equal(readProjectRegistration(f.stateDir, f.slug)?.supervisor, 'successor-1');
  assert.notEqual(readHandoffProgress(f.stateDir, f.slug, 'supervisor'), null);
});

test('Supervisor handoff normalizes legacy effort-suffixed Antigravity lanes against live 0.17.1 catalog without mutating lanes.json (ADR 0067)', async t => {
  const f = fixture(t);
  saveLanes(f.stateDir, { supervisor: 'antigravity/gemini-4-argon-high' }, f.slug);
  const projectLanesFile = join(projectStateDir(f.stateDir, f.slug), 'lanes.json');
  const lanesBefore = readFileSync(projectLanesFile, 'utf8');
  f.daemon.providers.listModels = async (provider: string) =>
    provider === 'antigravity'
      ? { models: [{ id: 'gemini-4-argon', thinkingOptions: [{ id: 'low' }, { id: 'high' }] }] }
      : { models: [] };

  const replaced = await f.surface.handoff({ projectRoot: f.root, seat: 'supervisor' }, 'replaceNow');
  assert.equal(replaced.ok, true);
  assert.equal(f.created.length, 1);
  assert.deepEqual(f.created[0], { provider: 'antigravity/gemini-4-argon', thinkingOptionId: 'high' });
  const kickoff = f.sent.find(s => s.id === 'successor-1')?.text ?? '';
  assert.match(kickoff, /supervisor=antigravity\/gemini-4-argon:high/);
  assert.equal(readFileSync(projectLanesFile, 'utf8'), lanesBefore);
});

test('Supervisor substitute extracts clean timeline text instead of raw JSON and strips extraction echoes', async t => {
  const f = fixture(t);
  const ref = f.daemon.agents.ref;
  f.daemon.agents.ref = id => ({
    ...ref(id),
    timeline: {
      refetch: async () => ({
        entries: [
          { turnId: 't1', item: { type: 'user_message', text: 'Supervisor handoff: reply first with a short continuity handover.' } },
          { turnId: 't1', item: { type: 'tool_call', name: 'read_file' } },
          { turnId: 't1', item: { type: 'user_message', text: 'Ship Android and iOS builds.' } },
          { turnId: 't1', item: { type: 'assistant_message', text: 'Dispatched Lead for store release prep.' } },
        ],
      }),
    },
  });
  const replaced = await f.surface.handoff({ projectRoot: f.root, seat: 'supervisor' }, 'replaceNow');
  assert.ok(replaced.ok);
  const handover = await f.surface.handoff({ projectRoot: f.root, seat: 'supervisor' }, 'handover');
  assert.ok(handover.ok);
  const text = handover.text!;
  assert.equal(text.includes('"item"'), false, 'never dumps raw JSON.stringify entry objects');
  assert.equal(text.includes('Supervisor handoff: reply first'), false, 'strips echoed Supervisor prompt');
  assert.ok(text.includes('User: Ship Android and iOS builds.'));
  assert.ok(text.includes('Assistant: Dispatched Lead for store release prep.'));
});

test('Supervisor extraction prompt enforces Priority-First isolation and normalizes file:// root URLs before capping', async t => {
  const f = fixture(t);
  await f.surface.handoff({ projectRoot: f.root, seat: 'supervisor' }, 'start');
  const prompt = f.sent[0]!.text;
  assert.match(prompt, /1\. Owner Goals & Active Constraints[\s\S]*2\. Open Questions & Pending Confirmations[\s\S]*3\. Decisions Taken[\s\S]*4\. Active Seat & Verification State[\s\S]*5\. Next Action \/ Resume Cue/);
  assert.match(prompt, /\[verified\]/);
  assert.match(prompt, /\[assumed\/unverified\]/);
  assert.match(prompt, /never record Factory MCP tool schemas, CLI flags, SLP workflow rules, runtime wiring bugs, or file:\/\/ URLs/);

  await f.runtime.onLeadTurnEnded({
    agentId: 'old',
    outcome: { kind: 'completed' },
    timeline: [
      {
        type: 'assistant_message',
        text: `1. Owner Goals & Active Constraints\nReview [README.md](file://${f.root}/README.md) and file://${f.root}/docs/spec.md\nKeep supervisor_dispatch_lead note intact.\n2. Open Questions & Pending Confirmations\nNone`,
      },
    ],
  });
  const saved = readFileSync(join(projectStateDir(f.stateDir, f.slug), 'supervisor-handoff.md'), 'utf8');
  assert.ok(saved.includes('[README.md](README.md)'));
  assert.ok(saved.includes('docs/spec.md'));
  assert.equal(saved.includes(`file://${f.root}`), false);
  assert.ok(saved.includes('supervisor_dispatch_lead'), 'no server-side symbol scrubber');
});

test('Supervisor succession kickoff packet surfaces Project-own active/paused store_release_* state', async t => {
  const f = fixture(t);
  const { factoryRegistryFor } = await import('../plugin/server/projects.ts');
  const projectFactory = factoryRegistryFor(f.stateDir, { root: f.factory }).factoryForProject(f.slug);
  projectFactory.ledger.append({
    event: 'store_release_started',
    runId: 'sr-sup-1',
    action: 'stage',
    platforms: ['android', 'ios'],
    mode: 'on-request',
  });
  projectFactory.ledger.append({
    event: 'store_release_paused',
    runId: 'sr-sup-1',
    holeKind: 'day0-store-init',
    phase: 'preflight',
    guidePath: '/tmp/GUIDE.md',
  });

  await f.surface.handoff({ projectRoot: f.root, seat: 'supervisor' }, 'replaceNow');
  const kickoff = f.sent.find(s => s.id === 'successor-1')?.text ?? '';
  assert.match(
    kickoff,
    /^- Active store release: runId=sr-sup-1, action=stage, platforms=\[android, ios\], status=paused, phase=preflight, holeKind=day0-store-init, guide=\/tmp\/GUIDE\.md$/m,
  );
});

test('Supervisor succession kickoff packet injects dynamic Store Release boundary for Pi successors and omits it for non-Pi successors (ADR 0071)', async t => {
  const { setProjectStoreReleaseSettings } = await import('../plugin/server/core/project-settings.ts');
  const { SUPERVISOR_STORE_RELEASE_BOUNDARY, SUPERVISOR_OUTCOME_BOUNDARY } = await import('../plugin/server/core/roles-contract.ts');

  // 1. Pi successor on enabled mobile Project receives SUPERVISOR_STORE_RELEASE_BOUNDARY
  {
    const f = fixture(t);
    mkdirSync(join(f.root, 'ios', 'App.xcodeproj'), { recursive: true });
    setProjectStoreReleaseSettings(f.stateDir, f.slug, { mode: 'on-request' });
    await f.surface.handoff({ projectRoot: f.root, seat: 'supervisor' }, 'replaceNow');
    const kickoff = f.sent.find(s => s.id === 'successor-1')?.text ?? '';
    assert.ok(kickoff.includes(SUPERVISOR_STORE_RELEASE_BOUNDARY), 'Pi Supervisor successor gets dynamic SUPERVISOR_STORE_RELEASE_BOUNDARY');
    assert.ok(!kickoff.includes(SUPERVISOR_OUTCOME_BOUNDARY), 'Pi Supervisor successor still omits static SUPERVISOR_OUTCOME_BOUNDARY');
  }

  // 2. Non-Pi successor (claude/opus-4-8) on enabled mobile Project omits duplicated SUPERVISOR_STORE_RELEASE_BOUNDARY
  {
    const f = fixture(t);
    mkdirSync(join(f.root, 'ios', 'App.xcodeproj'), { recursive: true });
    setProjectStoreReleaseSettings(f.stateDir, f.slug, { mode: 'on-request' });
    await f.surface.lanesSet({ projectRoot: f.root, lane: 'supervisor', value: 'claude/opus-4-8' });
    await f.runtime.onLeadTurnEnded({ agentId: 'old', outcome: { kind: 'completed' }, timeline: [{ type: 'assistant_message', text: '## Owner goals\nShip' }] });
    const kickoff = f.sent.find(s => s.id === 'successor-1')?.text ?? '';
    assert.ok(!kickoff.includes(SUPERVISOR_STORE_RELEASE_BOUNDARY), 'non-Pi Supervisor successor omits duplicate SUPERVISOR_STORE_RELEASE_BOUNDARY');
  }
});

test('ADR 0093: Supervisor handoff mark is min(200k, 80% window) separated from Lead (min(120k, 65%))', async t => {
  assert.equal(SUPERVISOR_HANDOFF_MARK_TOKENS, 200_000);
  assert.equal(LEAD_ROTATE_TOKENS, 120_000);
  assert.equal(PEER_CONTEXT_MARK_TOKENS, 200_000);

  assert.equal(handoffMarkTokens('supervisor', null), 200_000);
  assert.equal(handoffMarkTokens('supervisor', undefined), 200_000);
  assert.equal(handoffMarkTokens('supervisor', 128_000), 102_400);
  assert.equal(handoffMarkTokens('supervisor', 200_000), 160_000);
  assert.equal(handoffMarkTokens('supervisor', 258_000), 200_000);
  assert.equal(handoffMarkTokens('supervisor', 1_000_000), 200_000);

  // Lead cap is 120k; Peer cap remains unchanged
  assert.equal(handoffMarkTokens('lead', 200_000), 120_000);
  assert.equal(handoffMarkTokens('lead', 258_000), 120_000);
  assert.equal(handoffMarkTokens('peer', 200_000), 160_000);
  assert.equal(handoffMarkTokens('peer', 258_000), 200_000);

  // 200k window: 130k does NOT trigger supervisor-near-mark; 160k DOES
  {
    const f = fixture(t);
    f.agents[0]!.lastUsage = { contextWindowUsedTokens: 130_000, contextWindowMaxTokens: 200_000 };
    let snap = await f.surface.snapshot({ projectRoot: f.root });
    assert.ok(snap.ok);
    assert.equal(snap.view.panel?.needsYou.some(item => item.kind === 'supervisor-near-mark'), false);
    assert.equal(snap.view.panel?.seats?.supervisor.markTokens, 160_000);

    f.agents[0]!.lastUsage = { contextWindowUsedTokens: 160_000, contextWindowMaxTokens: 200_000 };
    snap = await f.surface.snapshot({ projectRoot: f.root });
    assert.ok(snap.ok);
    assert.equal(snap.view.panel?.needsYou.some(item => item.kind === 'supervisor-near-mark'), true);
  }

  // 258k window: 160k does NOT trigger supervisor-near-mark; 200k DOES
  {
    const f = fixture(t);
    f.agents[0]!.lastUsage = { contextWindowUsedTokens: 160_000, contextWindowMaxTokens: 258_000 };
    let snap = await f.surface.snapshot({ projectRoot: f.root });
    assert.ok(snap.ok);
    assert.equal(snap.view.panel?.needsYou.some(item => item.kind === 'supervisor-near-mark'), false);
    assert.equal(snap.view.panel?.seats?.supervisor.markTokens, 200_000);

    f.agents[0]!.lastUsage = { contextWindowUsedTokens: 200_000, contextWindowMaxTokens: 258_000 };
    snap = await f.surface.snapshot({ projectRoot: f.root });
    assert.ok(snap.ok);
    assert.equal(snap.view.panel?.needsYou.some(item => item.kind === 'supervisor-near-mark'), true);
  }

  // Vacant Supervisor row defaults markTokens to 200_000
  {
    const f = fixture(t);
    f.agents.splice(0, 1);
    const snap = await f.surface.snapshot({ projectRoot: f.root });
    assert.ok(snap.ok);
    assert.equal(snap.view.panel?.seats?.supervisor.vacant, true);
    assert.equal(snap.view.panel?.seats?.supervisor.markTokens, 200_000);
    assert.equal(snap.view.panel?.seats?.lead.markTokens, 120_000);
  }
});
