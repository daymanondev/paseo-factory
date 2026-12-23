import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, lstatSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  accountPoolPath,
  codexAccountHomeDir,
  extractCodexIdentityFromAuth,
  importCurrentCodexAccount,
  listCodexAccounts,
  registerCodexAccountSlot,
  removeCodexAccount,
  resolveCodexHomeForSlot,
} from "../plugin/server/core/account-pool.ts";
import { resolveSlotCodexHomeEnv, sanitizeAgentCreateHookResult } from "../plugin/server/roles.ts";
import { disposeDir, makeTempDir } from "./helpers.ts";

function fakeJwt(payload: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url");
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${header}.${body}.sig`;
}

function makeFakeCodexHome(root: string, email: string, plan = "team", accessToken = "secret-access-token"): string {
  const codexHome = join(root, "source-codex");
  mkdirSync(join(codexHome, "skills"), { recursive: true });
  writeFileSync(join(codexHome, "config.toml"), "# test config\n");
  writeFileSync(join(codexHome, "skills", "demo.md"), "# demo\n");
  writeFileSync(
    join(codexHome, "auth.json"),
    JSON.stringify({
      tokens: {
        access_token: accessToken,
        refresh_token: "secret-refresh-token",
        account_id: "acct-123",
        id_token: fakeJwt({
          email,
          "https://api.openai.com/auth": { chatgpt_plan_type: plan },
        }),
      },
    }),
  );
  return codexHome;
}

test("importCurrentCodexAccount copies auth.json (0600), symlinks config.toml & skills, and never leaks tokens", (t) => {
  const dir = makeTempDir();
  disposeDir(t, dir);
  const stateDir = join(dir, "state");
  const srcHome = makeFakeCodexHome(dir, "buildreamcz@gmail.com", "team", "super-secret-oauth-token");

  const slot = importCurrentCodexAccount(stateDir, {
    id: "anh",
    label: "anh",
    sourceCodexHome: srcHome,
  });

  assert.equal(slot.id, "anh");
  assert.equal(slot.email, "buildreamcz@gmail.com");
  assert.equal(slot.plan, "team");
  assert.equal(slot.codexHome, codexAccountHomeDir(stateDir, "anh"));
  assert.ok(existsSync(join(slot.codexHome, "auth.json")));
  if (process.platform !== "win32") {
    assert.equal(statSync(join(slot.codexHome, "auth.json")).mode & 0o777, 0o600);
  }
  assert.ok(lstatSync(join(slot.codexHome, "config.toml")).isSymbolicLink());
  assert.ok(lstatSync(join(slot.codexHome, "skills")).isSymbolicLink());

  const persisted = readFileSync(accountPoolPath(stateDir), "utf8");
  assert.doesNotMatch(persisted, /super-secret-oauth-token/);
  assert.doesNotMatch(persisted, /secret-refresh-token/);
  assert.doesNotMatch(JSON.stringify(slot), /super-secret-oauth-token/);
});

test("importCurrentCodexAccount rejects missing or invalid auth.json", (t) => {
  const dir = makeTempDir();
  disposeDir(t, dir);
  const stateDir = join(dir, "state");
  const emptyHome = join(dir, "empty");
  mkdirSync(emptyHome, { recursive: true });

  assert.throws(
    () => importCurrentCodexAccount(stateDir, { id: "missing", sourceCodexHome: emptyHome }),
    /codex-auth-missing|no auth\.json/i,
  );

  writeFileSync(join(emptyHome, "auth.json"), JSON.stringify({ nope: true }));
  assert.throws(
    () => importCurrentCodexAccount(stateDir, { id: "bad", sourceCodexHome: emptyHome }),
    /codex-auth-invalid|neither tokens/i,
  );
});

test("registerCodexAccountSlot, listCodexAccounts, resolveCodexHomeForSlot, and removeCodexAccount", (t) => {
  const dir = makeTempDir();
  disposeDir(t, dir);
  const stateDir = join(dir, "state");
  const srcHome = makeFakeCodexHome(dir, "nmtuan8797@gmail.com", "team");

  const slot = registerCodexAccountSlot(stateDir, { id: "tuan1", label: "Tuan 1", sourceCodexHome: srcHome });
  assert.ok(existsSync(slot.codexHome));
  assert.equal(resolveCodexHomeForSlot(stateDir, "tuan1"), slot.codexHome);
  assert.equal(resolveCodexHomeForSlot(stateDir, "nonexistent"), undefined);
  assert.equal(listCodexAccounts(stateDir).length, 1);

  assert.equal(removeCodexAccount(stateDir, "tuan1"), true);
  assert.equal(existsSync(slot.codexHome), false);
  assert.equal(listCodexAccounts(stateDir).length, 0);
  assert.equal(removeCodexAccount(stateDir, "tuan1"), false);
});

test("removeCodexAccount never deletes external unmanaged codexHome directories", (t) => {
  const dir = makeTempDir();
  disposeDir(t, dir);
  const stateDir = join(dir, "state");
  const external = join(dir, "external-codex");
  mkdirSync(external, { recursive: true });
  registerCodexAccountSlot(stateDir, { id: "ext", codexHome: external });

  assert.equal(removeCodexAccount(stateDir, "ext"), true);
  assert.ok(existsSync(external), "external dir must survive removal");
});

test("extractCodexIdentityFromAuth degrades gracefully on malformed JWT", () => {
  assert.deepEqual(extractCodexIdentityFromAuth({ tokens: { id_token: "not-a-jwt" } }), { email: null, plan: null });
  assert.deepEqual(extractCodexIdentityFromAuth(null), { email: null, plan: null });
});

test("resolveSlotCodexHomeEnv and sanitizeAgentCreateHookResult preserve metadata and CODEX_HOME", (t) => {
  const dir = makeTempDir();
  disposeDir(t, dir);
  const stateDir = join(dir, "state");
  const srcHome = makeFakeCodexHome(dir, "buildreamcz@gmail.com", "team");
  const slot = importCurrentCodexAccount(stateDir, { id: "anh", sourceCodexHome: srcHome });

  const envHit = resolveSlotCodexHomeEnv(stateDir, "codex", { labels: { factoryAccountSlot: "anh" } });
  assert.deepEqual(envHit, { slotId: "anh", codexHome: slot.codexHome });

  const fromMeta = resolveSlotCodexHomeEnv(stateDir, "codex", { metadata: { factoryAccountSlot: "anh" } });
  assert.deepEqual(fromMeta, { slotId: "anh", codexHome: slot.codexHome });

  const wrongProvider = resolveSlotCodexHomeEnv(stateDir, "antigravity", { labels: { factoryAccountSlot: "anh" } });
  assert.equal(wrongProvider, undefined);

  const sanitized = sanitizeAgentCreateHookResult({
    config: { cwd: dir, labels: { strip: "me" }, title: "Peer · T-01" },
    env: { CODEX_HOME: slot.codexHome },
    metadata: { factoryAccountSlot: "anh" },
  });
  assert.deepEqual(sanitized.metadata, { factoryAccountSlot: "anh" });
  assert.equal("labels" in (sanitized.config as Record<string, unknown>), false);
});
