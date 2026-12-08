import { test } from "node:test";
import assert from "node:assert/strict";
import {
  FACTORY_VIEW_VERSION,
  FactoryViewSchema,
  InstalledSkillViewSchema,
  ProjectHelperMcpViewSchema,
  RepoSkillViewSchema,
  SkillHubViewSchema,
} from "../plugin/shared/view.ts";
import { foldProjectHelperMcps } from "../plugin/server/view.ts";
import type { HelperMcpServerEntry } from "../plugin/server/core/helper-mcp-sync.ts";
import type { ClassifiedRepoMcp } from "../plugin/server/core/helper-mcp-sync.ts";
import type { ProjectSettings } from "../plugin/server/core/project-settings.ts";

function makeCatalogServer(overrides: Partial<HelperMcpServerEntry> & { name: string }): HelperMcpServerEntry {
  return {
    transport: "http",
    enabled: true,
    targetProviders: ["pi", "claude", "codex"],
    vaultSync: true,
    sources: ["factory"],
    status: "connected",
    authMode: "none",
    url: "https://example.invalid/mcp?secret=SHOULD_NOT_LEAK",
    headers: { Authorization: "Bearer SECRET_HEADER" },
    env: { API_KEY: "SECRET_ENV" },
    command: "node",
    args: ["--token=SECRET_ARG"],
    auth: { clientSecret: "SECRET_AUTH" },
    oauthExpiresAt: 1_900_000_000,
    vaultWarning: "SECRET_WARNING",
    ...overrides,
  };
}

test("FACTORY_VIEW_VERSION stays 5 and FactoryViewSchema accepts legacy and Wave 5 additive payloads", () => {
  assert.equal(FACTORY_VIEW_VERSION, 5);

  const baseView = {
    panel: {
      isProject: true,
      name: "demo",
      summary: "Lead idle",
      needsYou: [],
      handoffs: [],
      seats: null,
      openDesign: null,
      onboarding: null,
      profile: { active: null, list: [], modified: false },
      defaultWorker: null,
    },
    version: 5 as const,
    stateDir: "/state",
    generatedAt: "2026-12-02T00:00:00.000Z",
    lanes: {
      supervisor: "pi/zai/glm-5.3",
      lead: "pi/zai/glm-5.3",
      worker: "pi/zai/glm-5.3",
      watch: "pi/zai/glm-5.3",
      freshEyes: "pi/zai/glm-5.3",
    },
    machineLanes: {
      supervisor: "pi/zai/glm-5.3",
      lead: "pi/zai/glm-5.3",
      worker: "pi/zai/glm-5.3",
      watch: "pi/zai/glm-5.3",
      freshEyes: "pi/zai/glm-5.3",
    },
    kpis: { needsHuman: 0, running: 0, readyToAccept: 0, accepted: 0, totalCostUsd: 0, totalTokens: 0 },
    agents: [],
    providers: [],
    supervisor: null,
    lead: null,
    daemonError: null,
    project: null,
    corePlugin: {
      id: "paseo-factory",
      title: "Paseo Factory",
      tagline: "Core",
      description: "Core",
      sidebarLabel: "Factory",
      sidebarIcon: "Factory",
      access: "public" as const,
      canonicalSource: "git:daymanondev/paseo-factory:plugin",
      capabilities: [],
      status: "running" as const,
      enabled: true,
      installKind: null,
      installedSource: null,
      currentRevision: null,
      version: "0.9.0",
      latestRevision: null,
      commitsBehind: null,
      updateAvailable: null,
      error: null,
    },
    companions: [],
    pluginsCheckedAt: null,
    vault: {
      configured: false,
      repo: null,
      branch: "main",
      nodeId: "node-1",
      hasPassphrase: false,
      cloneExists: false,
      lastHydratedAt: null,
      lastHydrateMode: null,
      lastPushedAt: null,
      sharedSecrets: {
        ascKey: false,
        ascCredentials: false,
        gplayServiceAccount: false,
        eyeConfig: false,
      },
      hydratedApps: [],
      ghInstalled: false,
      ghAuthenticated: false,
      ghUser: null,
      suggestedRepo: null,
      error: null,
    },
    profiles: [],
    activeProfileId: null,
    activeProfileModified: false,
    hasProjectLaneOverride: false,
  };

  assert.doesNotThrow(() => FactoryViewSchema.parse(baseView), "legacy v5 view parses without Wave 5 fields");

  const helperEntry = {
    name: "exa",
    transport: "http" as const,
    origin: "universal" as const,
    enabled: true,
    machineEnabled: true,
    status: "connected" as const,
    trustState: "n/a" as const,
    readOnlySafe: true,
  };
  assert.equal(ProjectHelperMcpViewSchema.safeParse(helperEntry).success, true);

  const repoSkill = {
    name: "repo-flow",
    source: "claude" as const,
    relativePath: ".claude/skills/repo-flow",
  };
  assert.equal(RepoSkillViewSchema.safeParse(repoSkill).success, true);

  const repoInstalledSkill = {
    name: "tdd",
    pack: "repo",
    source: "repo",
    revision: null,
    freshness: "local" as const,
    harnesses: [],
    roles: ["engineer"],
    origin: "repo" as const,
    repoSource: "claude" as const,
    repoPath: "/repo/.claude/skills/tdd",
    repoRelativePath: ".claude/skills/tdd",
    overridesGlobal: true,
  };
  const parsedInstalled = InstalledSkillViewSchema.parse(repoInstalledSkill);
  assert.equal(parsedInstalled.origin, "repo");
  assert.equal(parsedInstalled.repoSource, "claude");
  assert.equal(parsedInstalled.overridesGlobal, true);

  const parsedHub = SkillHubViewSchema.parse({
    totalInstalled: 1,
    upToDateCount: 0,
    updateAvailableCount: 0,
    localCustomCount: 1,
    symlinkDriftCount: 0,
    installedSkills: [repoInstalledSkill],
    projectPacks: [],
    hostCatalog: [],
    roleMatrix: [],
    repoSkills: [repoSkill],
  });
  assert.equal(parsedHub.repoSkills?.length, 1);

  const parsedView = FactoryViewSchema.parse({
    ...baseView,
    projectHelperMcps: [{ ...helperEntry, transportMode: "codemode" as const }],
    projectHelperMcpsExplicit: false,
    osSandbox: { supported: true, kind: "sandbox-exec" },
    repoSkills: [repoSkill],
    skillHub: parsedHub,
  });
  assert.equal(parsedView.projectHelperMcps?.[0]?.name, "exa");
  assert.equal(parsedView.projectHelperMcps?.[0]?.transportMode, "codemode");
  assert.equal(parsedView.projectHelperMcpsExplicit, false);
  assert.deepEqual(parsedView.osSandbox, { supported: true, kind: "sandbox-exec" });
  assert.equal(parsedView.repoSkills?.[0]?.name, "repo-flow");
  assert.equal(parsedView.skillHub?.installedSkills[0]?.overridesGlobal, true);

  const unsupportedView = FactoryViewSchema.parse({
    ...baseView,
    projectHelperMcps: [{ ...helperEntry, name: "open-design", transportMode: "passthrough" as const }],
    osSandbox: { supported: false, kind: "none", detail: "Neither bwrap nor unshare is usable" },
  });
  assert.equal(unsupportedView.projectHelperMcps?.[0]?.transportMode, "passthrough");
  assert.deepEqual(unsupportedView.osSandbox, {
    supported: false,
    kind: "none",
    detail: "Neither bwrap nor unshare is usable",
  });
});

test("foldProjectHelperMcps handles null project, origin taxonomy, readOnlySafe, explicit overrides, repo MCP trust, and zero secret exposure", () => {
  const empty = foldProjectHelperMcps({
    project: null,
    catalogServers: [makeCatalogServer({ name: "exa" })],
  });
  assert.deepEqual(empty, { projectHelperMcps: [], projectHelperMcpsExplicit: false });

  const catalogServers = [
    makeCatalogServer({ name: "exa" }),
    makeCatalogServer({ name: "open-design" }),
    makeCatalogServer({ name: "supabase", status: "missing_env", statusDetail: "Missing SUPABASE_ACCESS_TOKEN", authMode: "static_token" }),
    makeCatalogServer({ name: "notion-mcp-server" }),
    makeCatalogServer({ name: "disabled-srv", enabled: false, status: "disabled" }),
  ];

  const classifiedRepoMcps: ClassifiedRepoMcp[] = [
    {
      name: "exa", // collision: machine catalog wins
      sourceFile: ".mcp.json",
      transport: "stdio",
      command: "node",
      args: ["-e", "SECRET_ARG"],
      enabled: true,
      sha256: "f".repeat(64),
      trustState: "approval_required",
    },
    {
      name: "repo-pending",
      sourceFile: ".mcp.json",
      transport: "stdio",
      command: "node",
      args: ["-e", "SECRET_REPO_ARG"],
      env: { TOKEN: "SECRET_REPO_ENV" },
      enabled: true,
      sha256: "a".repeat(64),
      trustState: "approval_required",
    },
    {
      name: "repo-trusted",
      sourceFile: ".pi/mcp.json",
      transport: "http",
      url: "https://example.invalid/mcp?token=SECRET_REPO_URL",
      headers: { Authorization: "Bearer SECRET_REPO_HDR" },
      enabled: true,
      sha256: "b".repeat(64),
      trustState: "trusted",
    },
    {
      name: "repo-disabled",
      sourceFile: ".mcp.json",
      transport: "stdio",
      command: "node",
      enabled: false,
      sha256: "c".repeat(64),
      trustState: "trusted",
    },
  ];

  const settingsWithOdAndExplicitEmpty: ProjectSettings = {
    schemaVersion: 1,
    revision: 1,
    helperMcps: [],
    openDesignLink: {
      projectId: "od-1",
      projectName: "Design",
      digest: "d".repeat(64),
      syncedAt: "2026-12-02T00:00:00.000Z",
      sourceUpdatedAt: 1_733_097_600_000,
      screenCount: 1,
      files: ["design-manifest.json"],
    },
  };

  const folded = foldProjectHelperMcps({
    project: { slug: "demo", root: "/tmp/nonexistent-demo-project", name: "demo", supervisorId: null, leadId: null, missingRoot: true },
    catalogServers,
    projectSettings: settingsWithOdAndExplicitEmpty,
    classifiedRepoMcps,
  });

  assert.equal(folded.projectHelperMcpsExplicit, true);
  const byName = new Map(folded.projectHelperMcps.map((m) => [m.name, m]));

  // Origin taxonomy, readOnlySafe, readOnlyAccess & transportMode
  assert.equal(byName.get("exa")?.origin, "universal");
  assert.equal(byName.get("exa")?.readOnlySafe, true);
  assert.equal(byName.get("exa")?.readOnlyAccess, "full");
  assert.equal(byName.get("exa")?.transportMode, "codemode");
  assert.equal(byName.get("exa")?.enabled, false, "explicit helperMcps: [] disables catalog servers");
  assert.equal(byName.get("exa")?.machineEnabled, true);
  assert.equal(byName.get("exa")?.trustState, "n/a");

  assert.equal(byName.get("open-design")?.origin, "universal");
  assert.equal(byName.get("open-design")?.readOnlySafe, true);
  assert.equal(byName.get("open-design")?.readOnlyAccess, "full");
  assert.equal(byName.get("open-design")?.transportMode, "passthrough");

  assert.equal(byName.get("supabase")?.origin, "stack");
  assert.equal(byName.get("supabase")?.transportMode, "codemode");
  assert.equal(byName.get("supabase")?.readOnlySafe, false);
  assert.equal(byName.get("supabase")?.readOnlyAccess, "curated");
  assert.equal(byName.get("supabase")?.status, "missing_env");
  assert.equal(byName.get("supabase")?.statusDetail, "Missing SUPABASE_ACCESS_TOKEN");
  assert.equal(byName.get("supabase")?.authMode, "static_token");

  assert.equal(byName.get("notion-mcp-server")?.origin, "explicit");
  assert.equal(byName.get("notion-mcp-server")?.readOnlySafe, false);
  assert.equal(byName.get("notion-mcp-server")?.readOnlyAccess, "curated");

  assert.equal(byName.get("disabled-srv")?.machineEnabled, false);
  assert.equal(byName.get("disabled-srv")?.readOnlyAccess, "none");
  assert.equal(byName.get("disabled-srv")?.status, "disabled");

  // Repo MCP entries
  const pending = byName.get("repo-pending");
  assert.equal(pending?.origin, "repo");
  assert.equal(pending?.enabled, false);
  assert.equal(pending?.machineEnabled, false);
  assert.equal(pending?.status, "approval_required");
  assert.equal(pending?.trustState, "approval_required");
  assert.equal(pending?.repoSha256, "a".repeat(64));
  assert.equal(pending?.sourceFile, ".mcp.json");
  assert.equal(pending?.readOnlySafe, false);
  assert.equal(pending?.readOnlyAccess, "none");

  const trusted = byName.get("repo-trusted");
  assert.equal(trusted?.origin, "repo");
  assert.equal(trusted?.enabled, true);
  assert.equal(trusted?.machineEnabled, false);
  assert.equal(trusted?.status, "connected");
  assert.equal(trusted?.trustState, "trusted");
  assert.equal(trusted?.transportMode, "codemode");
  assert.equal(pending?.transportMode, "codemode");

  const repoDis = byName.get("repo-disabled");
  assert.equal(repoDis?.enabled, false);
  assert.equal(repoDis?.status, "disabled");
  assert.equal(repoDis?.transportMode, "codemode");

  // Zero secret exposure anywhere in serialized projection
  const serialized = JSON.stringify(folded);
  for (const secret of ["SHOULD_NOT_LEAK", "SECRET_HEADER", "SECRET_ENV", "SECRET_ARG", "SECRET_AUTH", "SECRET_WARNING", "SECRET_REPO_ARG", "SECRET_REPO_ENV", "SECRET_REPO_URL", "SECRET_REPO_HDR"]) {
    assert.equal(serialized.includes(secret), false, `Secret leaked: ${secret}`);
  }
  for (const entry of folded.projectHelperMcps) {
    ProjectHelperMcpViewSchema.parse(entry);
  }
});
