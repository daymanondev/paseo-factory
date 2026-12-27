import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createFactory } from "../plugin/server/core/factory.ts";
import { createChoke } from "../plugin/server/choke.ts";
import { createDesignLeadRunner } from "../plugin/server/design-lead-runner.ts";
import { injectRoleOnCreate, injectSessionEnv } from "../plugin/server/roles.ts";
import { checkRepoReleaseIntegrity } from "../plugin/server/release.ts";
import { handleSpoolRequest } from "../plugin/server/spool.ts";
import { createSurfaceHandlers, type SurfaceDaemonApi } from "../plugin/server/surface-rpc.ts";
import { CorrelationRegistry } from "../src/correlations.ts";
import {
  backupDesignDirectory,
  designBackupDir,
  isTrustedDesignStudioCommitPath,
  readDesignLeadHandoff,
  readDesignLeadState,
  readDesignNotebook,
  restoreDesignDirectoryFromBackup,
  runMechanicalDesignGate,
  writeDesignLeadState,
} from "../src/design-lead.ts";
import { defaultBrandStyleProfile, readDesignState, writeBrandStyle, writeDesignState } from "../src/design-studio/brand-style.ts";
import { evaluateAgySkillRead } from "../src/agy-capability-policy.ts";
import { healAgyMcpSchemaFile } from "../src/agy-mcp-schema-heal.ts";
import { ensureProjectRegistered, resolveProject, writeProjectRegistration } from "../src/project.ts";
import { commitDesignStudioFilesOnRoot } from "../src/workspace.ts";
import { previews } from "../src/open-design/preview-server.ts";

const AGY_HOOK_BIN = resolve(import.meta.dirname, "../plugin/bin/agy-pre-tool-hook.mjs");

function initGitRepo(root: string): (...args: string[]) => string {
  const git = (...args: string[]) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.com");
  writeFileSync(join(root, "README.md"), "# demo\n");
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(join(root, "src/app.ts"), "export const app = 1;\n");
  git("add", "README.md", "src/app.ts");
  git("commit", "-qm", "initial");
  return git;
}

function seedValidDesign(root: string): void {
  mkdirSync(join(root, "design"), { recursive: true });
  writeFileSync(
    join(root, "design/design-manifest.json"),
    JSON.stringify({
      entries: { app: "index.html" },
      screens: [
        { id: "home", title: "Home", surface: "mobile", files: ["index.html"] },
        { id: "settings", title: "Settings", surface: "mobile", files: ["index.html"] },
      ],
    }),
  );
  writeFileSync(
    join(root, "design/index.html"),
    `<!doctype html><html><body>
      <main id="app"></main>
      <script>
        function render(screen){ document.getElementById('app').textContent = screen; }
        const p = new URLSearchParams(location.search);
        render(p.get('screen') || 'home');
        window.addEventListener('message', (e) => { if (e.data && e.data.type === 'scrum:set-state') render(e.data.screen); });
      </script>
    </body></html>`,
  );
  writeBrandStyle(root, defaultBrandStyleProfile("tactile-utility"));
  writeDesignState(root, {
    schemaVersion: 1,
    source: "factory-native",
    status: "draft",
    revision: 1,
    adoptionMode: "new",
  });
}

function createFakeDesignDaemon(options: {
  onSend?: (agentId: string, text: string, runner: ReturnType<typeof createDesignLeadRunner>) => void | Promise<void>;
  leadUsage?: { contextWindowUsedTokens: number; contextWindowMaxTokens: number };
}) {
  let nextId = 1;
  const agents = new Map<
    string,
    {
      id: string;
      title: string;
      labels: Record<string, string>;
      cwd: string;
      status: string;
      archived: boolean;
      sent: string[];
      replies: string[];
      lastUsage?: { contextWindowUsedTokens: number; contextWindowMaxTokens: number };
    }
  >();
  let runnerRef: ReturnType<typeof createDesignLeadRunner> | undefined;

  const setRunner = (r: ReturnType<typeof createDesignLeadRunner>) => {
    runnerRef = r;
  };

  const makeAgentRecord = (input: { title: string; labels: Record<string, string>; cwd: string }) => {
    const id = `${input.labels.factoryInternal === "design-lead" ? "dlead" : "dpeer"}-${nextId++}`;
    const rec = {
      id,
      title: input.title,
      labels: { ...input.labels },
      cwd: input.cwd,
      status: "idle",
      archived: false,
      sent: [] as string[],
      replies: [] as string[],
      ...(input.labels.factoryInternal === "design-lead" && options.leadUsage ? { lastUsage: options.leadUsage } : {}),
    };
    agents.set(id, rec);
    return rec;
  };

  const daemon = {
    agents: {
      async list(opts?: { filter?: { includeArchived?: boolean } }) {
        const entries = [...agents.values()]
          .filter((a) => opts?.filter?.includeArchived || !a.archived)
          .map((a) => ({
            agent: {
              id: a.id,
              title: a.title,
              labels: a.labels,
              cwd: a.cwd,
              status: a.status,
              provider: "pi/zcode/glm-5.3",
              ...(a.lastUsage ? { lastUsage: a.lastUsage } : {}),
            },
          }));
        return { entries };
      },
      async create(input: { cwd: string; title: string; labels: Record<string, string> }) {
        const rec = makeAgentRecord(input);
        return { id: rec.id };
      },
      ref(id: string) {
        return {
          async send(text: string) {
            const rec = agents.get(id);
            if (!rec) throw new Error(`missing agent ${id}`);
            rec.sent.push(text);
            if (options.onSend && runnerRef) {
              queueMicrotask(() => {
                void options.onSend!(id, text, runnerRef!);
              });
            }
          },
          async archive() {
            const rec = agents.get(id);
            if (rec) rec.archived = true;
          },
          timeline: {
            async refetch() {
              const rec = agents.get(id);
              const entries = (rec?.replies ?? []).map((text) => ({ kind: "assistant_message", text }));
              return { entries };
            },
          },
        };
      },
    },
    workspaces: {
      ref(_wsId: string) {
        return {
          agents: {
            async create(input: { title: string; labels: Record<string, string> }) {
              const rec = makeAgentRecord({ title: input.title, labels: input.labels, cwd: "/ws" });
              return { id: rec.id };
            },
          },
        };
      },
    },
  };

  return { daemon, agents, setRunner };
}

test("isTrustedDesignStudioCommitPath and backup/restore enforce strict design/** boundaries", (t) => {
  assert.equal(isTrustedDesignStudioCommitPath("design/index.html"), true);
  assert.equal(isTrustedDesignStudioCommitPath("./design/app/tokens.css"), true);
  assert.equal(isTrustedDesignStudioCommitPath("src/app.ts"), false);
  assert.equal(isTrustedDesignStudioCommitPath("design/../src/app.ts"), false);
  assert.equal(isTrustedDesignStudioCommitPath("design/.env"), false);
  assert.equal(isTrustedDesignStudioCommitPath(".scratch/note.md"), false);

  const root = mkdtempSync(join(tmpdir(), "factory-dl-backup-"));
  const stateDir = mkdtempSync(join(tmpdir(), "factory-dl-state-"));
  t.after(() => {
    rmSync(root, { recursive: true, force: true });
    rmSync(stateDir, { recursive: true, force: true });
  });
  initGitRepo(root);
  seedValidDesign(root);
  const binBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02]);
  writeFileSync(join(root, "design/logo.png"), binBytes);

  const bp = designBackupDir(stateDir, "demo");
  const { hadDesignDir } = backupDesignDirectory(root, bp);
  assert.equal(hadDesignDir, true);

  writeFileSync(join(root, "design/index.html"), "corrupted");
  writeFileSync(join(root, "design/extra.html"), "stray");
  rmSync(join(root, "design/logo.png"));

  assert.equal(restoreDesignDirectoryFromBackup(root, bp), true);
  assert.equal(existsSync(join(root, "design/extra.html")), false);
  assert.deepEqual(readFileSync(join(root, "design/logo.png")), binBytes);
  assert.match(readFileSync(join(root, "design/index.html"), "utf8"), /scrum:set-state/);
});

test("DesignLeadRunner runs Mechanical Design Gate retries, commits GREEN design/, rolls back failures, archives peers, and isolates Supervisor/Ledger", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "factory-dl-flow-"));
  const stateDir = mkdtempSync(join(tmpdir(), "factory-dl-flow-state-"));
  const home = mkdtempSync(join(tmpdir(), "factory-dl-home-"));
  t.after(() => {
    const entry = previews.get(`${root}:studio`);
    entry?.server.close();
    previews.delete(`${root}:studio`);
    rmSync(root, { recursive: true, force: true });
    rmSync(stateDir, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  });
  const git = initGitRepo(root);
  seedValidDesign(root);
  const initCommit = commitDesignStudioFilesOnRoot(root, { commitMessage: "chore(design): seed" });
  assert.equal(initCommit.ok, true);

  const resolved = resolveProject(root);
  assert.equal(resolved.ok, true);
  const slug = resolved.ok ? resolved.slug : "";
  ensureProjectRegistered(stateDir, resolved as { ok: true; root: string; gitCommonDir: string; slug: string });
  writeProjectRegistration(stateDir, slug, { root, supervisor: "sup-1", lead: "eng-lead-1" });

  const factory = createFactory({ stateDir });
  const initialLedgerCount = factory.ledger.events.length;

  let designerAttempt = 0;
  const fake = createFakeDesignDaemon({
    onSend: async (agentId, text, runner) => {
      const rec = fake.agents.get(agentId)!;
      if (rec.labels.factoryInternal === "design-lead") {
        if (text.includes("[Owner Message from Design Studio]")) {
          rec.replies.push("Dispatching designer to polish home screen.");
          const dispatched = await runner.dispatchPeer({
            projectRoot: root,
            project: slug,
            task: "polish-home",
            disposition: "designer",
            brief: "Update home screen copy while preserving screen routing.",
          });
          assert.equal(dispatched.ok, true);
        } else if (text.includes("[Design Peer Report")) {
          rec.replies.push("Updated home screen is ready in Design Studio.");
        }
        runner.notifyTurnAfter({ agentId, outcome: { kind: "completed" } });
        return;
      }

      // Ephemeral Design Peer (designer): fail attempt 1 (break screen routing), fix attempt 2!
      designerAttempt += 1;
      if (designerAttempt === 1) {
        writeFileSync(join(root, "design/index.html"), "<html><body>Static unrouted page</body></html>");
        rec.replies.push("First attempt done.");
      } else {
        writeFileSync(
          join(root, "design/index.html"),
          `<!doctype html><html><body><main id="app"></main><script>
            function render(s){ document.getElementById('app').textContent = 'Polished ' + s; }
            render(new URLSearchParams(location.search).get('screen') || 'home');
            window.addEventListener('message', e => { if (e.data?.type === 'scrum:set-state') render(e.data.screen); });
          </script></body></html>`,
        );
        rec.replies.push("Fixed routing and polished home screen.");
      }
      runner.notifyTurnAfter({ agentId, outcome: { kind: "completed" } });
    },
  });

  const runner = createDesignLeadRunner({
    stateDir,
    home,
    daemon: () => fake.daemon as never,
    inactivityTimeoutMs: 5_000,
    maxTurnTimeoutMs: 10_000,
  });
  fake.setRunner(runner);

  // Dirty non-design file causes fail-closed refusal for writable designer wave
  writeFileSync(join(root, "src/app.ts"), "export const app = 2;\n");
  const blocked = await runner.dispatchPeer({
    projectRoot: root,
    project: slug,
    task: "blocked-wave",
    disposition: "designer",
    brief: "Should refuse on dirty src/",
  });
  assert.equal(blocked.ok, false);
  if (!blocked.ok) assert.equal(blocked.code, "dirty-project-root");
  git("checkout", "--", "src/app.ts");

  // Full Design Studio -> Design Lead -> designer (auto-retry gate) -> commit -> archive Peer -> report back to Design Lead
  const supRecord = {
    id: "sup-1",
    title: "Supervisor",
    labels: { seat: "supervisor", project: slug },
    cwd: root,
    status: "idle",
    provider: "pi",
    model: "zcode/glm-5.3",
    archivedAt: null,
    updatedAt: new Date().toISOString(),
  };
  let supervisorWakes = 0;
  const surface = createSurfaceHandlers({
    factory,
    stateDir,
    home,
    designLeadRunner: runner,
    setAgentModel: async () => ({ ok: true }),
    setAgentThinking: async () => ({ ok: true }),
    daemon: () =>
      ({
        ...fake.daemon,
        agents: {
          ...fake.daemon.agents,
          async list(opts?: { filter?: { includeArchived?: boolean } }) {
            const base = await fake.daemon.agents.list(opts);
            return { entries: [{ agent: supRecord }, ...base.entries] };
          },
          ref(id: string) {
            if (id === "sup-1") {
              return {
                async send() {
                  supervisorWakes += 1;
                },
                async archive() {},
              };
            }
            return fake.daemon.agents.ref(id);
          },
        },
      }) as unknown as SurfaceDaemonApi,
  });

  const preview = await surface.openDesignPreview({ projectRoot: root, operation: "preview.url" });
  assert.equal(preview.ok, true);
  if (!preview.ok || !("url" in preview) || !preview.url) throw new Error("preview failed");
  const parsed = new URL(preview.url);
  const token = parsed.searchParams.get("token")!;
  const post = async (path: string, body: unknown) => {
    const res = await fetch(`${parsed.origin}${path}?token=${token}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-studio-token": token },
      body: JSON.stringify(body),
    });
    return { status: res.status, json: (await res.json()) as Record<string, unknown> };
  };

  const chatRes = await post("/api/design-lead/chat", {
    message: "Polish home screen copy",
    pins: [{ id: "p1", screenId: "home", viewport: "mobile", state: "populated", xPct: 50, yPct: 30, note: "Make title warmer" }],
    activeScreen: "home",
  });
  assert.equal(chatRes.status, 200);

  // Wait for async Design Peer retry + commit + archive + Design Lead report
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const st = readDesignLeadState(stateDir, slug);
    if (st.waves.length > 0 && st.status === "idle") break;
    await new Promise((r) => setTimeout(r, 30));
  }

  const finalState = readDesignLeadState(stateDir, slug);
  assert.equal(designerAttempt, 2, "Gate should have failed unrouted attempt 1 and retried attempt 2");
  assert.equal(finalState.waves.length, 1);
  assert.equal(finalState.waves[0]?.outcome, "complete");
  assert.equal(finalState.waves[0]?.attempts, 2);
  assert.ok(finalState.waves[0]?.commitSha);
  assert.equal(supervisorWakes, 0, "Design Lead chat must NOT wake Supervisor");
  assert.equal(factory.ledger.events.length, initialLedgerCount, "Engineering ledger must stay completely clean");
  assert.equal(readDesignState(root)?.status, "draft");
  assert.match(git("log", "-1", "--format=%s"), /^chore\(design\): polish-home design revision$/);

  const allAgents = [...fake.agents.values()];
  const lead = allAgents.find((a) => a.labels.factoryInternal === "design-lead")!;
  const peer = allAgents.find((a) => a.labels.factoryInternal === "design-peer")!;
  assert.equal(lead.archived, false, "Design Lead session persists");
  assert.equal(peer.archived, true, "Ephemeral Design Peer is archived after settling");

  // Quiet Approve does NOT wake Supervisor
  const quietApprove = await post("/api/approve", { notifySupervisor: false });
  assert.equal(quietApprove.status, 200);
  assert.equal(supervisorWakes, 0, "Quiet Approve must not wake Supervisor");

  // Explicit Approve & Implement wakes Supervisor once
  const loudApprove = await post("/api/approve", { notifySupervisor: true });
  assert.equal(loudApprove.status, 200);
  assert.equal(supervisorWakes, 1, "Approve & Implement must wake Supervisor exactly once");
  const dsStatus = await surface.designStudioStatus({ projectRoot: root });
  assert.equal(dsStatus.ok, true);
  if (dsStatus.ok) assert.ok(dsStatus.approvedCommit);

  // Cleanly test notebook write via spool + design_lead isolation
  const nbReply = await handleSpoolRequest(
    factory,
    { id: "nb-1", kind: "design_lead_notebook", project: slug, workspace: root, content: "# Design Rules\n- Warm tactile surfaces\n", seat: "design_lead" },
    { designLeadRunner: runner },
  );
  assert.equal(nbReply.ok, true);
  assert.match(readDesignNotebook(stateDir, slug), /Warm tactile surfaces/);

  const blockedContract = await handleSpoolRequest(
    factory,
    { id: "c-1", kind: "contract", task: "T-BAD", workspace: root, gate: "true", submitter: "dlead", seat: "design_lead" },
    { designLeadRunner: runner },
  );
  assert.equal(blockedContract.ok, false);
  if (!blockedContract.ok) assert.equal(blockedContract.code, "design-seat-isolated");
});

test("Design Lead rotates cleanly at 120k context mark preserving design-lead-handoff.md and design-notebook.md", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "factory-dl-rot-"));
  const stateDir = mkdtempSync(join(tmpdir(), "factory-dl-rot-state-"));
  const home = mkdtempSync(join(tmpdir(), "factory-dl-rot-home-"));
  t.after(() => {
    rmSync(root, { recursive: true, force: true });
    rmSync(stateDir, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  });
  initGitRepo(root);
  seedValidDesign(root);
  const resolved = resolveProject(root);
  assert.equal(resolved.ok, true);
  const slug = resolved.ok ? resolved.slug : "";
  ensureProjectRegistered(stateDir, resolved as { ok: true; root: string; gitCommonDir: string; slug: string });

  const fake = createFakeDesignDaemon({
    leadUsage: { contextWindowUsedTokens: 130_000, contextWindowMaxTokens: 200_000 },
    onSend: (agentId, text, runner) => {
      const rec = fake.agents.get(agentId)!;
      if (text.includes("perform a clean handoff now")) {
        rec.replies.push("Locked warm green palette; hero screen approved; checkout next.");
      }
      runner.notifyTurnAfter({ agentId, outcome: { kind: "completed" } });
    },
  });
  const runner = createDesignLeadRunner({
    stateDir,
    home,
    daemon: () => fake.daemon as never,
    handoffTimeoutMs: 3_000,
  });
  fake.setRunner(runner);

  const first = await runner.ensureLead({ projectRoot: root, project: slug });
  assert.equal(first.ok, true);
  if (!first.ok) return;

  const second = await runner.ensureLead({ projectRoot: root, project: slug });
  assert.equal(second.ok, true);
  if (!second.ok) return;

  assert.notEqual(second.agentId, first.agentId);
  assert.equal(fake.agents.get(first.agentId)?.archived, true);
  assert.match(readDesignLeadHandoff(stateDir, slug), /Locked warm green palette/);
  assert.equal(readDesignLeadState(stateDir, slug).handoffCount, 1);
});

test("choke.ts, agy-pre-tool-hook.mjs, agy-capability-policy.ts, and agy-mcp-schema-heal.ts fence design_lead and design_peer", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "factory-dl-fence-"));
  const stateDir = mkdtempSync(join(tmpdir(), "factory-dl-fence-state-"));
  const fakeHome = mkdtempSync(join(tmpdir(), "factory-dl-fence-home-"));
  t.after(() => {
    rmSync(root, { recursive: true, force: true });
    rmSync(stateDir, { recursive: true, force: true });
    rmSync(fakeHome, { recursive: true, force: true });
  });
  initGitRepo(root);
  seedValidDesign(root);
  const resolved = resolveProject(root);
  assert.equal(resolved.ok, true);
  const slug = resolved.ok ? resolved.slug : "";
  ensureProjectRegistered(stateDir, resolved as { ok: true; root: string; gitCommonDir: string; slug: string });

  const factory = createFactory({ stateDir });
  const responses: Array<{ behavior: string; message?: string }> = [];
  const choke = createChoke({ factory, homeDir: fakeHome, onLog: () => {} });
  const paseo = {
    agents: {
      ref: () => ({
        respondToPermission: async ({ response }: { response: { behavior: string; message?: string } }) => {
          responses.push(response);
        },
      }),
    },
  };

  // Design Lead denied direct write
  await choke.onPermissionAsked(
    {
      agent: { id: "dl-1", cwd: root, labels: { factoryInternal: "design-lead", project: slug } },
      request: { id: "r1", name: "edit_file", kind: "tool", detail: { type: "write", filePath: join(root, "design/index.html") } },
    } as never,
    paseo as never,
  );
  assert.equal(responses.at(-1)?.behavior, "deny");

  // Designer Design Peer allowed inside design/**, denied outside
  await choke.onPermissionAsked(
    {
      agent: { id: "dp-1", cwd: root, labels: { factoryInternal: "design-peer", designDisposition: "designer", project: slug } },
      request: { id: "r2", name: "edit_file", kind: "tool", detail: { type: "write", filePath: join(root, "design/index.html") } },
    } as never,
    paseo as never,
  );
  assert.equal(responses.at(-1)?.behavior, "allow");

  await choke.onPermissionAsked(
    {
      agent: { id: "dp-1", cwd: root, labels: { factoryInternal: "design-peer", designDisposition: "designer", project: slug } },
      request: { id: "r3", name: "edit_file", kind: "tool", detail: { type: "write", filePath: join(root, "src/app.ts") } },
    } as never,
    paseo as never,
  );
  assert.equal(responses.at(-1)?.behavior, "deny");

  // Read-only scout Design Peer denied writes even inside design/**
  await choke.onPermissionAsked(
    {
      agent: { id: "dp-2", cwd: root, labels: { factoryInternal: "design-peer", designDisposition: "scout", project: slug } },
      request: { id: "r4", name: "edit_file", kind: "tool", detail: { type: "write", filePath: join(root, "design/index.html") } },
    } as never,
    paseo as never,
  );
  assert.equal(responses.at(-1)?.behavior, "deny");

  // agy-pre-tool-hook.mjs checks
  const runHook = (env: Record<string, string>, payload: unknown) => {
    const out = spawnSync(process.execPath, [AGY_HOOK_BIN], {
      input: JSON.stringify(payload),
      encoding: "utf8",
      env: { ...process.env, PASEO_FACTORY_STATE_DIR: stateDir, PASEO_FACTORY_PROJECT: slug, PASEO_FACTORY_PROJECT_ROOT: root, ...env },
    });
    return JSON.parse(out.stdout.trim()) as { decision: string; reason?: string };
  };
  assert.equal(runHook({ PASEO_FACTORY_SEAT: "design_lead" }, { toolName: "write_file", toolInput: { Path: join(root, "design/index.html") } }).decision, "deny");
  assert.equal(runHook({ PASEO_FACTORY_SEAT: "design_peer", PASEO_FACTORY_DISPOSITION: "designer" }, { toolName: "write_file", toolInput: { Path: join(root, "design/index.html") } }).decision, "allow");
  assert.equal(runHook({ PASEO_FACTORY_SEAT: "design_peer", PASEO_FACTORY_DISPOSITION: "designer" }, { toolName: "write_file", toolInput: { Path: join(root, "src/app.ts") } }).decision, "deny");
  assert.equal(runHook({ PASEO_FACTORY_SEAT: "design_peer", PASEO_FACTORY_DISPOSITION: "reviewer" }, { toolName: "write_file", toolInput: { Path: join(root, "design/index.html") } }).decision, "deny");

  // agy-capability-policy skill allowlist + schema heal
  assert.equal(
    evaluateAgySkillRead({ seat: "design_lead", stateDir, projectSlug: slug, projectRoot: root, userHome: fakeHome }, { targetPath: join(fakeHome, ".agents/skills/frontend-design/SKILL.md") }).decision,
    "allow",
  );
  assert.equal(
    evaluateAgySkillRead({ seat: "design_lead", stateDir, projectSlug: slug, projectRoot: root, userHome: fakeHome }, { targetPath: join(fakeHome, ".agents/skills/tdd/SKILL.md") }).decision,
    "deny",
  );
  const schemaDir = join(fakeHome, ".gemini/antigravity/mcp/paseo-factory_paseo_factory");
  const prevHome = process.env.HOME;
  process.env.HOME = fakeHome;
  try {
    const healed = healAgyMcpSchemaFile({ seat: "design_lead", targetPath: join(schemaDir, "design_lead_dispatch_peer.json") });
    assert.equal(healed, true);
    assert.equal(existsSync(join(schemaDir, "design_lead_dispatch_peer.json")), true);
  } finally {
    process.env.HOME = prevHome;
  }

  // CorrelationRegistry accepts design_lead and design_peer
  const corr = new CorrelationRegistry(stateDir);
  const dlRec = corr.issue({ role: "design_lead", projectSlug: slug, projectRoot: root });
  assert.equal(corr.resolve(dlRec.correlationId)?.role, "design_lead");
});

test("checkRepoReleaseIntegrity accepts chore(design): commits limited to design/** and rejects non-design files", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "factory-dl-rel-"));
  const stateDir = mkdtempSync(join(tmpdir(), "factory-dl-rel-state-"));
  t.after(() => {
    rmSync(root, { recursive: true, force: true });
    rmSync(stateDir, { recursive: true, force: true });
  });
  const git = initGitRepo(root);
  const baseSha = git("rev-parse", "HEAD");
  const factory = createFactory({ stateDir });
  factory.setContract({
    task: "T-REL",
    workspace: root,
    gate: "true",
    disposition: "engineer",
    description: "1. Bounded Outcome\nInit\n2. Contract Boundary & Regression Invariants\nSafe\n3. Excluded / Deferred\nNone\n4. Verification\ntrue",
    by: "lead",
    seat: "lead",
  });
  await factory.ledger.append({
    event: "gate_finished",
    task: "T-REL",
    attempt: 1,
    sha: baseSha,
    verdict: "green",
    exitCode: 0,
    durationMs: 1,
  } as never);
  await factory.accept({ task: "T-REL", attempt: 1, accepted_by: "lead", authority: "lead" });

  // Clean design-only commit passes
  seedValidDesign(root);
  const designCommit = commitDesignStudioFilesOnRoot(root, { commitMessage: "chore(design): polish-home design revision" });
  assert.equal(designCommit.ok, true);
  const okRes = await checkRepoReleaseIntegrity({ factory, projectRoot: root });
  assert.equal(okRes.ok, true);

  // Forged chore(design): commit touching src/app.ts fails closed
  writeFileSync(join(root, "src/app.ts"), "export const app = 999;\n");
  git("add", "src/app.ts");
  git("commit", "-qm", "chore(design): sneaky src edit");
  const badRes = await checkRepoReleaseIntegrity({ factory, projectRoot: root });
  assert.equal(badRes.ok, false);
  if (!badRes.ok) assert.equal(badRes.code, "head-not-accepted");
});

test("DesignLeadRunner passes provider/model on create, extracts Paseo TurnTimelineEntry & turn.after replies, and injectSessionEnv refreshes MCP/contract hygiene", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "factory-dl-livefix-"));
  const stateDir = mkdtempSync(join(tmpdir(), "factory-dl-livefix-state-"));
  const home = mkdtempSync(join(tmpdir(), "factory-dl-livefix-home-"));
  t.after(() => {
    rmSync(root, { recursive: true, force: true });
    rmSync(stateDir, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  });
  initGitRepo(root);
  seedValidDesign(root);
  const resolved = resolveProject(root);
  assert.equal(resolved.ok, true);
  const slug = resolved.ok ? resolved.slug : "";
  ensureProjectRegistered(stateDir, resolved as { ok: true; root: string; gitCommonDir: string; slug: string });
  mkdirSync(join(stateDir, "projects", slug), { recursive: true });
  writeFileSync(
    join(stateDir, "projects", slug, "lanes.json"),
    JSON.stringify({
      lead: "antigravity/gemini-pro-orchestrator-neon",
      worker: "codex/gpt-6.2-sol:high",
      supervisor: "antigravity/gemini-pro-orchestrator-neon",
    }),
  );

  const createdConfigs: Array<{ provider: string; featureValues?: Record<string, unknown>; providerOptions?: Record<string, unknown> }> = [];
  const agents = new Map<string, { id: string; labels: Record<string, string>; cwd: string; status: string }>();
  let seq = 1;
  let runnerRef!: ReturnType<typeof createDesignLeadRunner>;
  const daemon = {
    agents: {
      async list() {
        return { entries: [...agents.values()].map((agent) => ({ agent })) };
      },
      async create(input: {
        config: { provider: string; featureValues?: Record<string, unknown>; providerOptions?: Record<string, unknown> };
        cwd: string;
        title: string;
        labels: Record<string, string>;
      }) {
        createdConfigs.push(input.config);
        const id = `agent-${seq++}`;
        agents.set(id, { id, labels: input.labels, cwd: input.cwd, status: "idle" });
        return { id };
      },
      ref(id: string) {
        return {
          async send(text: string) {
            queueMicrotask(() => {
              const rec = agents.get(id)!;
              if (rec.labels.factoryInternal === "design-lead" && text.includes("[Owner Message from Design Studio]")) {
                void runnerRef.dispatchPeer({
                  projectRoot: root,
                  project: slug,
                  task: "nested-timeline",
                  disposition: "scout",
                  brief: "Inspect layout",
                });
                runnerRef.notifyTurnAfter({
                  agentId: id,
                  timeline: [{ type: "assistant_message", text: "Direct turn.after reply from Design Lead." }],
                  outcome: { kind: "completed" },
                });
              } else if (rec.labels.factoryInternal === "design-peer") {
                // Empty timeline in notifyTurnAfter -> falls back to refetchTurnTimeline with nested { item: { type, text } }
                runnerRef.notifyTurnAfter({ agentId: id, outcome: { kind: "completed" } });
              } else {
                runnerRef.notifyTurnAfter({
                  agentId: id,
                  timeline: [{ type: "assistant_message", text: "Peer report acknowledged." }],
                  outcome: { kind: "completed" },
                });
              }
            });
          },
          async archive() {
            agents.delete(id);
          },
          timeline: {
            async refetch() {
              const rec = agents.get(id);
              if (rec?.labels.factoryInternal === "design-peer") {
                return { entries: [{ item: { type: "assistant_message", text: "Nested TurnTimelineEntry scout report." } }] };
              }
              return { entries: [] };
            },
          },
        };
      },
    },
  };

  const runner = createDesignLeadRunner({
    stateDir,
    home,
    daemon: () => daemon as never,
    inactivityTimeoutMs: 5_000,
    maxTurnTimeoutMs: 10_000,
  });
  runnerRef = runner;

  const sent = await runner.sendOwnerMessage({ projectRoot: root, project: slug, text: "Check sell layout" });
  assert.equal(sent.ok, true);

  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const st = readDesignLeadState(stateDir, slug);
    if (st.waves.length > 0 && st.status === "idle") break;
    await new Promise((r) => setTimeout(r, 25));
  }

  assert.deepEqual(
    createdConfigs.map((c) => c.provider),
    ["antigravity/gemini-pro-orchestrator-neon", "codex/gpt-6.2-sol"],
  );
  for (const cfg of createdConfigs) {
    assert.equal(cfg.featureValues?.auto_accept, undefined);
    assert.equal(cfg.providerOptions?.auto_accept, undefined);
  }
  const finalState = readDesignLeadState(stateDir, slug);
  assert.ok(finalState.messages.some((m) => m.role === "lead" && m.text.includes("Direct turn.after reply from Design Lead.")));
  assert.equal(finalState.waves[0]?.summary, "Nested TurnTimelineEntry scout report.");

  // Verify injectRoleOnCreate sets modeId="auto" for codex, strips auto_accept, and sets multi_agent_v2=false
  const createdCodex = injectRoleOnCreate(
    {
      config: {
        provider: "codex/gpt-6.2-sol",
        cwd: root,
        featureValues: { auto_accept: true },
        providerOptions: { auto_accept: true },
      } as {
        provider: string;
        cwd: string;
        modeId?: string;
        featureValues?: Record<string, unknown>;
        providerOptions?: Record<string, unknown>;
      },
      labels: { factoryInternal: "design-peer", designDisposition: "designer", project: slug, task: "t1" },
    },
    stateDir,
    home,
    { liveRoleContract: true },
  );
  assert.equal(createdCodex?.config.modeId, "auto");
  assert.equal(createdCodex?.config.featureValues, undefined);
  assert.equal(createdCodex?.config.providerOptions?.auto_accept, undefined);
  assert.deepEqual(createdCodex?.config.providerOptions?.features, { multi_agent_v2: false });

  const createdLiveLead = injectRoleOnCreate(
    {
      config: { provider: "opencode/glm-5", cwd: root } as { provider: string; cwd: string; systemPrompt?: string },
      labels: { factoryInternal: "design-lead", project: slug },
    },
    stateDir,
    home,
    { liveRoleContract: true },
  );
  assert.equal(createdLiveLead?.config.systemPrompt, undefined);

  // Verify injectSessionEnv strips appendSystemPrompt on history open and refreshes MCP on interactive open
  const historyOpen = injectSessionEnv(
    {
      agentId: "dl-hist",
      cwd: root,
      env: {},
      provider: "opencode/glm-5",
      purpose: "history",
      labels: { factoryInternal: "design-lead", project: slug },
      appendSystemPrompt: ["stale"],
    } as {
      agentId: string;
      cwd: string;
      env: Record<string, string>;
      provider: string;
      purpose: string;
      labels: Record<string, string>;
      appendSystemPrompt?: string[];
      mcpServers?: Record<string, unknown>;
    },
    stateDir,
    home,
    { liveRoleContract: true },
  );
  assert.equal(historyOpen?.appendSystemPrompt, undefined);
  assert.equal(historyOpen?.mcpServers, undefined);

  const interactiveOpen = injectSessionEnv(
    {
      agentId: "dl-live",
      cwd: root,
      env: {},
      provider: "opencode/glm-5",
      purpose: "interactive",
      labels: { factoryInternal: "design-lead", project: slug },
      mcpServers: { other: { type: "stdio", command: "true", args: [] } },
    },
    stateDir,
    home,
    { liveRoleContract: true },
  );
  assert.ok(interactiveOpen?.mcpServers && "paseo_factory" in interactiveOpen.mcpServers);
  assert.ok(interactiveOpen?.mcpServers && "other" in interactiveOpen.mcpServers);
  assert.equal(interactiveOpen?.appendSystemPrompt?.length, 1);
});
