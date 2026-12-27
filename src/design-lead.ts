/**
 * Persistent Design Lead & Context-Isolated Design Studio Loop (ADR 0102).
 *
 * Pure Node core (zero Paseo SDK imports). Synced verbatim to
 * `plugin/server/core/design-lead.ts` via `npm run sync:plugin-core`.
 */
import { execFileSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { projectStateDir } from "./project.ts";
import { FactoryError } from "./errors.ts";
import {
  readDesignState,
  type DesignPinComment,
  type DesignScreenChange,
} from "./design-studio/brand-style.ts";
import { readMockupFiles } from "./open-design/open-design-cli.ts";
import { runOpenDesignLint } from "./open-design/open-design-lint.ts";
import { designStudioModel } from "./open-design/preview-bundle.ts";

export const DESIGN_LEAD_STATE_FILE = "design-lead.json" as const;
export const DESIGN_NOTEBOOK_FILENAME = "design-notebook.md" as const;
export const DESIGN_LEAD_HANDOFF_FILENAME = "design-lead-handoff.md" as const;
export const DESIGN_BACKUP_DIR = "design-backup" as const;
export const DESIGN_NOTEBOOK_MAX_LINES = 80 as const;
export const DESIGN_NOTEBOOK_MAX_BYTES = 4096 as const;
export const DESIGN_LEAD_MAX_MESSAGES = 40 as const;
export const DESIGN_LEAD_MAX_WAVES = 30 as const;
export const DESIGN_PEER_MAX_ATTEMPTS = 3 as const;
export const DESIGN_LEAD_DEFAULT_TIMEOUT_MS = 300_000 as const;
export const DESIGN_LEAD_MAX_TURN_TIMEOUT_MS = 1_200_000 as const;
export const DESIGN_LEAD_CONTRACT_SENTINEL = "<!-- paseo-factory injected design contract -->" as const;
export const TRUSTED_DESIGN_COMMIT_PREFIX = "chore(design): " as const;

export const DESIGN_PEER_DISPOSITIONS = ["designer", "scout", "reviewer"] as const;
export type DesignPeerDisposition = (typeof DESIGN_PEER_DISPOSITIONS)[number];

export type DesignLeadStatus = "idle" | "running_lead" | "running_peer" | "handing_over";

export interface DesignLeadMessage {
  id: string;
  role: "owner" | "lead" | "system";
  text: string;
  ts: string;
  pinCount?: number;
  activeScreen?: string;
  commitSha?: string;
  task?: string;
}

export interface DesignLeadWaveSummary {
  task: string;
  disposition: DesignPeerDisposition;
  outcome: "complete" | "failed" | "cancelled";
  startedAt: string;
  finishedAt: string;
  attempts: number;
  commitSha?: string;
  changedScreens?: Array<{ id: string; change: DesignScreenChange }>;
  summary?: string;
  error?: string;
}

export interface ActiveDesignPeer {
  task: string;
  disposition: DesignPeerDisposition;
  agentId: string;
  startedAt: string;
  attempts: number;
  brief?: string;
  hadDesignDir?: boolean;
}

export interface DesignLeadState {
  schemaVersion: 1;
  status: DesignLeadStatus;
  leadAgentId?: string;
  activePeer?: ActiveDesignPeer;
  messages: DesignLeadMessage[];
  waves: DesignLeadWaveSummary[];
  handoffCount: number;
  lastError?: string;
  updatedAt: string;
}

export interface DesignLeadPublicView {
  status: DesignLeadStatus;
  leadAgentId: string | null;
  activePeer: {
    task: string;
    disposition: DesignPeerDisposition;
    startedAt: string;
    attempts: number;
  } | null;
  messages: DesignLeadMessage[];
  waves: DesignLeadWaveSummary[];
  lastError: string | null;
  updatedAt: string;
}

export interface DesignGateResult {
  ok: boolean;
  errors: string[];
  warnings: string[];
  screenCount?: number;
  changedScreens?: Array<{ id: string; change: DesignScreenChange }>;
}

const FORBIDDEN_DESIGN_PATH_PATTERN = /(?:^|\/)(?:\.env(?:\.[^/]+)?|[^/]*\.(?:p12|pfx|jks|keystore|pem|key)|google-services\.json|GoogleService-Info\.plist|AuthKey_[^/]+\.p8)$/i;

const UNTRACKED_INSTALL_ARTIFACT_PATTERNS: readonly RegExp[] = [
  /(?:^|\/)node_modules(?:\/|$)/,
  /(?:^|\/)\.DS_Store$/,
  /(?:^|\/)__pycache__(?:\/|$)/,
  /(?:^|\/)\.pytest_cache(?:\/|$)/,
];

function isIgnoredInstallArtifact(path: string): boolean {
  return UNTRACKED_INSTALL_ARTIFACT_PATTERNS.some((re) => re.test(path));
}

function emptyState(): DesignLeadState {
  return {
    schemaVersion: 1,
    status: "idle",
    messages: [],
    waves: [],
    handoffCount: 0,
    updatedAt: new Date().toISOString(),
  };
}

export function designLeadStatePath(stateDir: string, slug: string): string {
  return join(projectStateDir(stateDir, slug), DESIGN_LEAD_STATE_FILE);
}

export function designNotebookPath(stateDir: string, slug: string): string {
  return join(projectStateDir(stateDir, slug), DESIGN_NOTEBOOK_FILENAME);
}

export function designLeadHandoffPath(stateDir: string, slug: string): string {
  return join(projectStateDir(stateDir, slug), DESIGN_LEAD_HANDOFF_FILENAME);
}

export function designBackupDir(stateDir: string, slug: string): string {
  return join(projectStateDir(stateDir, slug), DESIGN_BACKUP_DIR);
}

export function isTrustedDesignStudioCommitPath(file: string): boolean {
  let normalized = file.trim().replace(/\\/g, "/");
  while (normalized.startsWith("./")) normalized = normalized.slice(2);
  if (normalized.endsWith("/")) normalized = normalized.slice(0, -1);
  if (normalized === "" || normalized.startsWith("/") || normalized.includes("\0") || /^[A-Za-z]:\//.test(normalized)) {
    return false;
  }
  const segments = normalized.split("/");
  if (segments.some((seg) => seg === "" || seg === "." || seg === "..")) return false;
  if (normalized === ".scratch" || normalized.startsWith(".scratch/")) return false;
  if (FORBIDDEN_DESIGN_PATH_PATTERN.test(normalized)) return false;
  return normalized === "design" || normalized.startsWith("design/");
}

export function readDesignLeadState(stateDir: string, slug: string): DesignLeadState {
  const path = designLeadStatePath(stateDir, slug);
  if (!existsSync(path)) return emptyState();
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as Partial<DesignLeadState>;
    const status: DesignLeadStatus =
      raw.status === "running_lead" || raw.status === "running_peer" || raw.status === "handing_over"
        ? raw.status
        : "idle";
    const messages = Array.isArray(raw.messages) ? raw.messages.slice(-DESIGN_LEAD_MAX_MESSAGES) : [];
    const waves = Array.isArray(raw.waves) ? raw.waves.slice(-DESIGN_LEAD_MAX_WAVES) : [];
    return {
      schemaVersion: 1,
      status,
      ...(typeof raw.leadAgentId === "string" && raw.leadAgentId.trim() !== "" ? { leadAgentId: raw.leadAgentId.trim() } : {}),
      ...(raw.activePeer && typeof raw.activePeer === "object" ? { activePeer: raw.activePeer } : {}),
      messages,
      waves,
      handoffCount: typeof raw.handoffCount === "number" && Number.isFinite(raw.handoffCount) ? raw.handoffCount : 0,
      ...(typeof raw.lastError === "string" && raw.lastError.trim() !== "" ? { lastError: raw.lastError } : {}),
      updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : new Date().toISOString(),
    };
  } catch {
    return emptyState();
  }
}

export function writeDesignLeadState(stateDir: string, slug: string, state: DesignLeadState): DesignLeadState {
  const target = designLeadStatePath(stateDir, slug);
  mkdirSync(projectStateDir(stateDir, slug), { recursive: true });
  const next: DesignLeadState = {
    schemaVersion: 1,
    status: state.status,
    ...(state.leadAgentId ? { leadAgentId: state.leadAgentId } : {}),
    ...(state.activePeer ? { activePeer: state.activePeer } : {}),
    messages: state.messages.slice(-DESIGN_LEAD_MAX_MESSAGES),
    waves: state.waves.slice(-DESIGN_LEAD_MAX_WAVES),
    handoffCount: state.handoffCount,
    ...(state.lastError ? { lastError: state.lastError } : {}),
    updatedAt: new Date().toISOString(),
  };
  const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, "utf8");
  renameSync(tmp, target);
  return next;
}

export function toDesignLeadPublicView(state: DesignLeadState): DesignLeadPublicView {
  return {
    status: state.status,
    leadAgentId: state.leadAgentId ?? null,
    activePeer: state.activePeer
      ? {
          task: state.activePeer.task,
          disposition: state.activePeer.disposition,
          startedAt: state.activePeer.startedAt,
          attempts: state.activePeer.attempts,
        }
      : null,
    messages: state.messages.slice(-DESIGN_LEAD_MAX_MESSAGES),
    waves: state.waves.slice(-DESIGN_LEAD_MAX_WAVES),
    lastError: state.lastError ?? null,
    updatedAt: state.updatedAt,
  };
}

export function appendDesignLeadMessage(
  stateDir: string,
  slug: string,
  message: Omit<DesignLeadMessage, "id" | "ts"> & { id?: string; ts?: string },
): DesignLeadState {
  const cur = readDesignLeadState(stateDir, slug);
  const entry: DesignLeadMessage = {
    id: message.id ?? `msg-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
    role: message.role,
    text: message.text.slice(0, 4000),
    ts: message.ts ?? new Date().toISOString(),
    ...(message.pinCount !== undefined ? { pinCount: message.pinCount } : {}),
    ...(message.activeScreen ? { activeScreen: message.activeScreen } : {}),
    ...(message.commitSha ? { commitSha: message.commitSha } : {}),
    ...(message.task ? { task: message.task } : {}),
  };
  return writeDesignLeadState(stateDir, slug, {
    ...cur,
    messages: [...cur.messages, entry].slice(-DESIGN_LEAD_MAX_MESSAGES),
  });
}

export function appendDesignWaveSummary(
  stateDir: string,
  slug: string,
  wave: DesignLeadWaveSummary,
): DesignLeadState {
  const cur = readDesignLeadState(stateDir, slug);
  return writeDesignLeadState(stateDir, slug, {
    ...cur,
    waves: [...cur.waves, wave].slice(-DESIGN_LEAD_MAX_WAVES),
  });
}

export function recoverInterruptedDesignLeadState(stateDir: string, slug: string): DesignLeadState {
  const cur = readDesignLeadState(stateDir, slug);
  if (cur.status === "idle" && !cur.activePeer) return cur;
  const { activePeer: _removed, ...rest } = cur;
  return writeDesignLeadState(stateDir, slug, {
    ...rest,
    status: "idle",
    lastError: cur.activePeer
      ? `Interrupted during ${cur.activePeer.disposition} wave "${cur.activePeer.task}"; state reset.`
      : "Interrupted during previous Design Lead turn; state reset.",
  });
}

export function readDesignNotebook(stateDir: string, slug: string): string {
  const path = designNotebookPath(stateDir, slug);
  if (!existsSync(path)) return "";
  try {
    return readFileSync(path, "utf8");
  } catch {
    return "";
  }
}

export function writeDesignNotebook(stateDir: string, slug: string, content: string): string {
  const normalized = content.replace(/\r\n/g, "\n");
  const lines = normalized.split("\n").length;
  const bytes = Buffer.byteLength(normalized, "utf8");
  const over: string[] = [];
  if (lines > DESIGN_NOTEBOOK_MAX_LINES) over.push(`${lines} lines (max ${DESIGN_NOTEBOOK_MAX_LINES})`);
  if (bytes > DESIGN_NOTEBOOK_MAX_BYTES) over.push(`${bytes} UTF-8 bytes (max ${DESIGN_NOTEBOOK_MAX_BYTES})`);
  if (over.length > 0) {
    throw new FactoryError(
      "design-notebook-limit-exceeded",
      `design-notebook.md exceeds limit: ${over.join(", ")} — condense older notes instead of truncating`,
    );
  }
  const target = designNotebookPath(stateDir, slug);
  mkdirSync(projectStateDir(stateDir, slug), { recursive: true });
  writeFileSync(target, normalized.endsWith("\n") ? normalized : `${normalized}\n`, "utf8");
  return target;
}

export function readDesignLeadHandoff(stateDir: string, slug: string): string {
  const path = designLeadHandoffPath(stateDir, slug);
  if (!existsSync(path)) return "";
  try {
    return readFileSync(path, "utf8");
  } catch {
    return "";
  }
}

export function writeDesignLeadHandoff(stateDir: string, slug: string, content: string): string {
  const target = designLeadHandoffPath(stateDir, slug);
  mkdirSync(projectStateDir(stateDir, slug), { recursive: true });
  writeFileSync(target, content.trim() + "\n", "utf8");
  return target;
}

function parsePorcelainLinePaths(line: string): string[] {
  const raw = line.slice(3).trim();
  if (!raw) return [];
  const parts = raw.includes(" -> ") ? raw.split(" -> ") : [raw];
  return parts.map((p) => p.trim().replace(/^"(.*)"$/, "$1").replace(/\\/g, "/"));
}

/**
 * Returns every dirty/untracked path outside `design/**` (ignoring standard
 * untracked install artifacts like `node_modules` / `.DS_Store`).
 */
export function findDirtyNonDesignPaths(projectRoot: string): string[] {
  const out = execFileSync("git", ["status", "--porcelain", "--untracked-files=all"], {
    cwd: projectRoot,
    encoding: "utf8",
    timeout: 15_000,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const dirty = new Set<string>();
  for (const line of out.split("\n")) {
    if (line.trim() === "") continue;
    for (const rel of parsePorcelainLinePaths(line)) {
      const clean = rel.replace(/^\.\//, "").replace(/\/$/, "");
      if (!clean || isIgnoredInstallArtifact(clean)) continue;
      if (clean === "design" || clean.startsWith("design/")) continue;
      dirty.add(clean);
    }
  }
  return [...dirty].sort();
}

export function backupDesignDirectory(projectRoot: string, backupPath: string): { hadDesignDir: boolean } {
  rmSync(backupPath, { recursive: true, force: true });
  const src = join(projectRoot, "design");
  if (!existsSync(src)) {
    mkdirSync(backupPath, { recursive: true });
    writeFileSync(join(backupPath, ".absent"), "1\n", "utf8");
    return { hadDesignDir: false };
  }
  mkdirSync(backupPath, { recursive: true });
  cpSync(src, join(backupPath, "design"), { recursive: true, verbatimSymlinks: true });
  return { hadDesignDir: true };
}

export function restoreDesignDirectoryFromBackup(projectRoot: string, backupPath: string): boolean {
  const target = join(projectRoot, "design");
  const absentMarker = join(backupPath, ".absent");
  const saved = join(backupPath, "design");
  if (!existsSync(absentMarker) && !existsSync(saved)) return false;
  rmSync(target, { recursive: true, force: true });
  if (existsSync(saved)) {
    cpSync(saved, target, { recursive: true, verbatimSymlinks: true });
  }
  rmSync(backupPath, { recursive: true, force: true });
  return true;
}

export function clearDesignBackup(backupPath: string): void {
  rmSync(backupPath, { recursive: true, force: true });
}

function detectChangedDesignPaths(projectRoot: string): Array<{ path: string; isNew: boolean }> {
  try {
    const out = execFileSync("git", ["status", "--porcelain", "--untracked-files=all", "--", "design"], {
      cwd: projectRoot,
      encoding: "utf8",
      timeout: 10_000,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const results: Array<{ path: string; isNew: boolean }> = [];
    for (const line of out.split("\n")) {
      if (line.trim() === "") continue;
      const code = line.slice(0, 2);
      const isNew = code.includes("?") || code.includes("A");
      for (const rel of parsePorcelainLinePaths(line)) {
        const clean = rel.replace(/^\.\//, "");
        if (clean.startsWith("design/")) {
          results.push({ path: clean.slice("design/".length), isNew });
        }
      }
    }
    return results;
  } catch {
    return [];
  }
}

function checkNoSymlinksInside(dir: string): string[] {
  const symlinks: string[] = [];
  if (!existsSync(dir)) return symlinks;
  const walk = (cur: string, relPrefix: string) => {
    for (const entry of readdirSync(cur, { withFileTypes: true })) {
      const full = join(cur, entry.name);
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      try {
        if (lstatSync(full).isSymbolicLink()) {
          symlinks.push(rel);
          continue;
        }
      } catch {
        continue;
      }
      if (entry.isDirectory()) walk(full, rel);
    }
  };
  walk(dir, "design");
  return symlinks;
}

/**
 * Deterministic Mechanical Design Gate for writable `designer` waves:
 * 1. Zero dirty/untracked files outside `design/**`
 * 2. Zero symlinks / forbidden secret files inside `design/**`
 * 3. `runOpenDesignLint(design/)` reports 0 errors (including `screen-routing`)
 * 4. `designStudioModel(projectRoot)` parses cleanly and multi-screen prototypes
 *    are not `screenRouting === "unrouted"`
 */
export function runMechanicalDesignGate(projectRoot: string): DesignGateResult {
  const errors: string[] = [];
  const warnings: string[] = [];

  try {
    const nonDesignDirty = findDirtyNonDesignPaths(projectRoot);
    if (nonDesignDirty.length > 0) {
      errors.push(
        `Non-design files were modified outside design/: ${nonDesignDirty.slice(0, 10).join(", ")}. Revert them and edit only inside design/.`,
      );
    }
  } catch (err) {
    errors.push(`Could not check git status: ${err instanceof Error ? err.message : String(err)}`);
  }

  const designDir = join(projectRoot, "design");
  if (!existsSync(designDir)) {
    errors.push("Missing design/ directory after designer wave.");
    return { ok: false, errors, warnings };
  }

  const symlinks = checkNoSymlinksInside(designDir);
  if (symlinks.length > 0) {
    errors.push(`Symlinks are forbidden inside design/: ${symlinks.slice(0, 5).join(", ")}`);
  }

  let lintFiles: Record<string, string> = {};
  try {
    lintFiles = readMockupFiles(designDir);
    for (const rel of Object.keys(lintFiles)) {
      if (rel.startsWith("mockups/")) {
        const repoRel = `design/${rel.slice("mockups/".length)}`;
        if (FORBIDDEN_DESIGN_PATH_PATTERN.test(repoRel)) {
          errors.push(`Forbidden secret/credential file inside design/: ${repoRel}`);
        }
      }
    }
    const diagnostics = runOpenDesignLint(lintFiles);
    for (const d of diagnostics) {
      errors.push(`[${d.category}] ${d.path}:${d.line}: ${d.message}`);
    }
  } catch (err) {
    errors.push(`Open Design lint failed to run: ${err instanceof Error ? err.message : String(err)}`);
  }

  let screenCount = 0;
  const changedById = new Map<string, DesignScreenChange>();
  try {
    const model = designStudioModel(projectRoot);
    screenCount = model.screens.length;
    if (model.screens.length > 1 && model.screenRouting === "unrouted") {
      errors.push(
        "Multi-screen prototype reports screenRouting='unrouted': ensure shared entry HTML switches views on ?screen=<id>&state=<state> and scrum:set-state messages.",
      );
    }
    const prevState = readDesignState(projectRoot);
    for (const item of prevState?.changedScreens ?? []) {
      changedById.set(item.id, item.change);
    }
    const dirtyDesign = detectChangedDesignPaths(projectRoot);
    const dirtyTextPaths = dirtyDesign.filter((d) => /\.(?:html|js|css|json)$/i.test(d.path));
    for (const screen of model.screens) {
      const explicitFiles = Array.isArray((screen as { files?: unknown }).files)
        ? ((screen as { files?: unknown }).files as string[])
        : [];
      const matchedFile = dirtyTextPaths.find(
        (d) =>
          explicitFiles.includes(d.path) ||
          d.path === `${screen.id}.html` ||
          d.path.includes(`/${screen.id}.`),
      );
      if (matchedFile) {
        changedById.set(screen.id, matchedFile.isNew ? "new" : (changedById.get(screen.id) ?? "modified"));
      }
    }
    if (changedById.size === 0 && dirtyDesign.length > 0 && model.screens.length <= 4) {
      for (const screen of model.screens) changedById.set(screen.id, "modified");
    }
  } catch (err) {
    errors.push(`Design Studio model failed to parse: ${err instanceof Error ? err.message : String(err)}`);
  }

  if (errors.length > 0) {
    return { ok: false, errors, warnings };
  }
  return {
    ok: true,
    errors: [],
    warnings,
    screenCount,
    changedScreens: [...changedById.entries()].map(([id, change]) => ({ id, change })),
  };
}

export function renderDesignLeadContract(input: {
  projectSlug: string;
  projectRoot: string;
}): string {
  return [
    DESIGN_LEAD_CONTRACT_SENTINEL,
    `# Design Lead — \`${input.projectSlug}\` (${input.projectRoot})`,
    "",
    "You are the dedicated, persistent **Design Lead** (Art Director) for this Project. You own visual direction, UX consistency, Design Studio feedback, and design memory in isolation from `Supervisor`, `Engineering Lead`, and `ledger.jsonl`.",
    "",
    "## Tools",
    "- `design_lead_dispatch_peer({ task, disposition, brief, thinking?, skills? })`: spawn an ephemeral Design Peer inside this Project workspace (`designer` writes strictly `design/**`; `scout` and `reviewer` are read-only). **End your turn immediately after calling this tool** and wait for the verified completion report.",
    "- `design_lead_update_notebook({ content })`: persist concise aesthetic decisions, palette/font rules, and Owner taste notes in `<projectStateDir>/design-notebook.md` (`<= 80` lines / `<= 4 KB`).",
    "- `design_lead_status({})`: read current `design-lead.json`, notebook, `brand-style.json`, `design-state.json`, and screen count.",
    "",
    "## Execution Discipline",
    "- **Delegate repo work:** You never edit repository files directly. Keep your own context lean — avoid reading large HTML/CSS/JS bundles yourself; inspect via `scout` or concise summaries.",
    "- **Right-size every request:**",
    "  - Targeted tweak / pin comments (1–3 screens, copy/color/icon/spacing): dispatch **1 `designer` Peer** directly (skip `scout` and `reviewer` since the Owner previews live in Design Studio).",
    "  - Large overhaul / `new` / `adopt-full` / `>= 4` new screens: dispatch `scout` (if real app code/UI needs inspecting) → bounded `designer` wave(s) → read-only `reviewer` critique before reporting ready.",
    "- **Screen routing law:** Whenever multiple manifest screens share one HTML entry (`index.html`, etc.), instruct the `designer` Peer to switch views on `?screen=<id>&state=<state>` and `scrum:set-state` postMessages.",
    "- **Mechanical Design Gate:** When a `designer` Peer finishes, the server automatically runs `open-design lint`, checks `screen-routing` and `design/**` scope isolation, updates `design/design-state.json` (`status: \"draft\"`), commits `chore(design): ...`, archives the Peer, and wakes you with the result.",
    "- **Reply cleanly:** Write back in the Owner's language, summarize what changed + screen IDs + commit SHA, and invite them to review in **Factory Design Studio** (`Approve` to lock quietly, or `Approve & Implement` to notify `Supervisor` to start coding).",
  ].join("\n");
}

export function buildDesignLeadKickoffContext(input: {
  projectSlug: string;
  projectRoot: string;
  notebook: string;
  handoff: string;
  brandStyleSummary?: string;
  designStatusSummary?: string;
}): string {
  const parts = [
    `[Design Lead Context — ${input.projectSlug}]`,
    `Project root: ${input.projectRoot}`,
  ];
  if (input.designStatusSummary) parts.push(`Current design status: ${input.designStatusSummary}`);
  if (input.brandStyleSummary) parts.push(`Brand style: ${input.brandStyleSummary}`);
  if (input.handoff.trim()) {
    parts.push("", "## Previous Design Lead Handoff", input.handoff.trim());
  }
  if (input.notebook.trim()) {
    parts.push("", "## Design Notebook", input.notebook.trim());
  }
  return parts.join("\n");
}

export function buildDesignLeadOwnerPrompt(input: {
  text: string;
  pins?: readonly DesignPinComment[];
  activeScreen?: string;
  mode?: "new" | "adopt-incremental" | "adopt-full" | "feature-update";
  includeContext?: string;
}): string {
  const lines: string[] = [];
  if (input.includeContext) {
    lines.push(input.includeContext, "");
  }
  if (input.mode) {
    lines.push(`[Design Studio Prep · mode=${input.mode}]`);
  } else {
    lines.push("[Owner Message from Design Studio]");
  }
  if (input.activeScreen) lines.push(`Active screen: ${input.activeScreen}`);
  if (input.text.trim()) lines.push(`Message: ${input.text.trim()}`);
  if (input.pins && input.pins.length > 0) {
    lines.push("Pin comments:");
    input.pins.forEach((p, idx) => {
      lines.push(`  #${idx + 1} [${p.screenId} · ${p.viewport} · ${p.state} @ (${p.xPct}%, ${p.yPct}%)]: ${p.note}`);
    });
  }
  lines.push(
    "",
    "Respond directly if this is a quick question, or call `design_lead_dispatch_peer` to execute the design update (then end your turn and wait for the verified report).",
  );
  return lines.join("\n");
}

export function buildDesignPeerPrompt(input: {
  task: string;
  disposition: DesignPeerDisposition;
  brief: string;
  projectSlug: string;
  projectRoot: string;
  notebook?: string;
}): string {
  const header = [
    `[Design Peer · ${input.task} · disposition=${input.disposition}]`,
    `Project: ${input.projectSlug} (${input.projectRoot})`,
  ];
  if (input.disposition === "designer") {
    header.push(
      "Scope: Writable strictly inside `design/**`. Do NOT modify any files outside `design/`, do NOT run `git commit` or `git push` (the server runs the Mechanical Design Gate and commits on GREEN).",
      "Requirements: Honor `design/brand-style.json`, use offline local assets and inline SVGs with explicit `width`/`height`, support `?screen=<id>&state=<state>` and `scrum:set-state` routing for multi-screen entry HTML files, and leave a concise summary of edited screens and files in your final message.",
    );
  } else if (input.disposition === "scout") {
    header.push(
      "Scope: Strictly READ-ONLY. Do NOT create or modify any repository files. Return concrete `file:line` findings covering existing UI screens, colors/tokens, typography, navigation flows, and unknowns in your final message.",
    );
  } else {
    header.push(
      "Scope: Strictly READ-ONLY visual/UX reviewer. Do NOT create or modify any repository files. Critique `design/` against `design/brand-style.json`, screen routing, iconography, spacing, hierarchy, and copy craft. Call out blocking defects with exact file paths.",
    );
  }
  if (input.notebook?.trim()) {
    header.push("", "## Design Notebook (context)", input.notebook.trim());
  }
  header.push("", "## Brief from Design Lead", input.brief.trim());
  return header.join("\n");
}

export function buildDesignPeerReportToLead(input: {
  task: string;
  disposition: DesignPeerDisposition;
  outcome: "complete" | "failed" | "cancelled";
  attempts: number;
  commitSha?: string;
  changedScreens?: Array<{ id: string; change: DesignScreenChange }>;
  summary?: string;
  error?: string;
}): string {
  const lines = [
    `[Design Peer Report · ${input.task} (${input.disposition}) -> ${input.outcome.toUpperCase()}]`,
    `- Attempts: ${input.attempts}`,
  ];
  if (input.commitSha) lines.push(`- Commit: ${input.commitSha}`);
  if (input.changedScreens && input.changedScreens.length > 0) {
    lines.push(
      `- Changed screens: ${input.changedScreens.map((s) => `${s.id} (${s.change})`).join(", ")}`,
    );
  }
  if (input.error) lines.push(`- Error: ${input.error}`);
  if (input.summary) {
    lines.push("", "Peer findings / summary:", input.summary.trim().slice(0, 3500));
  }
  lines.push(
    "",
    "Update `design-notebook.md` via `design_lead_update_notebook` if a lasting visual decision was made, dispatch another Design Peer if needed, or reply cleanly to the Owner confirming it is ready to preview in Design Studio.",
  );
  return lines.join("\n");
}

export function buildDesignLeadHandoffExtractionPrompt(notebookPath: string): string {
  return [
    "Context ceiling reached for this Design Lead session — perform a clean handoff now.",
    `Summarize in concise markdown (<= 60 lines):`,
    "1. Current visual direction, locked preferences, and aesthetic taste confirmed by the Owner.",
    "2. Latest completed design waves and screen status.",
    "3. Open feedback or pending follow-ups.",
    `Call \`design_lead_update_notebook\` if durable project rules should persist in \`${notebookPath}\`, then output the handoff summary directly.`,
  ].join("\n");
}
