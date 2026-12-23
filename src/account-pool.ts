/**
 * Machine-wide Codex Account Pool store (pure Node, zero `@getpaseo/*` imports).
 *
 * Manages `<stateDir>/accounts.json` and isolated per-account `CODEX_HOME`
 * directories under `<stateDir>/accounts/codex/<id>`. Each slot keeps its own
 * `auth.json` (mode 0600) and sqlite state while symlinking shared `config.toml`
 * and `skills` from the user's primary `~/.codex` when present.
 *
 * OAuth tokens (`access_token`, `refresh_token`, `id_token`) are NEVER logged,
 * returned, or persisted into `accounts.json`.
 */
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { homedir } from "node:os";
import { join, relative, resolve, sep } from "node:path";
import { FactoryError } from "./errors.ts";
import { writeDurableFile } from "./history-stage.ts";
import { atomicJson, readOptionalJson } from "./json-store.ts";

export type AccountProviderKind = "codex";

export interface CodexAccountSlot {
  id: string;
  provider: "codex";
  label: string;
  codexHome: string;
  email?: string | null;
  plan?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface AccountPoolFile {
  version: 1;
  accounts: Record<string, CodexAccountSlot>;
}

const ACCOUNT_ID_PATTERN = /^[a-z0-9][a-z0-9-_]{0,47}$/;
const SHARED_CODEX_ENTRIES = ["config.toml", "skills"] as const;

export function accountPoolPath(stateDir: string): string {
  return join(stateDir, "accounts.json");
}

export function codexAccountsRootDir(stateDir: string): string {
  return join(stateDir, "accounts", "codex");
}

export function codexAccountHomeDir(stateDir: string, id: string): string {
  return join(codexAccountsRootDir(stateDir), assertValidAccountId(id));
}

export function normalizeAccountId(raw: string): string {
  const normalized = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48)
    .replace(/-+$/, "");
  return normalized;
}

export function assertValidAccountId(raw: string): string {
  const id = raw.trim();
  if (!ACCOUNT_ID_PATTERN.test(id)) {
    throw new FactoryError(
      "invalid-account-id",
      `account id "${raw}" must match [a-z0-9][a-z0-9-_]{0,47}`,
    );
  }
  return id;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Decodes non-secret identity claims (`email`, `plan`) from a Codex `auth.json`
 * object without returning or exposing any token strings.
 */
export function extractCodexIdentityFromAuth(raw: unknown): { email: string | null; plan: string | null } {
  if (!isPlainObject(raw)) return { email: null, plan: null };
  const tokens = isPlainObject(raw.tokens) ? raw.tokens : undefined;
  const idToken = typeof tokens?.id_token === "string" ? tokens.id_token : undefined;
  if (!idToken) return { email: null, plan: null };
  const parts = idToken.split(".");
  if (parts.length < 2 || !parts[1]) return { email: null, plan: null };
  try {
    const json = Buffer.from(parts[1], "base64url").toString("utf8");
    const payload = JSON.parse(json) as Record<string, unknown>;
    const email = typeof payload.email === "string" && payload.email.trim() !== "" ? payload.email.trim() : null;
    const authClaim = isPlainObject(payload["https://api.openai.com/auth"])
      ? payload["https://api.openai.com/auth"]
      : undefined;
    const rawPlan =
      (typeof authClaim?.chatgpt_plan_type === "string" ? authClaim.chatgpt_plan_type : undefined) ??
      (typeof payload.plan_type === "string" ? payload.plan_type : undefined);
    const plan = rawPlan && rawPlan.trim() !== "" ? rawPlan.trim() : null;
    return { email, plan };
  } catch {
    return { email: null, plan: null };
  }
}

export function readCodexAuthMetadata(codexHome: string): {
  hasAuth: boolean;
  email: string | null;
  plan: string | null;
} {
  const authPath = join(codexHome, "auth.json");
  if (!existsSync(authPath)) return { hasAuth: false, email: null, plan: null };
  try {
    const parsed = JSON.parse(readFileSync(authPath, "utf8")) as unknown;
    const hasAccessToken =
      isPlainObject(parsed) &&
      isPlainObject(parsed.tokens) &&
      typeof parsed.tokens.access_token === "string" &&
      parsed.tokens.access_token.trim() !== "";
    const hasApiKey =
      isPlainObject(parsed) && typeof parsed.OPENAI_API_KEY === "string" && parsed.OPENAI_API_KEY.trim() !== "";
    const identity = extractCodexIdentityFromAuth(parsed);
    return {
      hasAuth: hasAccessToken || hasApiKey,
      email: identity.email,
      plan: identity.plan,
    };
  } catch {
    return { hasAuth: false, email: null, plan: null };
  }
}

export function readAccountPool(stateDir: string): AccountPoolFile {
  const path = accountPoolPath(stateDir);
  const raw = readOptionalJson(path, "accounts-unreadable");
  if (raw === undefined) return { version: 1, accounts: {} };
  if (!isPlainObject(raw) || !isPlainObject(raw.accounts)) {
    throw new FactoryError("accounts-unreadable", `${path} must contain an "accounts" object`);
  }
  const accounts: Record<string, CodexAccountSlot> = {};
  for (const [id, entry] of Object.entries(raw.accounts)) {
    if (!ACCOUNT_ID_PATTERN.test(id) || !isPlainObject(entry)) continue;
    if (entry.provider !== "codex") continue;
    if (typeof entry.codexHome !== "string" || entry.codexHome.trim() === "") continue;
    const label = typeof entry.label === "string" && entry.label.trim() !== "" ? entry.label.trim() : id;
    const createdAt = typeof entry.createdAt === "string" ? entry.createdAt : new Date(0).toISOString();
    const updatedAt = typeof entry.updatedAt === "string" ? entry.updatedAt : createdAt;
    accounts[id] = {
      id,
      provider: "codex",
      label,
      codexHome: entry.codexHome,
      email: typeof entry.email === "string" ? entry.email : null,
      plan: typeof entry.plan === "string" ? entry.plan : null,
      createdAt,
      updatedAt,
    };
  }
  return { version: 1, accounts };
}

function writeAccountPool(stateDir: string, pool: AccountPoolFile): void {
  atomicJson(accountPoolPath(stateDir), pool);
}

export function listCodexAccounts(stateDir: string): CodexAccountSlot[] {
  const pool = readAccountPool(stateDir);
  return Object.values(pool.accounts).sort((a, b) =>
    a.label < b.label ? -1 : a.label > b.label ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
  );
}

export function getCodexAccount(stateDir: string, id: string): CodexAccountSlot | undefined {
  const trimmed = id.trim();
  if (!ACCOUNT_ID_PATTERN.test(trimmed)) return undefined;
  return readAccountPool(stateDir).accounts[trimmed];
}

function pathExistsOrSymlink(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * Creates `<stateDir>/accounts/codex/<id>` (0700) and symlinks shared
 * `config.toml` and `skills` from `sourceCodexHome` when present.
 */
export function ensureCodexSlotDir(
  stateDir: string,
  id: string,
  sourceCodexHome: string = process.env.CODEX_HOME || join(homedir(), ".codex"),
): string {
  const slotDir = codexAccountHomeDir(stateDir, id);
  mkdirSync(slotDir, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") {
    try {
      chmodSync(slotDir, 0o700);
    } catch {
      // ignore chmod failures on filesystems that disallow it
    }
  }
  const resolvedSource = resolve(sourceCodexHome);
  const resolvedTarget = resolve(slotDir);
  if (resolvedSource !== resolvedTarget && existsSync(resolvedSource)) {
    for (const entry of SHARED_CODEX_ENTRIES) {
      const src = join(resolvedSource, entry);
      const dst = join(resolvedTarget, entry);
      if (existsSync(src) && !pathExistsOrSymlink(dst)) {
        try {
          symlinkSync(src, dst);
        } catch {
          // non-fatal; slot remains usable with its own defaults
        }
      }
    }
  }
  return slotDir;
}

/**
 * Copies `<sourceCodexHome>/auth.json` into an isolated slot directory (0600)
 * and records only non-secret metadata in `<stateDir>/accounts.json`.
 */
export function importCurrentCodexAccount(
  stateDir: string,
  input: { id: string; label?: string; sourceCodexHome?: string; now?: string },
): CodexAccountSlot {
  const id = assertValidAccountId(input.id);
  const sourceCodexHome = input.sourceCodexHome ?? (process.env.CODEX_HOME || join(homedir(), ".codex"));
  const sourceAuthPath = join(sourceCodexHome, "auth.json");
  if (!existsSync(sourceAuthPath)) {
    throw new FactoryError("codex-auth-missing", `no auth.json found at ${sourceAuthPath}`);
  }
  const rawBytes = readFileSync(sourceAuthPath);
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBytes.toString("utf8"));
  } catch {
    throw new FactoryError("codex-auth-invalid", `${sourceAuthPath} is not valid JSON`);
  }
  if (!isPlainObject(parsed)) {
    throw new FactoryError("codex-auth-invalid", `${sourceAuthPath} must contain a JSON object`);
  }
  const hasAccessToken =
    isPlainObject(parsed.tokens) &&
    typeof parsed.tokens.access_token === "string" &&
    parsed.tokens.access_token.trim() !== "";
  const hasApiKey = typeof parsed.OPENAI_API_KEY === "string" && parsed.OPENAI_API_KEY.trim() !== "";
  if (!hasAccessToken && !hasApiKey) {
    throw new FactoryError("codex-auth-invalid", `${sourceAuthPath} contains neither tokens.access_token nor OPENAI_API_KEY`);
  }

  const slotDir = ensureCodexSlotDir(stateDir, id, sourceCodexHome);
  const targetAuthPath = join(slotDir, "auth.json");
  writeDurableFile(targetAuthPath, rawBytes, { mode: 0o600 });

  const identity = extractCodexIdentityFromAuth(parsed);
  const now = input.now ?? new Date().toISOString();
  const pool = readAccountPool(stateDir);
  const existing = pool.accounts[id];
  const slot: CodexAccountSlot = {
    id,
    provider: "codex",
    label: input.label?.trim() ? input.label.trim() : existing?.label ?? id,
    codexHome: slotDir,
    email: identity.email,
    plan: identity.plan,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
  };
  pool.accounts[id] = slot;
  writeAccountPool(stateDir, pool);
  return slot;
}

/**
 * Registers or refreshes a Codex account slot directory (used for fresh
 * `CODEX_HOME=<slotDir> codex login` onboarding).
 */
export function registerCodexAccountSlot(
  stateDir: string,
  input: { id: string; label?: string; codexHome?: string; sourceCodexHome?: string; now?: string },
): CodexAccountSlot {
  const id = assertValidAccountId(input.id);
  const codexHome = input.codexHome ?? ensureCodexSlotDir(stateDir, id, input.sourceCodexHome);
  if (!existsSync(codexHome)) {
    mkdirSync(codexHome, { recursive: true, mode: 0o700 });
  }
  const authMeta = readCodexAuthMetadata(codexHome);
  const now = input.now ?? new Date().toISOString();
  const pool = readAccountPool(stateDir);
  const existing = pool.accounts[id];
  const slot: CodexAccountSlot = {
    id,
    provider: "codex",
    label: input.label?.trim() ? input.label.trim() : existing?.label ?? id,
    codexHome,
    email: authMeta.email ?? existing?.email ?? null,
    plan: authMeta.plan ?? existing?.plan ?? null,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
  };
  pool.accounts[id] = slot;
  writeAccountPool(stateDir, pool);
  return slot;
}

/** Updates cached non-secret metadata (`email`, `plan`) after a quota fetch or login check. */
export function updateCodexAccountMetadata(
  stateDir: string,
  id: string,
  patch: { email?: string | null; plan?: string | null; label?: string; now?: string },
): CodexAccountSlot | undefined {
  const trimmed = id.trim();
  if (!ACCOUNT_ID_PATTERN.test(trimmed)) return undefined;
  const pool = readAccountPool(stateDir);
  const existing = pool.accounts[trimmed];
  if (!existing) return undefined;
  const next: CodexAccountSlot = {
    ...existing,
    ...(patch.label !== undefined && patch.label.trim() !== "" ? { label: patch.label.trim() } : {}),
    ...(patch.email !== undefined ? { email: patch.email } : {}),
    ...(patch.plan !== undefined ? { plan: patch.plan } : {}),
    updatedAt: patch.now ?? new Date().toISOString(),
  };
  pool.accounts[trimmed] = next;
  writeAccountPool(stateDir, pool);
  return next;
}

function isManagedSlotDir(stateDir: string, targetDir: string): boolean {
  const root = resolve(codexAccountsRootDir(stateDir));
  const candidate = resolve(targetDir);
  const rel = relative(root, candidate);
  return rel !== "" && !rel.startsWith("..") && !rel.includes(sep);
}

/** Removes a Codex account slot from `accounts.json` and optionally deletes its managed slot dir. */
export function removeCodexAccount(
  stateDir: string,
  id: string,
  options?: { deleteDir?: boolean },
): boolean {
  const trimmed = id.trim();
  if (!ACCOUNT_ID_PATTERN.test(trimmed)) return false;
  const pool = readAccountPool(stateDir);
  const existing = pool.accounts[trimmed];
  if (!existing) return false;
  delete pool.accounts[trimmed];
  writeAccountPool(stateDir, pool);
  if (options?.deleteDir !== false && isManagedSlotDir(stateDir, existing.codexHome) && existsSync(existing.codexHome)) {
    rmSync(existing.codexHome, { recursive: true, force: true });
  }
  return true;
}

/** Resolves an isolated `CODEX_HOME` path for a registered slot ID, or `undefined` if missing. */
export function resolveCodexHomeForSlot(stateDir: string, slotId: string | null | undefined): string | undefined {
  if (!slotId || slotId.trim() === "") return undefined;
  const slot = getCodexAccount(stateDir, slotId);
  if (!slot) return undefined;
  return existsSync(slot.codexHome) ? slot.codexHome : undefined;
}
