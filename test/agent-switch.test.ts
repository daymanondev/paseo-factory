import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { agentSwitchLaunch, agentSwitchView, changeAgentSwitch } from "../plugin/server/agent-switch.ts";
import { resolveProject, writeProjectRegistration } from "../plugin/server/core/project.ts";
import { defaultQuotaFallbackConfig, saveProjectQuotaFallback } from "../plugin/server/core/quota-routing.ts";
import { createQuotaReader } from "../plugin/server/quota-reader.ts";
import { injectRoleOnCreate, injectSessionEnv, type AgentCreateRequest } from "../plugin/server/roles.ts";
import { disposeDir, gitCommitAll, makeTempDir } from "./helpers.ts";

function setup(t: TestContext) {
  const dir = makeTempDir();
  disposeDir(t, dir);
  const home = join(dir, "home"), state = join(dir, "state");
  const profileDir = join(home, ".config", "agy-switcher", "profiles", "codex");
  const old = process.env.AGY_PROFILES_DIR;
  process.env.AGY_PROFILES_DIR = join(profileDir, "..");
  t.after(() => { if (old === undefined) delete process.env.AGY_PROFILES_DIR; else process.env.AGY_PROFILES_DIR = old; });
  mkdirSync(profileDir, { recursive: true });
  function save(alias: string, user = alias, ttl = 3600) {
    const exp = Math.floor(Date.now() / 1000) + ttl;
    const claims = { email: user + "@example.org", exp, "https://api.openai.com/auth": {
      chatgpt_account_id: "shared-workspace", chatgpt_user_id: user, chatgpt_plan_type: "team",
    } };
    const token = "eyJhbGciOiJub25lIn0." + Buffer.from(JSON.stringify(claims)).toString("base64url") + ".AA";
    const body = JSON.stringify({ auth_mode: "chatgpt", tokens: { access_token: token, id_token: token,
      refresh_token: "never-forward-" + user, account_id: "shared-workspace" }, extra: "never-forward" });
    writeFileSync(join(profileDir, alias + ".json"), body, { mode: 0o600 });
    return token;
  }
  const sync = () => changeAgentSwitch(state, home, { action: "sync" });
  const view = () => agentSwitchView(state, home)!;
  const bind = (slug: string, profileId: string | null) => changeAgentSwitch(state, home, { action: "bind", slug, profileId });
  const register = (slug: string) => writeProjectRegistration(state, slug, { root: join(dir, slug) });
  return { dir, home, state, profileDir, save, sync, view, bind, register };
}

test("Discovery is opt-in, deduplicates logins, excludes API keys, unsafe files and secrets", t => {
  const f = setup(t);
  const token = f.save("personal");
  f.save("work"); f.save("third"); f.save("duplicate", "personal");
  writeFileSync(join(f.profileDir, "key.json"), '{"OPENAI_API_KEY":"never-forward"}', { mode: 0o600 });
  writeFileSync(join(f.profileDir, "bad.json"), "{never-forward", { mode: 0o600 });
  symlinkSync(join(f.profileDir, "personal.json"), join(f.profileDir, "shortcut.json"));
  assert.equal(f.view(), undefined);
  f.sync(); f.sync();
  assert.equal(f.view().profiles.length, 3);
  assert.equal(f.view().skipped, 3);
  const serialized = JSON.stringify(f.view()) + readFileSync(join(f.state, "agent-switch.json"), "utf8");
  assert.ok(!serialized.includes(token));
  assert.doesNotMatch(serialized, /never-forward|refresh_token|access_token|id_token/);
  assert.ok(!existsSync(join(f.state, "agent-switch-homes")));
  assert.throws(() => f.bind("unregistered", f.view().profiles[0]!.id));
  changeAgentSwitch(f.state, f.home, { action: "disconnect" });
  assert.equal(f.view(), undefined);
});

test("Project logins use isolated external auth, never rotate grants or modify Agent Switch", t => {
  const f = setup(t);
  f.sync();
  const homes = new Set<string>();
  for (const name of ["one", "two", "three"]) {
    const token = f.save(name);
    f.register(name);
    const id = f.view().profiles.find(p => p.alias === name)!.id;
    f.bind(name, id);
    const source = join(f.profileDir, name + ".json");
    const before = readFileSync(source);
    const home = agentSwitchLaunch(f.state, f.home, name)!;
    homes.add(home);
    const path = join(home, "auth.json");
    assert.equal(statSync(path).mode & 0o777, 0o600);
    assert.equal(statSync(home).mode & 0o777, 0o700);
    const data = readFileSync(path, "utf8");
    assert.doesNotMatch(data, /never-forward/);
    const auth = JSON.parse(data);
    assert.equal(auth.auth_mode, "chatgptAuthTokens");
    assert.ok(Date.parse(auth.last_refresh));
    assert.equal(auth.tokens.refresh_token, "");
    assert.equal(auth.tokens.access_token, token);
    assert.deepEqual(readFileSync(source), before);
  }
  assert.equal(homes.size, 3);
  assert.ok(!existsSync(join(f.home, ".codex", "auth.json")));
  assert.throws(() => changeAgentSwitch(f.state, f.home, { action: "disconnect" }));
});

test("Rename follows identity, a changed login or expired token blocks launch, unlink clears local access", t => {
  const f = setup(t);
  f.register("a"); f.save("one"); f.sync();
  const id = f.view().profiles[0]!.id;
  f.bind("a", id);
  const path = join(agentSwitchLaunch(f.state, f.home, "a")!, "auth.json");
  renameSync(join(f.profileDir, "one.json"), join(f.profileDir, "renamed.json"));
  const renewed = f.save("renamed", "one", 7200);
  agentSwitchLaunch(f.state, f.home, "a", id);
  assert.equal(JSON.parse(readFileSync(path, "utf8")).tokens.access_token, renewed);
  f.save("renamed", "one", -1);
  assert.throws(() => agentSwitchLaunch(f.state, f.home, "a"), /Refresh/);
  f.save("renamed", "other");
  assert.throws(() => agentSwitchLaunch(f.state, f.home, "a"), /Refresh/);
  f.bind("a", null);
  assert.ok(!existsSync(path));
  assert.throws(() => agentSwitchLaunch(f.state, f.home, "a", id), /changed/);
  assert.equal(agentSwitchLaunch(f.state, f.home, "a"), undefined);
});

test("Default Codex quota follows each linked login, with separate caches and no fallback to global auth", async t => {
  const f = setup(t);
  f.sync();
  const calls: string[] = [];
  const reader = createQuotaReader({ stateDir: f.state, userHome: f.home, fetchImpl: async (_url, init) => {
    calls.push((init!.headers as Record<string, string>).Authorization!);
    return Response.json({ rate_limit: { primary_window: { used_percent: 10, limit_window_seconds: 18000 } } });
  } });
  for (const name of ["one", "two"]) {
    const token = f.save(name);
    f.register(name);
    f.bind(name, f.view().profiles.find(p => p.alias === name)!.id);
    const config = defaultQuotaFallbackConfig();
    config.mode = "priority";
    config.roles.worker.chain = [{ id: "default", lane: "codex/model" }];
    saveProjectQuotaFallback(f.state, name, config);
    await reader.evaluateProjectRole(name, "worker");
    assert.equal(calls.at(-1), "Bearer " + token);
    assert.equal(reader.getCachedCodexSlotQuota(undefined, name)?.fiveHourRemainingPct, 90);
  }
  assert.equal(reader.getCachedCodexSlotQuota(), null);
  unlinkSync(join(f.profileDir, "one.json"));
  await reader.evaluateProjectRole("one", "worker", { force: true });
  assert.equal(reader.getCachedCodexSlotQuota(undefined, "one")?.status, "unavailable");
  assert.equal(calls.length, 2);
});

test("Factory create and open hooks pass the linked home and read the latest access token", t => {
  const f = setup(t);
  const cwd = join(f.dir, "repo");
  mkdirSync(cwd);
  writeFileSync(join(cwd, "README.md"), "fixture");
  gitCommitAll(cwd);
  const project = resolveProject(cwd);
  assert.ok(project.ok);
  writeProjectRegistration(f.state, project.slug, { root: project.root });
  f.save("work"); f.sync();
  const id = f.view().profiles[0]!.id;
  f.bind(project.slug, id);
  const request: AgentCreateRequest = { config: { cwd, provider: "codex", title: "Supervisor" }, metadata: { keep: true } };
  const created = injectRoleOnCreate(request, f.state, f.home);
  assert.ok(created?.env?.CODEX_HOME);
  assert.equal(created.metadata?.factoryAgentSwitchId, id);
  assert.equal(created.metadata?.keep, true);
  const renewed = f.save("work", "work", 7200);
  const opened = injectSessionEnv({ agentId: "test", cwd, provider: "codex", env: {} as Record<string, string>,
    title: "Supervisor", metadata: created.metadata, labels: { seat: "supervisor", project: project.slug } }, f.state, f.home);
  assert.equal(opened?.env.CODEX_HOME, created.env.CODEX_HOME);
  assert.equal(JSON.parse(readFileSync(join(created.env.CODEX_HOME, "auth.json"), "utf8")).tokens.access_token, renewed);
  assert.ok(!JSON.stringify(opened).includes(renewed));
});

test("Agent Switch rejects unsafe runtime paths and sync clears stale grants", t => {
  const f = setup(t);
  f.register("a"); f.save("one"); f.sync();
  const id = f.view().profiles[0]!.id;
  f.bind("a", id);
  const path = join(agentSwitchLaunch(f.state, f.home, "a")!, "auth.json");
  unlinkSync(join(f.profileDir, "one.json"));
  f.sync();
  assert.ok(!existsSync(path));
  const target = join(f.home, "other");
  writeFileSync(target, "unchanged");
  symlinkSync(target, path);
  f.save("renamed", "one");
  assert.throws(() => agentSwitchLaunch(f.state, f.home, "a"), /Unsafe/);
  assert.equal(readFileSync(target, "utf8"), "unchanged");
});

test("A missing explicit slot cannot silently borrow a project or global login", async t => {
  const f = setup(t);
  const { resolveSlotCodexHomeEnv } = await import("../plugin/server/roles.ts");
  assert.throws(() => resolveSlotCodexHomeEnv(f.state, "codex", { labels: { factoryAccountSlot: "gone" } }), /missing/);
  const reader = createQuotaReader({ stateDir: f.state, userHome: f.home });
  assert.equal((await reader.readCodexSlotQuota("gone")).error, "Selected Codex slot is missing.");
});
