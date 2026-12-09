/**
 * The canonical Project identity (v0.0.14, ADR 0010 §1/§5): any directory
 * inside a Git repository resolves to ONE Project — `root` (the top-level
 * checkout `git rev-parse --show-toplevel` names) plus a deterministic
 * `<project-slug> = <basename(root)>-<sha1(realpath(gitCommonDir)).slice(0,6)>`.
 * The basename distinguishes sibling checkouts; the hash anchors the slug to
 * the repository's common git dir, so a linked worktree resolves the main
 * repo's git dir and every checkout of one repository shares the hash half.
 * All per-Project factory state (ledger, reports, gate logs,
 * worktrees, the project's lanes.json override) lives under
 * `<stateDir>/projects/<slug>/` — cross-project pollution is a path bug, then.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, basename, join, parse, resolve } from "node:path";
import { FactoryError } from "./errors.ts";

/** Git plumbing is a fact about the checkout, so it gets the same short leash as the workspace calls. */
const GIT_TIMEOUT_MS = 10_000;

export type ProjectResolution =
  | { ok: true; root: string; gitCommonDir: string; slug: string }
  | { ok: false; reason: string };

export interface BootstrapProjectOptions {
  stateDir?: string;
  userHome?: string;
  paseoHome?: string;
  home?: string;
}

export type BootstrapProjectResolution =
  | {
      ok: true;
      root: string;
      gitCommonDir: string;
      slug: string;
      name: string;
      bootstrapped: boolean;
    }
  | {
      ok: false;
      code: "missing-directory" | "unsafe-directory" | "git-init-failed";
      cwd: string;
      reason: string;
    };

export interface DiscoveredProject {
  slug: string;
  name: string;
  root: string | null;
  commonDir: string;
  missingRoot?: boolean;
  supervisorId: string | null;
  leadId: string | null;
  activeTaskCount: number;
}

function realpathSafe(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

function isUnsafeBootstrapDirectory(target: string, options?: BootstrapProjectOptions): string | null {
  const parsed = parse(target);
  if (target === parsed.root) {
    return `refusing to initialize Git at filesystem root (${target})`;
  }
  const sysHome = homedir();
  if (sysHome !== "" && (target === resolve(sysHome) || target === realpathSafe(sysHome))) {
    return `refusing to initialize Git directly in home directory (${target})`;
  }
  if (typeof options?.userHome === "string" && options.userHome.trim() !== "") {
    const uh = options.userHome.trim();
    if (target === resolve(uh) || target === realpathSafe(uh)) {
      return `refusing to initialize Git directly in user home directory (${target})`;
    }
  }
  const paseoHome = options?.paseoHome ?? options?.home;
  if (typeof paseoHome === "string" && paseoHome.trim() !== "") {
    const ph = paseoHome.trim();
    const resPh = resolve(ph);
    const normPh = realpathSafe(ph);
    if (target === resPh || target === normPh || target.startsWith(`${resPh}/`) || target.startsWith(`${normPh}/`)) {
      return `refusing to initialize Git inside Paseo home directory (${target})`;
    }
  }
  if (typeof options?.stateDir === "string" && options.stateDir.trim() !== "") {
    const sd = options.stateDir.trim();
    const resSd = resolve(sd);
    const normSd = realpathSafe(sd);
    if (target === resSd || target === normSd || target.startsWith(`${resSd}/`) || target.startsWith(`${normSd}/`)) {
      return `refusing to initialize Git inside Factory state directory (${target})`;
    }
  }
  if (target.includes("/plugin-state/paseo-factory")) {
    return `refusing to initialize Git inside Factory state directory (${target})`;
  }
  return null;
}

/**
 * Resolves `cwd` to its canonical Git Project, automatically bootstrapping a
 * greenfield non-Git folder (`git init` + initial empty commit) or an unborn
 * Git repository without `HEAD` so per-Task worktrees work immediately
 * (v0.0.35, ADR 0024). Refuses missing directories, `/`, `$HOME`, and paths
 * inside Factory's internal state directory.
 */
export function resolveOrBootstrapProject(cwd: string, options?: BootstrapProjectOptions): BootstrapProjectResolution {
  if (typeof cwd !== "string" || cwd.trim() === "") {
    return { ok: false, code: "missing-directory", cwd: String(cwd ?? ""), reason: "project directory path cannot be empty" };
  }
  const abs = resolve(cwd.trim());
  if (!existsSync(abs)) {
    return { ok: false, code: "missing-directory", cwd: abs, reason: `directory ${abs} does not exist on disk` };
  }
  try {
    if (!statSync(abs).isDirectory()) {
      return { ok: false, code: "missing-directory", cwd: abs, reason: `${abs} is not a directory` };
    }
  } catch (err) {
    return { ok: false, code: "missing-directory", cwd: abs, reason: err instanceof Error ? err.message : String(err) };
  }
  const target = realpathSafe(abs);
  const unsafeReason = isUnsafeBootstrapDirectory(target, options) ?? isUnsafeBootstrapDirectory(abs, options);
  if (unsafeReason !== null) {
    return { ok: false, code: "unsafe-directory", cwd: target, reason: unsafeReason };
  }

  let resolved = resolveProject(target);
  let bootstrapped = false;
  if (!resolved.ok) {
    try {
      execFileSync("git", ["init"], {
        cwd: target,
        encoding: "utf8",
        timeout: GIT_TIMEOUT_MS,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (err) {
      const stderr = (err as { stderr?: unknown }).stderr;
      const first = typeof stderr === "string" && stderr.trim() !== "" ? stderr.trim().split("\n")[0] : "";
      return {
        ok: false,
        code: "git-init-failed",
        cwd: target,
        reason: first !== "" ? first : err instanceof Error ? err.message : String(err),
      };
    }
    bootstrapped = true;
    resolved = resolveProject(target);
    if (!resolved.ok) {
      return { ok: false, code: "git-init-failed", cwd: target, reason: resolved.reason };
    }
  } else {
    const unsafeRootReason =
      isUnsafeBootstrapDirectory(realpathSafe(resolved.root), options) ??
      isUnsafeBootstrapDirectory(resolve(resolved.root), options);
    if (unsafeRootReason !== null) {
      return { ok: false, code: "unsafe-directory", cwd: resolved.root, reason: unsafeRootReason };
    }
  }

  let hasHead = false;
  try {
    execFileSync("git", ["rev-parse", "--verify", "HEAD"], {
      cwd: resolved.root,
      encoding: "utf8",
      timeout: GIT_TIMEOUT_MS,
      stdio: ["ignore", "pipe", "pipe"],
    });
    hasHead = true;
  } catch {
    hasHead = false;
  }

  if (!hasHead) {
    try {
      try {
        const existingEmail = execFileSync("git", ["config", "--get", "user.email"], {
          cwd: resolved.root,
          encoding: "utf8",
          timeout: GIT_TIMEOUT_MS,
          stdio: ["ignore", "pipe", "pipe"],
        }).trim();
        if (!existingEmail) throw new Error("empty user.email");
      } catch {
        execFileSync("git", ["config", "user.name", "Factory"], {
          cwd: resolved.root,
          timeout: GIT_TIMEOUT_MS,
          stdio: ["ignore", "pipe", "pipe"],
        });
        execFileSync("git", ["config", "user.email", "factory@local"], {
          cwd: resolved.root,
          timeout: GIT_TIMEOUT_MS,
          stdio: ["ignore", "pipe", "pipe"],
        });
      }
      execFileSync(
        "git",
        ["-c", "user.name=Factory", "-c", "user.email=factory@local", "commit", "--allow-empty", "-m", "chore: initialize repository"],
        {
          cwd: resolved.root,
          encoding: "utf8",
          timeout: GIT_TIMEOUT_MS,
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      bootstrapped = true;
    } catch (err) {
      const stderr = (err as { stderr?: unknown }).stderr;
      const first = typeof stderr === "string" && stderr.trim() !== "" ? stderr.trim().split("\n")[0] : "";
      return {
        ok: false,
        code: "git-init-failed",
        cwd: resolved.root,
        reason: first !== "" ? first : err instanceof Error ? err.message : String(err),
      };
    }
  }

  return {
    ok: true,
    root: resolved.root,
    gitCommonDir: resolved.gitCommonDir,
    slug: resolved.slug,
    name: basename(resolved.root) || resolved.slug,
    bootstrapped,
  };
}

export const ensureGitRepository = resolveOrBootstrapProject;

/**
 * Resolves the canonical Project of `cwd` — any directory inside a Git
 * repository. Runs `git rev-parse --show-toplevel --git-common-dir` (the
 * common dir follows a linked worktree back to the main repository's git
 * dir), then hashes its realpath: `slug = <basename(root)>-<sha1(...).slice(0,6)>`.
 * A directory git cannot answer for is a named refusal, never a guess —
 * project-scoped state is opt-in on a resolved slug, so nothing downstream
 * falls back to a made-up identity.
 */
export function resolveProject(cwd: string): ProjectResolution {
  let stdout: string;
  try {
    stdout = execFileSync("git", ["rev-parse", "--show-toplevel", "--git-common-dir"], {
      cwd,
      encoding: "utf8",
      timeout: GIT_TIMEOUT_MS,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (err) {
    const stderr = (err as { stderr?: unknown }).stderr;
    const first = typeof stderr === "string" && stderr.trim() !== "" ? stderr.trim().split("\n")[0] : "";
    return { ok: false, reason: first !== "" ? first : err instanceof Error ? err.message : String(err) };
  }
  const lines = stdout.trim().split("\n");
  const root = lines[0]?.trim() ?? "";
  const commonDirRaw = lines[1]?.trim() ?? "";
  if (root === "" || commonDirRaw === "") {
    return { ok: false, reason: `git did not answer --show-toplevel --git-common-dir for ${cwd}` };
  }
  // The common dir may be relative (`.git` for a main checkout) — and git
  // prints it relative to the INVOCATION cwd (`../.git` from a
  // subdirectory), so resolve against cwd, not the toplevel, before taking
  // its physical path.
  const commonDirAbs = isAbsolute(commonDirRaw) ? commonDirRaw : resolve(cwd, commonDirRaw);
  let gitCommonDir: string;
  try {
    gitCommonDir = realpathSync(commonDirAbs);
  } catch {
    return { ok: false, reason: `the git common dir ${commonDirAbs} of ${root} does not exist on disk` };
  }
  const hash = createHash("sha1").update(gitCommonDir).digest("hex").slice(0, 6);
  return { ok: true, root, gitCommonDir, slug: `${basename(root)}-${hash}` };
}

/** Where one Project's isolated factory state lives — `<stateDir>/projects/<slug>/`. */
export function projectStateDir(stateDir: string, projectSlug: string): string {
  return join(stateDir, "projects", projectSlug);
}

// ---- the Per-Project Lead notebook (v0.1.0, ADR 0048 §3) ---------------------------------------

/** The Lead notebook's filename — always `<projectStateDir>/notebook.md`, never inside `<project-root>`. */
export const PROJECT_NOTEBOOK_FILENAME = "notebook.md";

/** The notebook's line cap: bounded so it can never overflow a Seat kickoff packet or Retro digest. */
export const PROJECT_NOTEBOOK_MAX_LINES = 80;

/** The notebook's UTF-8 byte cap (`<= 4 KB`). */
export const PROJECT_NOTEBOOK_MAX_BYTES = 4096;

/** Where one Project's Lead notebook lives — `<stateDir>/projects/<slug>/notebook.md`. */
export function projectNotebookPath(stateDir: string, projectSlug: string): string {
  return join(projectStateDir(stateDir, projectSlug), PROJECT_NOTEBOOK_FILENAME);
}

/**
 * Reads the Per-Project Lead notebook: `undefined` when the file is missing,
 * empty, or unreadable (never throws); otherwise the content truncated
 * deterministically to at most `PROJECT_NOTEBOOK_MAX_LINES` lines and
 * `PROJECT_NOTEBOOK_MAX_BYTES` UTF-8 bytes, with byte truncation backing off
 * to the last complete character boundary so a multi-byte character is never
 * split mid-sequence.
 *
 * Since v0.5.0 (ADR 0052 Decision 1) a known `projectRoot` first promotes any
 * legacy untracked `<project-root>/.scratch/notebook.md` into the canonical
 * notebook — OS-sandboxed Lead seats (codex Seatbelt) wrote there when the
 * plugin state dir was unwritable, and the untracked copy otherwise dirties
 * the working tree before `landTaskWorktree`'s clean-tree check.
 */
export function readProjectNotebook(stateDir: string, projectSlug: string, projectRoot?: string): string | undefined {
  if (projectRoot !== undefined && projectRoot.trim() !== "") {
    syncLegacyScratchNotebook(stateDir, projectSlug, projectRoot);
  }
  let raw: string;
  try {
    raw = readFileSync(projectNotebookPath(stateDir, projectSlug), "utf8");
  } catch {
    return undefined;
  }
  if (raw.trim() === "") return undefined;
  const byLines = raw.split("\n").slice(0, PROJECT_NOTEBOOK_MAX_LINES).join("\n");
  const bytes = Buffer.from(byLines, "utf8");
  if (bytes.length <= PROJECT_NOTEBOOK_MAX_BYTES) return byLines;
  let cut = PROJECT_NOTEBOOK_MAX_BYTES;
  while (cut > 0 && (bytes[cut]! & 0b1100_0000) === 0b1000_0000) cut -= 1; // back off partial sequences
  return bytes.subarray(0, cut).toString("utf8");
}

/** What one promotion pass found and did — the file system stays the observable. */
export interface LegacyNotebookSync {
  /** True when the legacy copy's bytes replaced (or initialized) the canonical notebook. */
  promoted: boolean;
  /** True when an untracked working-tree copy existed and was unlinked. */
  unlinked: boolean;
}

/**
 * Promotes a legacy untracked `<project-root>/.scratch/notebook.md` into the
 * canonical `<projectStateDir>/notebook.md` (v0.5.0, ADR 0052 Decision 1):
 * when the canonical notebook is absent or older than the legacy copy, its
 * bytes are copied verbatim — no schema gate, the legacy file is a Lead's
 * already-lived notebook, not a fresh write — and the working-tree copy is
 * ALWAYS unlinked afterwards so a clean-tree check (`landCleanly`) never sees
 * `?? .scratch/notebook.md` and `lead_accept_task` never fails with
 * `pending-conflict`. An already-clean project (no legacy file) is a no-op,
 * and an unexpected filesystem failure reports `{promoted: false, unlinked:
 * false}` instead of throwing — a failed promotion must never take the
 * landing down with it; the clean-tree check then reports the file honestly.
 */
export function syncLegacyScratchNotebook(
  stateDir: string,
  projectSlug: string,
  projectRoot: string,
): LegacyNotebookSync {
  const legacy = join(projectRoot, ".scratch", PROJECT_NOTEBOOK_FILENAME);
  if (!existsSync(legacy)) return { promoted: false, unlinked: false };
  try {
    const canonical = projectNotebookPath(stateDir, projectSlug);
    const promote = !existsSync(canonical) || statSync(legacy).mtimeMs > statSync(canonical).mtimeMs;
    if (promote) {
      mkdirSync(projectStateDir(stateDir, projectSlug), { recursive: true });
      copyFileSync(legacy, canonical);
    }
    unlinkSync(legacy);
    return { promoted: promote, unlinked: true };
  } catch {
    return { promoted: false, unlinked: false };
  }
}

// ---- the plugin-owned notebook writer (v0.5.0, ADR 0052 Decision 1) ---------------------------

/** The Recurrence Guard table's active-row cap — the `seatworks` graduation law's ceiling. */
export const PROJECT_NOTEBOOK_MAX_GUARD_ROWS = 12;

/** The two fixed section headings every persisted notebook must carry. */
const PROJECT_NOTEBOOK_REQUIRED_HEADINGS = ["## 1. Verification & Run Recipe", "## 2. Recurrence Guard"] as const;

/**
 * Counts the Recurrence Guard table's ACTIVE rows: `|`-rows after the
 * `## 2. Recurrence Guard` heading (a following heading ends the section),
 * minus markdown separator rows and the table's single header row — the
 * ceiling grades guard ENTRIES, not table scaffolding.
 */
function notebookGuardRows(content: string): number {
  const lines = content.split("\n");
  const start = lines.findIndex((line) => line.trim().startsWith(PROJECT_NOTEBOOK_REQUIRED_HEADINGS[1]!));
  if (start === -1) return 0;
  const rows: string[] = [];
  for (const line of lines.slice(start + 1)) {
    const trimmed = line.trim();
    if (trimmed === "") continue;
    if (trimmed.startsWith("#")) break;
    if (trimmed.startsWith("|")) rows.push(trimmed);
  }
  const active = rows.filter((row) => !/^\|[\s:|-]+\|?$/.test(row));
  return Math.max(0, active.length - 1);
}

/**
 * The plugin's single-writer notebook persist (v0.5.0, ADR 0052 Decision 1):
 * validates BEFORE writing — both required headings present, `<= 80` lines,
 * `<= 4,096` UTF-8 bytes, `<= 12` active Recurrence Guard rows — then writes
 * the content verbatim to `<projectStateDir>/notebook.md` (never inside
 * `<project-root>`, never truncated: an over-limit write refuses with
 * `notebook-limit-exceeded` naming the exact counts and instructing the Lead
 * to fold/graduate rows; a malformed one refuses with
 * `notebook-schema-invalid`). A known `projectRoot` also unlinks any legacy
 * untracked `.scratch/notebook.md` — the fresh canonical write supersedes it.
 * Returns the canonical path written.
 */
export function writeProjectNotebook(
  stateDir: string,
  content: string,
  projectSlug: string,
  projectRoot?: string,
): string {
  const missing = PROJECT_NOTEBOOK_REQUIRED_HEADINGS.filter(
    (heading) => !content.split("\n").some((line) => line.trim().startsWith(heading)),
  );
  if (missing.length > 0) {
    throw new FactoryError("notebook-schema-invalid", `notebook missing required heading(s): ${missing.join(", ")}`);
  }
  const lines = content.split("\n").length;
  const bytes = Buffer.byteLength(content, "utf8");
  const guardRows = notebookGuardRows(content);
  const over: string[] = [];
  if (lines > PROJECT_NOTEBOOK_MAX_LINES) over.push(`${lines} lines (max ${PROJECT_NOTEBOOK_MAX_LINES})`);
  if (bytes > PROJECT_NOTEBOOK_MAX_BYTES) over.push(`${bytes} UTF-8 bytes (max ${PROJECT_NOTEBOOK_MAX_BYTES})`);
  if (guardRows > PROJECT_NOTEBOOK_MAX_GUARD_ROWS) over.push(`${guardRows} Recurrence Guard rows (max ${PROJECT_NOTEBOOK_MAX_GUARD_ROWS})`);
  if (over.length > 0) {
    throw new FactoryError(
      "notebook-limit-exceeded",
      `notebook over the persisted limits: ${over.join(", ")} — fold rows that share one Cause → Effect mechanism, retire verified rows whose fix held 3 waves, and expire stale observed (1x) rows after 5 waves instead of truncating the bottom of the table`,
    );
  }
  const target = projectNotebookPath(stateDir, projectSlug);
  mkdirSync(projectStateDir(stateDir, projectSlug), { recursive: true });
  writeFileSync(target, content);
  // The fresh canonical write supersedes any legacy working-tree copy: the
  // sync pass only unlinks here (the canonical bytes are now the newest).
  if (projectRoot !== undefined && projectRoot.trim() !== "") {
    syncLegacyScratchNotebook(stateDir, projectSlug, projectRoot);
  }
  return target;
}

/**
 * The project registry (v0.0.14, ADR 0010 §1/§5, promoted into the core in
 * v0.0.18): every project the factory has seated records its identity in
 * `<stateDir>/projects/<slug>/project.json` — the durable `<project-slug>` →
 * `<project-root>` binding the surface's Project Selector lists and the
 * session-open env injection matches seat agent ids against. The registry is
 * a cache of identities the ledger and the daemon already hold; a missing or
 * corrupt file degrades to discovery from live seat agents, never to a wrong
 * guess.
 */

/**
 * The Lead rotation state machine's three states (v0.0.20, ADR 0013 §5):
 * `normal` — the mailbox drains per ticket 06; `rotation_pending` — the Lead
 * crossed `LEAD_ROTATE_TOKENS` mid-turn and the boundary waits; `handing_over`
 * — the mailbox is locked (arriving mail holds as `mail_queued`) while the
 * outgoing Lead runs its one Handoff Extraction turn and the successor spawns.
 * The state lives in `project.json` — absent reads as `normal`.
 */
export type LeadRotationState = "normal" | "rotation_pending" | "handing_over";

/**
 * The released-Supervisor records (v0.6.1, ADR 0057 §4): when a Supervisor
 * whose live Lead is still PARENTED to it (pre-v0.6.1 parentage, read from
 * the daemon row's `parentAgentId`) is replaced, the old Supervisor is
 * released — its binding clears but it is never archived, because a Paseo
 * archive would cascade onto the parented Lead. Each record names the Lead id
 * the archive waits on; that Lead's own next handoff (or its outside archive,
 * through the lost-Lead door) archives the released Supervisor and clears the
 * record. The registration carries a LIST because the duplicate-supervisor
 * anomaly (two live Supervisor seat agents, each parented to its own Lead —
 * the state the ensure sweep normally prevents) can release more than one at
 * a time; every record settles independently on its own Lead. Lives in
 * `project.json`, so it survives plugin restarts.
 */
export interface ReleasedSupervisor {
  agentId: string;
  waitingOnLead: string;
  releasedAt: string;
}

/** One project's registry entry — the root binding plus the seat agent ids, when seats live. */
export interface ProjectRegistration {
  slug: string;
  root: string;
  name?: string;
  commonDir?: string;
  supervisor?: string;
  lead?: string;
  /** The released-Supervisor records (v0.6.1, ADR 0057 §4) — absent when no release is pending. */
  releasedSupervisors?: ReleasedSupervisor[];
  /** The Lead rotation state's durable record (v0.0.20, ADR 0013 §5) — absent reads as "normal". */
  rotationState?: LeadRotationState;
  /** When the current handoff was requested (ISO 8601) — stamped entering "handing_over", cleared on reset. */
  handoffRequestedAt?: string;
  /** The Project's Paseo workspace id (v0.0.23, ADR 0015 §6). */
  workspaceId?: string;
  /** The Project's Paseo project id (v0.0.23, ADR 0015 §6). */
  paseoProjectId?: string;
  /** Active Task worktree Paseo workspace ids keyed by task id (v0.0.23, ADR 0015 §6). */
  taskWorkspaces?: Record<string, string>;
  /** Normal-chat agent ids that invoked `supervisor_dispatch` for this Project (v0.0.24, ADR 0015 §5). */
  dispatchers?: string[];
  /** Owning Product slug when this Project belongs to a Multi-Repo Product (ADR 0085). */
  productSlug?: string;
  /** Latest Product `topologyRevision` already delivered to this Project's Lead mailbox (ADR 0085). */
  deliveredTopologyRevision?: number;
}

const LEAD_ROTATION_STATES: readonly string[] = ["normal", "rotation_pending", "handing_over"];

/** Reads `<stateDir>/projects/<slug>/project.json` — undefined when the project has no registry yet. */
export function readProjectRegistration(stateDir: string, slug: string): ProjectRegistration | undefined {
  const path = join(projectStateDir(stateDir, slug), "project.json");
  if (!existsSync(path)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<ProjectRegistration>;
    if (typeof parsed.root !== "string" || parsed.root === "") return undefined;
    const taskWorkspaces: Record<string, string> = {};
    if (parsed.taskWorkspaces !== undefined && parsed.taskWorkspaces !== null && typeof parsed.taskWorkspaces === "object" && !Array.isArray(parsed.taskWorkspaces)) {
      for (const [task, wsId] of Object.entries(parsed.taskWorkspaces)) {
        if (typeof wsId === "string" && wsId !== "") taskWorkspaces[task] = wsId;
      }
    }
    const dispatchers: string[] = [];
    if (Array.isArray(parsed.dispatchers)) {
      for (const id of parsed.dispatchers) {
        if (typeof id === "string" && id.trim() !== "" && !dispatchers.includes(id.trim())) {
          dispatchers.push(id.trim());
        }
      }
    }
    // The released-Supervisor list (v0.6.1, ADR 0057 §4). A legacy singular
    // `releasedSupervisor` object (the pre-review v0.6.1 dev shape) migrates
    // into the list; entries validate field by field and dedupe by agent id.
    const releasedSupervisors: ReleasedSupervisor[] = [];
    const rawReleases: unknown[] = [
      ...(Array.isArray(parsed.releasedSupervisors) ? parsed.releasedSupervisors : []),
      ...((parsed as { releasedSupervisor?: unknown }).releasedSupervisor !== null &&
      typeof (parsed as { releasedSupervisor?: unknown }).releasedSupervisor === "object" &&
      !Array.isArray((parsed as { releasedSupervisor?: unknown }).releasedSupervisor)
        ? [(parsed as { releasedSupervisor?: unknown }).releasedSupervisor]
        : []),
    ];
    for (const rawRelease of rawReleases) {
      if (rawRelease === null || typeof rawRelease !== "object" || Array.isArray(rawRelease)) continue;
      const candidate = rawRelease as { agentId?: unknown; waitingOnLead?: unknown; releasedAt?: unknown };
      if (
        typeof candidate.agentId === "string" && candidate.agentId !== "" &&
        typeof candidate.waitingOnLead === "string" && candidate.waitingOnLead !== "" &&
        typeof candidate.releasedAt === "string" && candidate.releasedAt !== "" &&
        !releasedSupervisors.some((record) => record.agentId === candidate.agentId)
      ) {
        releasedSupervisors.push(candidate as ReleasedSupervisor);
      }
    }
    return {
      slug,
      root: parsed.root,
      ...(typeof parsed.name === "string" && parsed.name !== "" ? { name: parsed.name } : {}),
      ...(typeof parsed.commonDir === "string" && parsed.commonDir !== "" ? { commonDir: parsed.commonDir } : {}),
      ...(typeof parsed.supervisor === "string" && parsed.supervisor !== "" ? { supervisor: parsed.supervisor } : {}),
      ...(typeof parsed.lead === "string" && parsed.lead !== "" ? { lead: parsed.lead } : {}),
      ...(releasedSupervisors.length > 0 ? { releasedSupervisors } : {}),
      ...(typeof parsed.rotationState === "string" && LEAD_ROTATION_STATES.includes(parsed.rotationState)
        ? { rotationState: parsed.rotationState as LeadRotationState }
        : {}),
      ...(typeof parsed.handoffRequestedAt === "string" && parsed.handoffRequestedAt !== "" ? { handoffRequestedAt: parsed.handoffRequestedAt } : {}),
      ...(typeof parsed.workspaceId === "string" && parsed.workspaceId !== "" ? { workspaceId: parsed.workspaceId } : {}),
      ...(typeof parsed.paseoProjectId === "string" && parsed.paseoProjectId !== "" ? { paseoProjectId: parsed.paseoProjectId } : {}),
      ...(Object.keys(taskWorkspaces).length > 0 ? { taskWorkspaces } : {}),
      ...(dispatchers.length > 0 ? { dispatchers } : {}),
      ...(typeof parsed.productSlug === "string" && parsed.productSlug !== "" ? { productSlug: parsed.productSlug } : {}),
      ...(typeof parsed.deliveredTopologyRevision === "number" && Number.isInteger(parsed.deliveredTopologyRevision) && parsed.deliveredTopologyRevision >= 0
        ? { deliveredTopologyRevision: parsed.deliveredTopologyRevision }
        : {}),
    };
  } catch {
    return undefined; // a corrupt file is ignored, not trusted
  }
}

function registrationPath(stateDir: string, slug: string): string {
  return join(projectStateDir(stateDir, slug), "project.json");
}

/**
 * Writes/updates one project's registration — merge by field: a string sets
 * the seat id, `null` clears it (the rotate/revoke paths), `undefined`
 * leaves it alone. The root binding is always rewritten. The rotation fields
 * (v0.0.20, ADR 0013 §5) follow the same law: a value sets the state (or
 * stamps `handoffRequestedAt`), `null` clears, `undefined` preserves — so
 * `project.json` is the durable rotation-state record.
 */
export function writeProjectRegistration(
  stateDir: string,
  slug: string,
  patch: {
    root: string;
    name?: string | null;
    commonDir?: string | null;
    supervisor?: string | null;
    lead?: string | null;
    /** The full released-Supervisor list (replace semantics): a value sets it, `null` clears it, `undefined` preserves it. */
    releasedSupervisors?: ReleasedSupervisor[] | null;
    rotationState?: LeadRotationState | null;
    handoffRequestedAt?: string | null;
    workspaceId?: string | null;
    paseoProjectId?: string | null;
    taskWorkspaces?: Record<string, string | null> | null;
    dispatchers?: readonly string[] | null;
    productSlug?: string | null;
    deliveredTopologyRevision?: number | null;
  },
): void {
  const prior = readProjectRegistration(stateDir, slug);
  const name = patch.name === null ? undefined : patch.name ?? prior?.name;
  const commonDir = patch.commonDir === null ? undefined : patch.commonDir ?? prior?.commonDir;
  const supervisor = patch.supervisor === null ? undefined : patch.supervisor ?? prior?.supervisor;
  const lead = patch.lead === null ? undefined : patch.lead ?? prior?.lead;
  const releasedSupervisors = patch.releasedSupervisors === null ? undefined : patch.releasedSupervisors ?? prior?.releasedSupervisors;
  const rotationState = patch.rotationState === null ? undefined : patch.rotationState ?? prior?.rotationState;
  const handoffRequestedAt = patch.handoffRequestedAt === null ? undefined : patch.handoffRequestedAt ?? prior?.handoffRequestedAt;
  const workspaceId = patch.workspaceId === null ? undefined : patch.workspaceId ?? prior?.workspaceId;
  const paseoProjectId = patch.paseoProjectId === null ? undefined : patch.paseoProjectId ?? prior?.paseoProjectId;
  const productSlug = patch.productSlug === null ? undefined : patch.productSlug ?? prior?.productSlug;
  const deliveredTopologyRevision =
    patch.deliveredTopologyRevision === null
      ? undefined
      : patch.deliveredTopologyRevision ?? prior?.deliveredTopologyRevision;
  let taskWorkspaces: Record<string, string> | undefined;
  if (patch.taskWorkspaces === null) {
    taskWorkspaces = undefined;
  } else if (patch.taskWorkspaces !== undefined) {
    const merged: Record<string, string> = { ...(prior?.taskWorkspaces ?? {}) };
    for (const [task, wsId] of Object.entries(patch.taskWorkspaces)) {
      if (wsId === null) {
        delete merged[task];
      } else if (typeof wsId === "string" && wsId !== "") {
        merged[task] = wsId;
      }
    }
    taskWorkspaces = Object.keys(merged).length > 0 ? merged : undefined;
  } else {
    taskWorkspaces = prior?.taskWorkspaces;
  }
  let dispatchers: string[] | undefined;
  if (patch.dispatchers === null) {
    dispatchers = undefined;
  } else if (patch.dispatchers !== undefined) {
    const merged: string[] = [];
    for (const id of [...(prior?.dispatchers ?? []), ...patch.dispatchers]) {
      if (typeof id === "string" && id.trim() !== "" && !merged.includes(id.trim())) {
        merged.push(id.trim());
      }
    }
    dispatchers = merged.length > 0 ? merged : undefined;
  } else {
    dispatchers = prior?.dispatchers;
  }
  const record: Record<string, unknown> = { root: patch.root };
  if (name !== undefined) record.name = name;
  if (commonDir !== undefined) record.commonDir = commonDir;
  if (supervisor !== undefined) record.supervisor = supervisor;
  if (lead !== undefined) record.lead = lead;
  if (releasedSupervisors !== undefined && releasedSupervisors.length > 0) record.releasedSupervisors = releasedSupervisors;
  if (rotationState !== undefined) record.rotationState = rotationState;
  if (handoffRequestedAt !== undefined) record.handoffRequestedAt = handoffRequestedAt;
  if (workspaceId !== undefined) record.workspaceId = workspaceId;
  if (paseoProjectId !== undefined) record.paseoProjectId = paseoProjectId;
  if (taskWorkspaces !== undefined && Object.keys(taskWorkspaces).length > 0) record.taskWorkspaces = taskWorkspaces;
  if (dispatchers !== undefined && dispatchers.length > 0) record.dispatchers = dispatchers;
  if (productSlug !== undefined && productSlug !== "") record.productSlug = productSlug;
  if (deliveredTopologyRevision !== undefined) record.deliveredTopologyRevision = deliveredTopologyRevision;
  mkdirSync(projectStateDir(stateDir, slug), { recursive: true });
  writeFileSync(registrationPath(stateDir, slug), `${JSON.stringify(record, null, 2)}\n`);
}

/**
 * Resolves `cwd` to its canonical Project and ensures `<stateDir>/projects/<slug>/project.json`
 * records `root` (preserving any existing fields via `writeProjectRegistration`'s merge law).
 */
export function ensureProjectRegistered(
  stateDir: string,
  cwdOrProject: string | { root: string; slug: string; gitCommonDir?: string; name?: string },
): ProjectResolution {
  const resolved: ProjectResolution =
    typeof cwdOrProject === "string"
      ? resolveProject(cwdOrProject)
      : {
          ok: true,
          root: cwdOrProject.root,
          gitCommonDir: cwdOrProject.gitCommonDir ?? join(cwdOrProject.root, ".git"),
          slug: cwdOrProject.slug,
        };
  if (!resolved.ok) return resolved;
  const existing = readProjectRegistration(stateDir, resolved.slug);
  const name =
    (typeof cwdOrProject === "object" && typeof cwdOrProject.name === "string" && cwdOrProject.name !== ""
      ? cwdOrProject.name
      : basename(resolved.root)) || resolved.slug;
  if (
    existing === undefined ||
    existing.root !== resolved.root ||
    existing.name !== name ||
    existing.commonDir !== resolved.gitCommonDir
  ) {
    writeProjectRegistration(stateDir, resolved.slug, {
      root: resolved.root,
      name,
      commonDir: resolved.gitCommonDir,
    });
  }
  return resolved;
}

/** Every registration on disk, slug order — the discovery source of record. */
export function listProjectRegistrations(stateDir: string): ProjectRegistration[] {
  const projectsDir = join(stateDir, "projects");
  let slugs: string[];
  try {
    slugs = readdirSync(projectsDir);
  } catch {
    return []; // no projects dir yet — nothing seated
  }
  const out: ProjectRegistration[] = [];
  for (const slug of slugs) {
    const registration = readProjectRegistration(stateDir, slug);
    if (registration !== undefined) out.push(registration);
  }
  return out.sort((a, b) => a.slug.localeCompare(b.slug));
}

function isSeatAgentForDiscovery(agent: { labels?: Record<string, string>; provider?: string | null }): boolean {
  const seat = agent.labels?.seat;
  if (seat !== undefined && seat !== "") return true;
  const project = agent.labels?.project;
  if (project !== undefined && project !== "") return true;
  const provider = agent.provider;
  if (typeof provider === "string" && provider !== "") {
    const head = provider.split("/")[0];
    if (head === "factory-supervisor" || head === "factory-lead" || head === "factory-peer") return true;
  }
  return false;
}

function inferAgentSeatRole(agent: { labels?: Record<string, string>; provider?: string | null }): "supervisor" | "lead" | null {
  if (agent.labels?.seat === "supervisor" || agent.labels?.seat === "lead") {
    return agent.labels.seat;
  }
  if (typeof agent.provider === "string" && agent.provider !== "") {
    const head = agent.provider.split("/")[0];
    if (head === "factory-supervisor") return "supervisor";
    if (head === "factory-lead") return "lead";
  }
  return null;
}

/**
 * Every discovered project for the surface's Project Selector: the registry
 * files (durable, root always known, marked `missingRoot: true` if the directory
 * was deleted on disk) plus live seat agents the daemon lists (`labels: {seat,
 * project}` or Role-provider sessions `factory-supervisor` / `factory-lead` / `factory-peer`)
 * plus Paseo's `<home>/projects/projects.json`. Registry wins on conflicts.
 */
export function discoverProjects(
  stateDir: string,
  liveSeatAgents: readonly { id?: string; labels?: Record<string, string>; cwd?: string; provider?: string | null }[],
  home?: string,
): DiscoveredProject[] {
  const entries = new Map<string, DiscoveredProject>();
  const projectsPrefix = `${resolve(stateDir, "projects")}/`;
  for (const registration of listProjectRegistrations(stateDir)) {
    const missing = !existsSync(registration.root);
    entries.set(registration.slug, {
      slug: registration.slug,
      name: registration.name ?? (basename(registration.root) || registration.slug),
      root: registration.root,
      commonDir: registration.commonDir ?? join(registration.root, ".git"),
      ...(missing ? { missingRoot: true } : {}),
      supervisorId: registration.supervisor ?? null,
      leadId: registration.lead ?? null,
      activeTaskCount: 0,
    });
  }
  for (const agent of liveSeatAgents) {
    if (!isSeatAgentForDiscovery(agent)) continue;
    const seatRole = inferAgentSeatRole(agent);
    const agentId = typeof agent.id === "string" && agent.id !== "" ? agent.id : null;
    const slug = agent.labels?.project;
    if (typeof slug === "string" && slug !== "") {
      const existing = entries.get(slug);
      if (existing === undefined) {
        const root = agent.cwd ?? null;
        entries.set(slug, {
          slug,
          name: (root !== null ? basename(root) : "") || slug,
          root,
          commonDir: root !== null ? join(root, ".git") : ".git",
          supervisorId: seatRole === "supervisor" ? agentId : null,
          leadId: seatRole === "lead" ? agentId : null,
          activeTaskCount: 0,
        });
      } else if (agentId !== null) {
        if (seatRole === "supervisor" && existing.supervisorId === null) existing.supervisorId = agentId;
        if (seatRole === "lead" && existing.leadId === null) existing.leadId = agentId;
      }
      continue;
    }
    if (typeof agent.cwd === "string" && agent.cwd !== "") {
      const resolved = resolveProject(agent.cwd);
      if (resolved.ok && !resolve(resolved.root).startsWith(projectsPrefix)) {
        const existing = entries.get(resolved.slug);
        if (existing === undefined) {
          entries.set(resolved.slug, {
            slug: resolved.slug,
            name: basename(resolved.root) || resolved.slug,
            root: resolved.root,
            commonDir: resolved.gitCommonDir,
            supervisorId: seatRole === "supervisor" ? agentId : null,
            leadId: seatRole === "lead" ? agentId : null,
            activeTaskCount: 0,
          });
        } else if (agentId !== null) {
          if (seatRole === "supervisor" && existing.supervisorId === null) existing.supervisorId = agentId;
          if (seatRole === "lead" && existing.leadId === null) existing.leadId = agentId;
        }
      }
    }
  }
  if (home !== undefined) {
    try {
      const parsed = JSON.parse(readFileSync(join(home, "projects", "projects.json"), "utf8")) as unknown;
      const list = Array.isArray(parsed)
        ? parsed
        : parsed !== null && typeof parsed === "object" && Array.isArray((parsed as { projects?: unknown }).projects)
          ? (parsed as { projects: unknown[] }).projects
          : [];
      for (const entry of list) {
        if (entry === null || typeof entry !== "object") continue;
        const record = entry as { archivedAt?: unknown; rootPath?: unknown };
        if ((record.archivedAt !== null && record.archivedAt !== undefined) || typeof record.rootPath !== "string" || record.rootPath === "") {
          continue;
        }
        const resolved = resolveProject(record.rootPath);
        if (resolved.ok) {
          if (!resolve(resolved.root).startsWith(projectsPrefix) && !entries.has(resolved.slug)) {
            entries.set(resolved.slug, {
              slug: resolved.slug,
              name: basename(resolved.root) || resolved.slug,
              root: resolved.root,
              commonDir: resolved.gitCommonDir,
              supervisorId: null,
              leadId: null,
              activeTaskCount: 0,
            });
          }
        } else if (existsSync(record.rootPath)) {
          const abs = resolve(record.rootPath);
          const normRoot = realpathSafe(abs);
          if (!normRoot.startsWith(projectsPrefix) && isUnsafeBootstrapDirectory(normRoot, { stateDir, paseoHome: home }) === null) {
            const commonDir = join(normRoot, ".git");
            const hash = createHash("sha1").update(commonDir).digest("hex").slice(0, 6);
            const slug = `${basename(normRoot)}-${hash}`;
            if (!entries.has(slug)) {
              entries.set(slug, {
                slug,
                name: basename(normRoot) || slug,
                root: normRoot,
                commonDir,
                supervisorId: null,
                leadId: null,
                activeTaskCount: 0,
              });
            }
          }
        }
      }
    } catch {
      // missing or unreadable Paseo projects.json is ignored
    }
  }
  return [...entries.values()].sort((a, b) => a.slug.localeCompare(b.slug));
}
