/** Local, opt-in Agent Switch discovery. Only Agent Switch refreshes its OAuth grants.
 * Project links intentionally stay outside the quota fallback chain and lane profiles.
 */
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { FactoryError } from "./core/errors.ts";
import { writeDurableFile } from "./core/history-stage.ts";
import { atomicJson, readOptionalJson } from "./core/json-store.ts";
import { listProjectRegistrations } from "./core/project.ts";
import type { AgentSwitchView } from "../shared/view.ts";

const identity = z.string().regex(/^[a-f0-9]{32}$/);
const config = z.object({
  version: z.literal(1),
  links: z.array(z.object({ slug: z.string(), id: identity })),
});
const configPath = (state: string) => join(state, "agent-switch.json");
function settings(state: string) {
  const path = configPath(state);
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat && !stat.isFile()) throw new FactoryError("agent-switch-invalid", "Invalid Agent Switch settings path.");
  const raw = readOptionalJson(path);
  if (raw === undefined) return undefined;
  const parsed = config.safeParse(raw);
  if (!parsed.success) throw new FactoryError("agent-switch-invalid", "Invalid Agent Switch settings.");
  return parsed.data;
}

const claims = z.object({
  exp: z.number().optional(),
  email: z.string().email().max(320).optional(),
  sub: z.string().optional(),
  "https://api.openai.com/auth": z.object({
    chatgpt_account_id: z.string().optional(),
    chatgpt_user_id: z.string().optional(),
    chatgpt_plan_type: z.string().regex(/^[a-zA-Z0-9_-]{1,40}$/).optional(),
  }).optional(),
});
function decode(token: string) {
  const parts = token.split(".");
  if (parts.length !== 3) throw new Error("Invalid token format");
  return claims.parse(JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf8")));
}

// Whitelist what can enter Codex. Never spread the source payload or surface parser errors.
const payload = z.object({
  auth_mode: z.literal("chatgpt").nullish(),
  tokens: z.object({ access_token: z.string(), id_token: z.string(), account_id: z.string().optional() }),
});
function readProfile(path: string, alias: string) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > 128 * 1024 ||
      (process.platform !== "win32" && (stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0))) return;
    const { tokens } = payload.parse(JSON.parse(readFileSync(fd, "utf8")));
    const access = decode(tokens.access_token);
    const id = decode(tokens.id_token);
    const a = access["https://api.openai.com/auth"];
    const b = id["https://api.openai.com/auth"];
    const account = a?.chatgpt_account_id;
    const user = a?.chatgpt_user_id ?? access.sub;
    if (!account || !user || !access.exp || !Number.isSafeInteger(access.exp) ||
        (tokens.account_id && tokens.account_id !== account) ||
        (b?.chatgpt_account_id && b.chatgpt_account_id !== account) ||
        (b?.chatgpt_user_id && a?.chatgpt_user_id && a.chatgpt_user_id !== b.chatgpt_user_id)) return;
    const key = createHash("sha256").update(JSON.stringify([account, user])).digest("hex").slice(0, 32);
    return {
      summary: { id: key, alias, email: id.email ?? access.email ?? null,
        plan: a.chatgpt_plan_type ?? b?.chatgpt_plan_type ?? null, expiresAt: access.exp * 1000 },
      auth: { auth_mode: "chatgptAuthTokens", last_refresh: new Date().toISOString(), tokens: {
        access_token: tokens.access_token, id_token: tokens.id_token, account_id: account, refresh_token: "",
      } },
    };
  } catch {
    return;
  } finally { closeSync(fd); }
}

function discover(home: string) {
  const dir = join(process.env.AGY_PROFILES_DIR?.trim() ||
    join(process.env.XDG_CONFIG_HOME?.trim() || join(home, ".config"), "agy-switcher", "profiles"), "codex");
  const profiles = new Map<string, NonNullable<ReturnType<typeof readProfile>>>();
  let skipped = 0;
  try {
    if (!lstatSync(dir).isDirectory()) throw new Error();
    for (const file of readdirSync(dir).sort()) {
      if (file.startsWith(".") || !file.endsWith(".json")) continue;
      try {
        const alias = file.slice(0, -5);
        if (!alias || alias.length > 100 || /[\x00-\x1f]/.test(alias)) { skipped++; continue; }
        const profile = readProfile(join(dir, file), alias);
        if (!profile) { skipped++; continue; }
        const previous = profiles.get(profile.summary.id);
        if (!previous || previous.summary.expiresAt < profile.summary.expiresAt) profiles.set(profile.summary.id, profile);
      } catch { skipped++; }
    }
  } catch { return { profiles, skipped, unavailable: true }; }
  return { profiles, skipped, unavailable: false };
}

export function agentSwitchView(state: string, home: string): AgentSwitchView | undefined {
  const saved = settings(state);
  if (!saved) return;
  const { profiles, skipped, unavailable } = discover(home);
  const registered = listProjectRegistrations(state);
  const projects = registered.map(({ slug, name }) => ({
    slug, name: name || slug, profileId: saved.links.find(link => link.slug === slug)?.id ?? null,
  }));
  for (const link of saved.links) {
    if (!projects.some(p => p.slug === link.slug)) {
      projects.push({ slug: link.slug, name: link.slug + " (removed)", profileId: link.id });
    }
  }
  return {
    profiles: Array.from(profiles.values(), p => p.summary), skipped, unavailable,
    projects,
  };
}

export function linkedProfileId(state: string, slug: string) {
  return settings(state)?.links.find(link => link.slug === slug)?.id;
}

function requireProfile(home: string, id: string) {
  const profile = discover(home).profiles.get(id);
  if (!profile || profile.summary.expiresAt <= Date.now() + 60_000) {
    throw new FactoryError("agent-switch-unavailable", "Linked login unavailable. Refresh this account in Agent Switch, then sync again.");
  }
  return profile;
}

function privateHome(state: string, slug: string, id: string, create: boolean) {
  const project = createHash("sha256").update(slug).digest("hex").slice(0, 32);
  let path = state;
  for (const part of ["agent-switch-homes", project, identity.parse(id)]) {
    path = join(path, part);
    if (create) mkdirSync(path, { recursive: true, mode: 0o700 });
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat && !create) return;
    if (!stat?.isDirectory() || (process.platform !== "win32" && (stat.uid !== process.getuid?.() || (stat.mode & 0o077)))) {
      throw new FactoryError("agent-switch-home", "Unsafe Agent Switch runtime directory.");
    }
  }
  return path;
}

function clearAccess(state: string, slug: string, id: string) {
  const dir = privateHome(state, slug, id, false);
  if (dir) {
    try { unlinkSync(join(dir, "auth.json")); }
    catch (err) { if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err; }
  }
}

export type AgentSwitchCommand = { action: "sync" | "disconnect" } |
  { action: "bind"; slug: string; profileId: string | null };

export function changeAgentSwitch(state: string, home: string, input: AgentSwitchCommand) {
  const current = settings(state);
  const saved = current ?? { version: 1 as const, links: [] };
  if (input.action === "disconnect") {
    if (saved.links.length) throw new FactoryError("agent-switch-linked", "Unlink projects before disconnecting.");
    if (current) unlinkSync(configPath(state));
    return;
  }
  if (input.action === "bind") {
    if (!current || (input.profileId !== null && !listProjectRegistrations(state).some(p => p.slug === input.slug))) {
      throw new FactoryError("agent-switch-project", "Sync first and choose a registered project.");
    }
    if (input.profileId) requireProfile(home, input.profileId);
    const previous = saved.links.find(link => link.slug === input.slug);
    if (previous && previous.id !== input.profileId) {
      clearAccess(state, input.slug, previous.id);
    }
    saved.links = saved.links.filter(link => link.slug !== input.slug);
    if (input.profileId) saved.links.push({ slug: input.slug, id: input.profileId });
  }
  if (input.action === "sync" && saved.links.length) {
    const { profiles } = discover(home);
    for (const { slug, id } of saved.links) {
      if ((profiles.get(id)?.summary.expiresAt ?? 0) <= Date.now() + 60_000) clearAccess(state, slug, id);
    }
  }
  atomicJson(configPath(state), saved);
}

export function linkedQuotaAuth(home: string, id: string) {
  return requireProfile(home, id).auth;
}

/** The secret projection is local to this project and never enters RPC, metadata, or env. */
export function agentSwitchLaunch(state: string, home: string, slug: string, prior?: string, history = false) {
  const linked = linkedProfileId(state, slug);
  if (!linked && !prior) return;
  if (history && prior) return privateHome(state, slug, prior, false);
  if (prior && linked !== prior) {
    throw new FactoryError("agent-switch-changed", "The project login changed. Start a new Codex seat.");
  }
  if (!linked || history) return;
  const { auth } = requireProfile(home, linked);
  const dir = privateHome(state, slug, linked, true)!;
  for (const file of ["auth.json", "config.toml"]) {
    const stat = lstatSync(join(dir, file), { throwIfNoEntry: false });
    if (stat && !stat.isFile()) throw new FactoryError("agent-switch-home", "Unsafe Agent Switch runtime file.");
  }
  const configFile = join(dir, "config.toml");
  if (!lstatSync(configFile, { throwIfNoEntry: false })) {
    writeDurableFile(configFile, 'cli_auth_credentials_store = "file"\n', { mode: 0o600 });
  }
  writeDurableFile(join(dir, "auth.json"), JSON.stringify(auth), { mode: 0o600 });
  return dir;
}
