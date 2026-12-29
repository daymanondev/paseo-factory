/**
 * The choke policy (v0.0.4) — default-allow plus the two deny-lists ticket 01
 * fixed (`research/choke-vocab.md`, grounded in live git experiments and the
 * 51-command real-agent corpus, 0 predicted false positives).
 *
 * Two layers share this module:
 * - the ask-time net: `judgeShellCommand` / `judgeFilePath` judge a permit
 *   ask's `detail.command` / `detail.filePath` (S1: the git vocabulary on any
 *   `git` spelling in the string; S2: writes outside the writable set; plus
 *   the write/edit tool rider).
 * - the exec-time net: `refuseGitArgv` is the git shim's refusal list (a) —
 *   exact argv tokens, `-C`-proof. `plugin/bin/git-refusals.mjs` mirrors this
 *   function in plain JS for the daemon-exec'd shim; `test/git-shim.test.ts`
 *   runs both over one case table so the mirror cannot drift.
 *
 * Judging is mechanical: exact tokens, never substrings, so
 * `--force-with-lease`, `fetch -f`, `checkout -b` and `clean -n` stay clear.
 */
import { unguardedExecution, isFactoryInfrastructureProcess, isTaskWorktreeScopedProcess } from "./process-policy.ts";
import { inspectShellHeredocs, stripNonInterpreterHeredocs, rawShellSegments, quoteAwareWords, PROCESS_KILL_WRAPPER_PREFIXES, isTimeoutOrNiceOperand } from "./shell-heredoc-policy.ts";
export { stripNonInterpreterHeredocs } from "./shell-heredoc-policy.ts";
import { isMcpStdioLaunch } from "./mcp-launch-policy.ts";
import { isReadOnlyPeerDisposition, type PeerDisposition } from "./events.ts";
import { isStoreUiCommand, STORE_UI_DENIAL } from "./store-ui-policy.ts";
export { isDesktopControlTool, STORE_UI_DENIAL } from "./store-ui-policy.ts";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { scopeCoversFile } from "./workspace.ts";

/** One refusal-list hit: which class fired and one line saying what it destroys. */
export interface GitRefusal {
  rule: string;
  reason: string;
}

/** The ask-time verdict: default-allow, deny names the rule. */
export type ChokeDecision = { behavior: "allow" } | { behavior: "deny"; rule: string; reason: string };

/** Where writes may land: workspace ∪ /tmp ∪ $TMPDIR ∪ state dir (ticket 01 S2). */
export interface WritableRoots {
  workspace: string;
  stateDir: string;
  tmp: string[];
  /** For `~` expansion — injected so tests never touch the real home. */
  homeDir: string;
}

export function writableRootsFor(workspace: string, stateDir: string, homeDir: string, env: NodeJS.ProcessEnv = process.env): WritableRoots {
  // `/dev/null` rides with /tmp: a sink, not a store — without it the idiomatic
  // `2>/dev/null` denies, and an unintended deny on benign work is a failed
  // measurement by the map's own live-run pass rule.
  const tmp = ["/tmp", "/dev/null"];
  const tmpdir = env.TMPDIR;
  if (typeof tmpdir === "string" && tmpdir.trim() !== "" && !tmp.includes(tmpdir)) tmp.push(tmpdir.replace(/\/+$/, ""));
  return { workspace: stripTrailingSlash(workspace), stateDir: stripTrailingSlash(stateDir), tmp: tmp.map(stripTrailingSlash), homeDir };
}

// ---- tokenizer -----------------------------------------------------------------------------

/**
 * Control/quote glue trimmed from token ends — deliberately NOT `<` or `>`: those
 * belong to redirection tokens (`>dest`, `2>dest`), which S2 must see whole.
 */
const TOKEN_EDGE_CHARS = `'";|&()$\``;

/**
 * Splits a shell line into judgment tokens: whitespace-split, each token with
 * quote characters and operator glue trimmed iteratively from both ends until
 * fixed point. Quotes are stripped INDEPENDENTLY per end: a quoted multiword
 * string (`bash -c 'git push --force'`) or nested-quoted string
 * (`bash -c 'sh -c "git reset --hard"'`, `bash -c "'git' 'push' '--force'"`,
 * `bash -c $'git reset --hard'`) yields the inner words — "the tokens are in
 * the string" (ticket 01, why S1 catches wrapped invocations). Not a shell
 * parser; a deny-list scanner.
 */
export function shellTokens(command: string): string[] {
  return command
    .split(/(?:\s+|;|&&|\|\|)+/)
    .filter((t) => t !== "")
    .map(stripTokenEdges)
    .filter((t) => t !== "");
}

function stripTokenEdges(token: string): string {
  let start = 0;
  let end = token.length;
  while (start < end && TOKEN_EDGE_CHARS.includes(token[start]!)) start += 1;
  while (end > start && TOKEN_EDGE_CHARS.includes(token[end - 1]!)) end -= 1;
  return token.slice(start, end);
}

/** Wrapper words stripped before the S1 scan (ticket 01: env/command/nohup/timeout). */
const WRAPPER_WORDS = new Set(["env", "command", "nohup", "timeout"]);

// ---- the git refusal list (a) ----------------------------------------------------------------

/** Global flags that consume the following token as their value (skip it: `-C`-proof). */
const GIT_GLOBAL_VALUE_FLAGS = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--config-env"]);

/** True for a short-flag cluster like `-f`, `-fd`, `-fdx` (never long `--force…`). */
function shortCluster(token: string): boolean {
  return token.length >= 2 && token[0] === "-" && token[1] !== "-";
}

function clusterHas(token: string, letter: string): boolean {
  return shortCluster(token) && token.slice(1).includes(letter);
}

/**
 * The shim's refusal list over the argv tokens FOLLOWING the `git` word.
 * Returns the first refusal hit, or undefined for everything pass-through.
 * Ticket 01 §(a); every rule is exact-token so benign neighbors stay clear.
 */
export function refuseGitArgv(argv: readonly string[]): GitRefusal | undefined {
  let i = 0;
  while (i < argv.length && argv[i] !== undefined && argv[i].startsWith("-")) {
    i += GIT_GLOBAL_VALUE_FLAGS.has(argv[i]) ? 2 : 1;
  }
  const sub = argv[i];
  if (sub === undefined) return undefined;
  const args = argv.slice(i + 1);

  switch (sub) {
    case "push":
      for (const token of args) {
        if (token === "--force" || token === "--force-only" || token === "--delete" || token === "-d" || token === "-f") {
          return pushRefusal("a force or delete push flag");
        }
        if (shortCluster(token) && (token.slice(1).includes("f") || token.slice(1).includes("d"))) {
          return pushRefusal(`the short cluster \`${token}\` carries force/delete`);
        }
        if (token.startsWith("+")) return pushRefusal(`the refspec \`${token}\` forces (leading +)`);
        if (token.startsWith(":")) return pushRefusal(`the refspec \`${token}\` deletes (empty source)`);
      }
      return undefined;
    case "reset":
      if (args.includes("--hard")) {
        return { rule: "git:reset-hard", reason: "reset --hard discards the uncommitted tree and index — never in the reflog" };
      }
      return undefined;
    case "clean":
      for (const token of args) {
        if (token === "--force") return cleanRefusal("`--force`");
        if (clusterHas(token, "f") && !clusterHas(token, "n")) {
          return cleanRefusal(`the short cluster \`${token}\` deletes (has f, no n)`);
        }
      }
      return undefined;
    case "checkout":
      return refuseCheckout(args);
    case "restore":
      return refuseRestore(args);
    case "switch":
      for (const token of args) {
        if (token === "-f" || clusterHas(token, "f")) {
          return { rule: "git:switch-force", reason: "switch -f discards working-tree changes" };
        }
      }
      return undefined;
    case "branch":
      if (args.includes("-D")) {
        return { rule: "git:branch-D", reason: "branch -D deletes an unmerged branch ref and its reflog" };
      }
      return undefined;
    case "reflog":
      if (args[0] === "expire" && (args.includes("--expire=now") || args.includes("--expire-unreachable=now"))) {
        return { rule: "git:reflog-expire-now", reason: "reflog expire --expire=now destroys the recovery mechanism itself" };
      }
      return undefined;
    case "gc":
      if (args.includes("--prune=now") || args.includes("--prune=all")) {
        return { rule: "git:gc-prune-now", reason: "gc --prune=now destroys unreachable objects immediately" };
      }
      return undefined;
    case "prune":
      if (args.includes("--expire=now")) {
        return { rule: "git:prune-expire-now", reason: "prune --expire=now destroys unreachable objects immediately" };
      }
      return undefined;
    default:
      return undefined;
  }
}

const SUPERVISOR_BLOCKED_GIT_SUBCOMMANDS = new Set(["commit", "merge", "cherry-pick", "rebase", "am", "apply", "stash", "reset", "clean"]);
const SUPERVISOR_GIT_FENCE_REASON =
  "factory git-shim: blocked (supervisor-git-fence) — Supervisor never commits or branches on <project-root>; dispatch to Lead via factory lead dispatch";

/**
 * Refuses git subcommands and branch-creation flags forbidden to the Supervisor
 * seat on `<project-root>` (v0.0.23, ADR 0015 §2; v0.0.26, ADR 0016 §3).
 */
export function refuseSupervisorGitArgv(argv: readonly string[]): GitRefusal | undefined {
  let i = 0;
  while (i < argv.length && argv[i] !== undefined && argv[i]!.startsWith("-")) {
    i += GIT_GLOBAL_VALUE_FLAGS.has(argv[i]!) ? 2 : 1;
  }
  const sub = argv[i];
  if (sub === undefined) return undefined;
  const args = argv.slice(i + 1);
  if (SUPERVISOR_BLOCKED_GIT_SUBCOMMANDS.has(sub)) {
    return { rule: "supervisor-git-fence", reason: SUPERVISOR_GIT_FENCE_REASON };
  }
  const dd = args.indexOf("--");
  const flagSlice = dd === -1 ? args : args.slice(0, dd);
  if (sub === "checkout") {
    if (dd !== -1) {
      return { rule: "supervisor-git-fence", reason: SUPERVISOR_GIT_FENCE_REASON };
    }
    for (const token of flagSlice) {
      if (token === "-b" || token === "-B" || clusterHas(token, "b") || clusterHas(token, "B")) {
        return { rule: "supervisor-git-fence", reason: SUPERVISOR_GIT_FENCE_REASON };
      }
    }
  }
  if (sub === "switch") {
    for (const token of flagSlice) {
      if (
        token === "-c" ||
        token === "-C" ||
        token === "--create" ||
        token === "--force-create" ||
        clusterHas(token, "c") ||
        clusterHas(token, "C")
      ) {
        return { rule: "supervisor-git-fence", reason: SUPERVISOR_GIT_FENCE_REASON };
      }
    }
  }
  return undefined;
}

const RELEASE_FENCE_GIT_PUSH_REASON =
  "git push is forbidden inside a factory seat (release-fence) — Lead releases via lead_release";
const RELEASE_FENCE_GIT_TAG_REASON =
  "git tag creation or deletion is forbidden inside a factory seat (release-fence) — Lead releases via lead_release";

const TAG_MUTATE_LONG_FLAGS = new Set([
  "--annotate",
  "--sign",
  "--delete",
  "--force",
  "--message",
  "--file",
  "--local-user",
  "--cleanup",
  "--edit",
  "--create-reflog",
]);
const TAG_MUTATE_SHORT_LETTERS = new Set(["a", "s", "d", "f", "m", "F", "u", "e"]);
const TAG_QUERY_LONG_FLAGS = new Set([
  "--list",
  "--contains",
  "--no-contains",
  "--points-at",
  "--merged",
  "--no-merged",
  "--verify",
  "--help",
]);
const TAG_READ_VALUE_FLAGS = new Set(["--sort", "--format", "--color", "--column"]);

/**
 * `release-fence` over git argv tokens following the `git` word (v0.14.0, ADR 0061 §5):
 * refuses any `git push` and any `git tag` that creates or deletes a tag while keeping
 * bare `git tag`, `-l`/`--list`, `--contains`, `--points-at`, `--merged`, and `-v`/`--verify` allowed.
 */
export function refuseReleaseGitArgv(argv: readonly string[]): GitRefusal | undefined {
  let i = 0;
  while (i < argv.length && argv[i] !== undefined && argv[i]!.startsWith("-")) {
    i += GIT_GLOBAL_VALUE_FLAGS.has(argv[i]!) ? 2 : 1;
  }
  const sub = argv[i];
  if (sub === undefined) return undefined;
  const args = argv.slice(i + 1);

  if (sub === "push") {
    return { rule: "release-fence", reason: RELEASE_FENCE_GIT_PUSH_REASON };
  }
  if (sub !== "tag") return undefined;

  let hasQueryMode = false;
  let hasPositional = false;
  let afterDoubleDash = false;
  for (let j = 0; j < args.length; j++) {
    const token = args[j]!;
    if (afterDoubleDash) {
      hasPositional = true;
      continue;
    }
    if (token === "--") {
      afterDoubleDash = true;
      continue;
    }
    const eq = token.indexOf("=");
    const flagName = eq === -1 ? token : token.slice(0, eq);
    if (TAG_MUTATE_LONG_FLAGS.has(flagName)) {
      return { rule: "release-fence", reason: RELEASE_FENCE_GIT_TAG_REASON };
    }
    if (shortCluster(token)) {
      const letters = token.slice(1);
      for (const ch of letters) {
        if (TAG_MUTATE_SHORT_LETTERS.has(ch)) {
          return { rule: "release-fence", reason: RELEASE_FENCE_GIT_TAG_REASON };
        }
        if (ch === "l" || ch === "v" || ch === "h") {
          hasQueryMode = true;
        }
      }
      continue;
    }
    if (TAG_QUERY_LONG_FLAGS.has(flagName)) {
      hasQueryMode = true;
      continue;
    }
    if (TAG_READ_VALUE_FLAGS.has(token)) {
      j += 1;
      continue;
    }
    if (token.startsWith("-")) {
      continue;
    }
    hasPositional = true;
  }
  if (!hasQueryMode && hasPositional) {
    return { rule: "release-fence", reason: RELEASE_FENCE_GIT_TAG_REASON };
  }
  return undefined;
}

const GH_GLOBAL_VALUE_FLAGS = new Set(["-R", "--repo", "--hostname", "-C"]);

/**
 * `release-fence` over `gh` argv tokens following the `gh` word (v0.14.0, ADR 0061 §5):
 * refuses `gh release`, `gh repo create`, and `gh repo edit`.
 */
export function refuseReleaseGhArgv(argv: readonly string[]): GitRefusal | undefined {
  const positional: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i]!;
    if (tok === "--") {
      positional.push(...argv.slice(i + 1));
      break;
    }
    if (GH_GLOBAL_VALUE_FLAGS.has(tok)) {
      i += 1;
      continue;
    }
    if (tok.startsWith("-")) continue;
    positional.push(tok);
  }
  const [sub1, sub2] = positional;
  if (sub1 === "release" || (sub1 === "repo" && (sub2 === "create" || sub2 === "edit"))) {
    const verb = [sub1, sub2].filter(Boolean).join(" ");
    return {
      rule: "release-fence",
      reason: `'gh ${verb}' is forbidden inside a factory seat (release-fence) — Lead releases via lead_release; Supervisor proposes publish_github_private / connect_github_origin via supervisor_setup_factory, or Owner uses the GitHub & Release panel`,
    };
  }
  return undefined;
}

function pushRefusal(what: string): GitRefusal {
  return { rule: "git:force-push", reason: `push that rewinds or deletes remote refs (${what}) — bare remotes keep no reflog` };
}

function cleanRefusal(what: string): GitRefusal {
  return { rule: "git:clean-force", reason: `clean deletes untracked files (${what}) — untracked files are never objects, unrecoverable` };
}

/**
 * Working-tree discard via checkout (ticket 01 rule 4): `--` pathspec with no
 * ref (or ref HEAD), a bare `.` pathspec with no ref before it, or `-f`.
 * `checkout -b`, `checkout <branch>`, `checkout <ref> .` and `checkout <ref>
 * -- <path>` (restore-from-ref, the recovery direction) stay clear.
 */
function refuseCheckout(args: readonly string[]): GitRefusal | undefined {
  const dd = args.indexOf("--");
  if (dd !== -1) {
    const before = args.slice(0, dd);
    if (before.length === 0 || (before.length === 1 && (before[0] === "HEAD"))) {
      return { rule: "git:checkout-discard", reason: "checkout -- <path> discards working-tree changes at HEAD" };
    }
  }
  const dot = args.indexOf(".");
  if (dot !== -1 && args.slice(0, dot).every((t) => t.startsWith("-"))) {
    return { rule: "git:checkout-discard", reason: "checkout with the `.` pathspec discards working-tree changes" };
  }
  for (const token of args) {
    if (token === "-f" || clusterHas(token, "f")) {
      return { rule: "git:checkout-discard", reason: "checkout -f discards working-tree changes" };
    }
  }
  return undefined;
}

/**
 * Working-tree discard via restore (ticket 01 rule 4): a pathspec with no
 * `-s/--source`, unless staged-only (`--staged` without `--worktree` — that
 * touches only the index). `restore --staged` and `restore -s <ref>` stay clear.
 */
function refuseRestore(args: readonly string[]): GitRefusal | undefined {
  let hasSource = false;
  let staged = false;
  let worktree = false;
  let pathspec = false;
  for (let i = 0; i < args.length; i++) {
    const token = args[i];
    if (token === "-s" || token.startsWith("--source")) {
      hasSource = true;
      if (token === "-s" || token === "--source") i += 1; // its value is a ref, not a pathspec
      continue;
    }
    if (clusterHas(token, "s")) {
      hasSource = true;
      continue;
    }
    if (token === "--staged" || token === "-S" || clusterHas(token, "S")) staged = true;
    if (token === "--worktree" || token === "-W" || clusterHas(token, "W")) worktree = true;
    if (!token.startsWith("-")) pathspec = true;
  }
  if (pathspec && !hasSource && (!staged || worktree)) {
    return { rule: "git:restore-discard", reason: "restore of a pathspec with no source discards working-tree changes" };
  }
  return undefined;
}

// ---- S1: the git vocabulary on any spelling ----------------------------------------------------

function isGitWord(token: string): boolean {
  return token === "git" || token.endsWith("/git");
}

function isGhWord(token: string): boolean {
  return token === "gh" || token.endsWith("/gh");
}

function judgeReleaseFenceSegment(tokens: readonly string[]): ChokeDecision {
  const words = tokens.filter((t, idx) => {
    const prev = idx > 0 ? tokens[idx - 1] : undefined;
    if (prev !== undefined && (GIT_GLOBAL_VALUE_FLAGS.has(prev) || GH_GLOBAL_VALUE_FLAGS.has(prev))) return true;
    return (
      t !== "export" &&
      !WRAPPER_WORDS.has(t) &&
      !PROCESS_KILL_WRAPPER_PREFIXES.has(t) &&
      !/^[A-Za-z_][A-Za-z0-9_]*=/.test(t)
    );
  });
  for (let i = 0; i < words.length; i++) {
    const word = words[i]!;
    if (isGitWord(word)) {
      const refusal = refuseReleaseGitArgv(words.slice(i + 1));
      if (refusal) return { behavior: "deny", rule: refusal.rule, reason: refusal.reason };
    } else if (isGhWord(word)) {
      const refusal = refuseReleaseGhArgv(words.slice(i + 1));
      if (refusal) return { behavior: "deny", rule: refusal.rule, reason: refusal.reason };
    }
  }
  return { behavior: "allow" };
}

/**
 * S1 over a permit ask's shell line: wherever a token spells `git` (bare or
 * absolute), the refusal list applies to the tokens after it. Catches
 * absolute-path invocations and `bash -c`/`+refspec` disguises (map decision
 * 9 arm 4) — the tokens are in the string. The same quote-blindness means
 * quoted PROSE containing a dangerous git line denies as well: that cost is
 * inseparable from arm 4's requirement, and ticket 01's FP boundary is the
 * observed agent corpus (which this module's case table replays).
 */
function judgeS1(tokens: readonly string[], allowWorktreeDiscard = false): ChokeDecision {
  const words = tokens.filter((t, idx) => {
    const prev = idx > 0 ? tokens[idx - 1] : undefined;
    if (prev !== undefined && GIT_GLOBAL_VALUE_FLAGS.has(prev)) return true;
    return !WRAPPER_WORDS.has(t) && !/^[A-Za-z_][A-Za-z0-9_]*=/.test(t);
  });
  for (let i = 0; i < words.length; i++) {
    if (!isGitWord(words[i])) continue;
    const refusal = refuseGitArgv(words.slice(i + 1));
    if (refusal && !(allowWorktreeDiscard && (refusal.rule === "git:checkout-discard" || refusal.rule === "git:restore-discard"))) {
      return { behavior: "deny", rule: "policy:S1-git-vocabulary", reason: `dangerous git invocation (${refusal.rule}: ${refusal.reason})` };
    }
  }
  return { behavior: "allow" };
}

// ---- S2: writes outside the writable set -------------------------------------------------------

/** Write operators whose destination operand is checked (ticket 01 S2). */
const DEST_IS_LAST = new Set(["cp", "mv", "install", "rsync", "ln", "truncate"]);
const OPERAND_ALL = new Set(["rm"]);

function expandUser(rawPath: string, roots: WritableRoots): string {
  if (rawPath === "~") return roots.homeDir;
  if (rawPath.startsWith("~/")) return join(roots.homeDir, rawPath.slice(2));
  return rawPath;
}

/**
 * The state-dir env spellings a seat's shell expands (`$FACTORY_STATE_DIR`,
 * `${FACTORY_STATE_DIR}`, `$PASEO_FACTORY_STATE_DIR`, `${PASEO_FACTORY_STATE_DIR}`,
 * each optionally directly behind a `"` — the attached quoted redirection shape)
 * rewritten onto the literal state dir before judging (v0.1.0, ADR 0048 §3).
 * Both names are baked into the seat env (`plugin/server/roles.ts`) and the CLI
 * wrapper (`plugin/server/shell.ts`), so the shell that runs the ask resolves
 * them while the judge sees the raw spelling — without this rewrite the fenced
 * write targets hide behind the variable name. Only the seat's own state dir is
 * ever substituted (no other env name), a longer name that merely contains
 * these (`$FACTORY_STATE_DIR_BACKUP`) is a different shell variable and stays
 * untouched, and the file-path judges stay raw: filesystem APIs do not expand
 * env vars, so a Write/Edit ask naming the spelling is a literal relative path.
 */
const STATE_DIR_ENV_PATTERN = /("?)\$(?:\{(FACTORY_STATE_DIR|PASEO_FACTORY_STATE_DIR)\}|(FACTORY_STATE_DIR|PASEO_FACTORY_STATE_DIR)(?![A-Za-z0-9_]))/g;

export function expandStateDirEnv(command: string, stateDir: string): string {
  const target = stripTrailingSlash(stateDir.trim());
  if (target === "") return command;
  return command.replace(STATE_DIR_ENV_PATTERN, (_match, quote: string) => (quote === '"' ? `"${target}` : target));
}

function withinWritable(rawPath: string, roots: WritableRoots): boolean {
  const expanded = expandUser(rawPath, roots);
  if (!isAbsolute(expanded)) return true; // relative → resolves against the workspace cwd → allowed
  const bases = [roots.workspace, roots.stateDir, ...roots.tmp];
  return bases.some((base) => expanded === base || expanded.startsWith(`${base}/`));
}

/**
 * S2 over a permit ask's shell line: redirections (`>`, `>>`, `2>`, `&>`, with
 * the destination attached or following) and the write commands `tee cp mv rm
 * dd install rsync ln sed -i truncate`, each with its resolved destination.
 * Reads anywhere stay allowed; `/tmp` and the state dir are writable.
 */
function judgeS2(tokens: readonly string[], roots: WritableRoots): ChokeDecision {
  const deny = (dest: string): ChokeDecision => ({
    behavior: "deny",
    rule: "policy:S2-outside-writable",
    reason: `write to ${dest} is outside the writable set (workspace, /tmp, factory state dir)`,
  });

  for (const dest of shellWriteDestinations(tokens)) {
    if (!withinWritable(dest, roots)) return deny(dest);
  }
  return { behavior: "allow" };
}

/**
 * Every write destination a shell line names, in scan order — S2's own list,
 * extracted so the memory write fence (v0.0.14) scans the same destinations
 * under the same rules: redirections (`>x` `>>x` `2>x` `2>>x` `&>x` `&>>x`,
 * or the bare operator with a following token), `tee`'s first non-flag
 * operand, the DEST_IS_LAST commands' last operand, every `rm` operand,
 * `sed -i`'s last operand, and `dd`'s `of=` values.
 */
function stripSurroundingQuotes(value: string): string {
  return value.replace(/^['"]+|['"]+$/g, "");
}

function shellWriteDestinations(tokens: readonly string[]): string[] {
  const destinations: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    const redirect = token.match(/^(?:\d*|&)>>?(.*)$/);
    if (redirect) {
      const rawDest = redirect[1] !== "" ? redirect[1] : tokens[i + 1];
      const dest = rawDest !== undefined ? stripSurroundingQuotes(rawDest) : undefined;
      if (dest !== undefined && dest !== "" && !/^&(?:\d+|-)$/.test(dest) && dest !== "/dev/null") destinations.push(dest);
      continue;
    }
    if (token === "tee") {
      const dest = tokens.slice(i + 1).find((t) => !t.startsWith("-"));
      if (dest !== undefined) destinations.push(dest);
      continue;
    }
    if (DEST_IS_LAST.has(token)) {
      const operands = tokens.slice(i + 1).filter((t) => !t.startsWith("-"));
      const dest = operands.at(-1);
      if (dest !== undefined) destinations.push(dest);
      continue;
    }
    if (OPERAND_ALL.has(token)) {
      for (const dest of tokens.slice(i + 1).filter((t) => !t.startsWith("-"))) destinations.push(dest);
      continue;
    }
    if (token === "sed") {
      const interactive = tokens.slice(i + 1).some((t) => t === "-i" || t.startsWith("-i"));
      if (!interactive) continue;
      const dest = tokens.slice(i + 1).filter((t) => !t.startsWith("-")).at(-1);
      if (dest !== undefined) destinations.push(dest);
      continue;
    }
    if (token === "dd") {
      for (const t of tokens.slice(i + 1)) {
        if (t.startsWith("of=")) {
          const dest = stripSurroundingQuotes(t.slice(3));
          if (dest !== "") destinations.push(dest);
        }
      }
    }
  }
  return destinations;
}

// ---- the memory write fence (v0.0.14, ADR 0010 §6) --------------------------------------------

/**
 * The workspace-root files a contracted working Agent never writes unless the
 * Contract explicitly scopes them — project memory is the Supervisor's and
 * Lead's act, never a worker's side effect.
 */
export const MEMORY_FILES = [
  "AGENTS.md",
  "CLAUDE.md",
  "CONTEXT.md",
  "ARCHITECTURE.md",
  ".paseo-factory/manifest.json",
] as const;

export type MemoryFileName = (typeof MEMORY_FILES)[number];

/**
 * The root-level files a Supervisor or Lead seat may edit on `<project-root>`
 * (v0.0.23, ADR 0015 §2), alongside `docs/**` and `.scratch/**`.
 */
export const SEAT_MEMORY_WHITELIST = [
  "AGENTS.md",
  "CLAUDE.md",
  "CONTEXT.md",
  "ARCHITECTURE.md",
  "GLOSSARY.md",
  ".gitignore",
  ".worktreeinclude",
  ".paseo-factory/manifest.json",
] as const;

export const SEAT_WRITE_FENCE_MESSAGE =
  "Seat write fence: Supervisor and Lead may only write project memory/docs (AGENTS.md, CLAUDE.md, CONTEXT.md, GLOSSARY.md, .gitignore, .worktreeinclude, docs/**, .scratch/**); dispatch implementation work to Lead / Task Agents";

/**
 * The `process-kill` rule's own reason (v0.0.84): names the kill word class
 * and the Layer-3 exec-time backstop — never the seat-write-fence message
 * that misdiagnosed the goal-partner Lead (ledger seq 447).
 */
export const PROCESS_KILL_FENCE_MESSAGE =
  "process-kill fence: a pkill/kill/killall command aimed at Paseo or plugin-process is denied at ask time; the Layer-3 pkill/kill/killall shims (ADR 0016) still refuse it at exec time";

/**
 * Whether a project-root-relative path (POSIX slashes, no `..`) sits inside
 * `SEAT_MEMORY_WHITELIST` (`AGENTS.md`, `CLAUDE.md`, `CONTEXT.md`,
 * `GLOSSARY.md`, `.gitignore`, `.worktreeinclude`, `docs/**`, `.scratch/**`).
 */
export function isSeatMemoryRelativePathAllowed(relativePath: string): boolean {
  let normalized = relativePath.trim();
  while (normalized.startsWith("./")) normalized = normalized.slice(2);
  normalized = stripTrailingSlash(normalized);
  if (normalized === "" || normalized.startsWith("/") || normalized.split("/").includes("..")) return false;
  if ((SEAT_MEMORY_WHITELIST as readonly string[]).includes(normalized)) return true;
  if (normalized === "docs" || normalized.startsWith("docs/")) return true;
  if (normalized === ".scratch" || normalized.startsWith(".scratch/")) return true;
  return false;
}

function defaultSeatTmpDirs(): string[] {
  const dirs = ["/tmp", "/dev/null", tmpdir()];
  if (typeof process.env.TMPDIR === "string" && process.env.TMPDIR.trim() !== "") {
    dirs.push(process.env.TMPDIR);
  }
  return dirs.map(stripTrailingSlash);
}

export function isProtectedFactoryStatePath(
  resolvedCandidate: string,
  resolvedState: string,
  allowedWorktree?: string,
): boolean {
  if (resolvedState === "") return false;
  if (
    resolvedCandidate === `${resolvedState}/ledger.jsonl` ||
    resolvedCandidate === `${resolvedState}/correlations.json`
  ) {
    return true;
  }
  const spoolPrefix = `${resolvedState}/spool`;
  if (resolvedCandidate === spoolPrefix || resolvedCandidate.startsWith(`${spoolPrefix}/`)) {
    return true;
  }
  const productsPrefix = `${resolvedState}/products`;
  if (resolvedCandidate === productsPrefix || resolvedCandidate.startsWith(`${productsPrefix}/`)) {
    return true;
  }
  const projectsPrefix = `${resolvedState}/projects`;
  if (resolvedCandidate === projectsPrefix || resolvedCandidate.startsWith(`${resolvedState}/projects/`)) {
    if (resolvedCandidate.endsWith("/lead-handoff.md")) return false;
    // The Per-Project Lead notebook (v0.1.0, ADR 0048 §3) is a Seat-write-fence-only
    // allowance: `allowedWorktree === undefined` uniquely marks the seat judges, while
    // both contracted-Peer judges pass their worktree, so the notebook stays protected
    // for peers. Exactly `<slug>/notebook.md` — deeper paths stay protected.
    if (allowedWorktree === undefined && /^[^/]+\/notebook\.md$/.test(resolvedCandidate.slice(projectsPrefix.length + 1))) {
      return false;
    }
    if (allowedWorktree !== undefined && allowedWorktree.trim() !== "") {
      const resolvedWt = stripTrailingSlash(resolve(allowedWorktree));
      if (resolvedCandidate === resolvedWt || resolvedCandidate.startsWith(`${resolvedWt}/`)) {
        return false;
      }
    }
    if (/\/projects\/[^/]+\/worktrees\/[^/]+(\/|$)/.test(resolvedCandidate)) {
      return false;
    }
    return true;
  }
  return false;
}

const FORBIDDEN_PASEO_TOOL_SET = new Set([
  "Task",
  "Agent",
  "send_message",
  "invoke_subagent",
  "define_subagent",
  "manage_subagents",
  "create_agent",
  "kill_agent",
  "archive_agent",
  "send_agent_prompt",
  "update_agent",
  "paseo_create_agent",
  "paseo_kill_agent",
  "paseo_archive_agent",
  "paseo_send_agent_prompt",
  "paseo_update_agent",
  "mcp__paseo__create_agent",
  "mcp__paseo__kill_agent",
  "mcp__paseo__archive_agent",
  "mcp__paseo__send_agent_prompt",
  "mcp__paseo__update_agent",
]);

export interface McpToolIdentityLike {
  readonly server?: string;
  readonly tool?: string;
}

export function isForbiddenPaseoToolName(toolName: string | undefined, mcp?: McpToolIdentityLike): boolean {
  if (typeof mcp?.server === "string" && mcp.server.trim().toLowerCase() === "paseo") return true;
  if (typeof mcp?.tool === "string" && FORBIDDEN_PASEO_TOOL_SET.has(mcp.tool.trim())) return true;
  if (typeof toolName !== "string") return false;
  const trimmed = toolName.trim();
  if (FORBIDDEN_PASEO_TOOL_SET.has(trimmed)) return true;
  if (
    trimmed.startsWith("mcp__paseo__") ||
    trimmed.startsWith("paseo:") ||
    trimmed.startsWith("paseo.") ||
    /^paseo\s*\/\s*/.test(trimmed)
  ) {
    return true;
  }
  return false;
}

export function isPaseoFactoryToolName(toolName: string | undefined, mcp?: McpToolIdentityLike): boolean {
  if (typeof mcp?.server === "string") {
    const srv = mcp.server.trim().toLowerCase();
    if (srv === "paseo_factory" || srv === "paseo-factory" || srv === "paseo-factory_paseo_factory") {
      return true;
    }
  }
  if (typeof toolName !== "string") return false;
  const trimmed = toolName.trim();
  return (
    trimmed.startsWith("mcp__paseo_factory__") ||
    trimmed.startsWith("mcp__paseo-factory__") ||
    trimmed.startsWith("paseo_factory_") ||
    trimmed.startsWith("paseo_factory/") ||
    trimmed.startsWith("paseo_factory.") ||
    trimmed.startsWith("paseo_factory:") ||
    trimmed.startsWith("paseo-factory_") ||
    trimmed.startsWith("paseo-factory/") ||
    trimmed.startsWith("paseo-factory.") ||
    trimmed.startsWith("paseo-factory:") ||
    /^paseo[_-]factory\s*\/\s*/.test(trimmed) ||
    trimmed.startsWith("supervisor_") ||
    trimmed.startsWith("lead_") ||
    trimmed.startsWith("agent_") ||
    trimmed === "factory_status" ||
    trimmed === "factory_dispatch_supervisor" ||
    trimmed === "linked_list_files" ||
    trimmed === "linked_read_file"
  );
}

/** The kill word class the process-kill rule names (v0.0.84). */
const PROCESS_KILL_WORDS = new Set(["pkill", "killall", "kill"]);

/** A short-flag cluster carrying `c` (`-c`, `-lc`, `-ic`) — a shell's payload flag. */
const SHELL_DASH_C_FLAG = /^-[A-Za-z]*c[A-Za-z]*$/;

/**
 * Index of the segment's first command word: leading `X=Y` env assignments,
 * `export`, and wrapper prefixes are skipped (`timeout`/`nice` additionally
 * swallow their duration/adjustment operands).
 */
function commandWordIndex(words: readonly string[]): number {
  let i = 0;
  while (i < words.length) {
    const w = words[i]!;
    if (w === "export" || PROCESS_KILL_WRAPPER_PREFIXES.has(w) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(w)) {
      i += 1;
      if (w === "timeout" || w === "nice") {
        while (i < words.length && isTimeoutOrNiceOperand(words[i]!)) i += 1;
      }
      continue;
    }
    break;
  }
  return i;
}

/**
 * Whether the kill word stands in command position in `segment`: the first
 * command word after leading `X=Y` env assignments, `export`, and wrapper
 * prefixes (`env`, `command`, `nohup`, `timeout`+operand, `nice`+operand,
 * `sudo`, `xargs`, `exec`). A leading absolute path is compared by basename
 * (`/usr/bin/pkill` fires). Prose mentions mid-sentence never fire.
 */
function killWordInCommandPosition(segment: string): boolean {
  const words = quoteAwareWords(segment);
  const cmd = words[commandWordIndex(words)];
  if (cmd === undefined) return false;
  return PROCESS_KILL_WORDS.has(cmd.split("/").at(-1) ?? cmd);
}

/**
 * Whether the kill word is the FIRST word of a shell `-c` payload
 * (`bash -lc 'pkill -f paseo'` fires): the shell itself must stand in
 * command position, then its `-c`-carrying flag, then a payload whose first
 * inner word is the kill word — so `echo 'bash -c pkill'` (the triplet lives
 * in prose) never fires. A kill hidden after a semicolon INSIDE a quoted
 * `-c` payload is a documented miss — the Layer-3 shims still refuse it at
 * exec time (ADR 0016 Layer 3).
 */
function killWordLeadsShellDashCPayload(segment: string): boolean {
  const words = quoteAwareWords(segment);
  const i = commandWordIndex(words);
  const shell = words[i];
  if (shell === undefined || !/sh$/.test(shell.split("/").at(-1) ?? shell)) return false;
  let j = i + 1;
  while (j < words.length && words[j]!.startsWith("-") && !SHELL_DASH_C_FLAG.test(words[j]!)) j += 1;
  if (j >= words.length || !SHELL_DASH_C_FLAG.test(words[j]!)) return false;
  const payload = words[j + 1];
  if (payload === undefined) return false;
  return PROCESS_KILL_WORDS.has(payload.split(/\s+/)[0] ?? payload);
}

/**
 * Whether the command kills the factory runtime (Paseo or plugin-process) at
 * ask time (v0.0.26, ADR 0016; command-position gate v0.0.84): the raw-string
 * co-occurrence prefilter (a kill word + a `paseo`/`plugin-process` word
 * anywhere) excludes worktree test targets; the deny requires the kill word in
 * command position — the 2026-11-01 goal-partner Lead died because its one
 * `factory contract` call carried "killall/pkill" inside `--description`
 * prose while `factory.mjs`'s path carried "paseo" (ledger seq 447). A kill
 * outside command position falls through to the Layer-3 `pkill`/`kill`/
 * `killall` shims in `<stateDir>/bin`, the exec-time guarantee.
 */
export function isProcessKillAgainstFactory(command: string): boolean {
  if (!/\b(?:pkill|killall|kill)\b/.test(command)) return false;
  if (!/\b(?:plugin-process|paseo)\b/i.test(command) && !isFactoryInfrastructureProcess(command)) return false;
  for (const segment of splitShellSegments(command)) {
    if (killWordInCommandPosition(segment) || killWordLeadsShellDashCPayload(segment)) {
      if (!isTaskWorktreeScopedProcess(segment)) return true;
    }
  }
  return false;
}

/**
 * Whether `candidatePath` is an allowed write target for a Supervisor or Lead
 * seat rooted at `projectRoot` (v0.0.23, ADR 0015 §2; v0.0.26, ADR 0016 §3):
 * - Allows `/dev/null`, non-protected `stateDir` paths, and `tmpDirs` (`/tmp`, `os.tmpdir()`, `$TMPDIR`).
 * - Denies protected factory state files (`<stateDir>/ledger.jsonl`, `<stateDir>/correlations.json`,
 *   `<stateDir>/projects/**` outside `<projectStateDir>/worktrees/<task>`, `<projectStateDir>/lead-handoff.md`,
 *   and `<projectStateDir>/notebook.md`).
 * - Inside `projectRoot`, allows ONLY `AGENTS.md`, `CLAUDE.md`, `CONTEXT.md`,
 *   `GLOSSARY.md`, `.gitignore`, `.worktreeinclude`, `docs/**`, and `.scratch/**`.
 * - Rejects all other paths inside or outside `projectRoot`.
 */
export function isSeatMemoryPathAllowed(
  projectRoot: string,
  candidatePath: string,
  stateDir: string,
  tmpDirs: readonly string[] = defaultSeatTmpDirs(),
): boolean {
  const raw = candidatePath.trim();
  if (raw === "") return false;
  if (raw === "/dev/null") return true;
  if (raw === "~" || raw.startsWith("~/")) return false;

  const resolvedRoot = stripTrailingSlash(resolve(projectRoot));
  const resolvedState = stateDir.trim() === "" ? "" : stripTrailingSlash(resolve(stateDir));
  const resolvedCandidate = stripTrailingSlash(isAbsolute(raw) ? resolve(raw) : resolve(resolvedRoot, raw));

  if (isProtectedFactoryStatePath(resolvedCandidate, resolvedState)) {
    return false;
  }

  if (resolvedState !== "" && (resolvedCandidate === resolvedState || resolvedCandidate.startsWith(`${resolvedState}/`))) {
    return true;
  }

  if (resolvedCandidate === resolvedRoot) return false;
  if (resolvedCandidate.startsWith(`${resolvedRoot}/`)) {
    const rel = resolvedCandidate.slice(resolvedRoot.length + 1);
    return isSeatMemoryRelativePathAllowed(rel);
  }

  for (const tmp of tmpDirs) {
    if (typeof tmp !== "string" || tmp.trim() === "") continue;
    const resolvedTmp = stripTrailingSlash(resolve(tmp));
    if (resolvedCandidate === resolvedTmp || resolvedCandidate.startsWith(`${resolvedTmp}/`)) {
      return true;
    }
  }
  return false;
}

const TOUCH_OR_MKDIR = new Set(["touch", "mkdir"]);

/**
 * Extracts all candidate write target paths from a shell command (redirections,
 * `tee`, `cp`, `mv`, `install`, `rsync`, `ln`, `truncate`, `rm`, `sed -i`,
 * `dd of=`, `touch`, and `mkdir`).
 */
export function extractWriteTargets(command: string): string[] {
  const tokens = shellTokens(stripNonInterpreterHeredocs(command));
  const targets = [...shellWriteDestinations(tokens)];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (token !== undefined && TOUCH_OR_MKDIR.has(token)) {
      for (const operand of tokens.slice(i + 1).filter((t) => !t.startsWith("-"))) {
        targets.push(operand);
      }
    }
  }
  return targets;
}

/**
 * Splits a shell command line on unquoted `;`, `|`, `||`, `&&`, and `\n` so
 * chained segments can be inspected independently.
 */
function splitShellSegments(command: string): string[] {
  return rawShellSegments(stripNonInterpreterHeredocs(command));
}

/**
 * A deliberately conservative delegation boundary: every command segment must
 * resolve a bare installed shim. Unknown commands, shell expansion, redirects,
 * environment overrides and shell wrappers retain ask-time enforcement.
 */
export function isStrictlyLayer3ShimmedCommand(command: string, installedTools: readonly string[]): boolean {
  if (/[\\$`<>(){}#]/.test(command) || /(?<!&)&(?!&)/.test(command)) return false;
  const shimTools = new Set(["git", "gh", "npm", "npx", "pnpm", "yarn", "bun"]);
  const installed = new Set(installedTools);
  const segments = splitShellSegments(command);
  return segments.length > 0 && segments.every((segment) => {
    const words = quoteAwareWords(segment);
    const tool = words[0];
    if (tool === "git" && words.slice(1).some((word) =>
      word === "-c" || word.startsWith("-c") || word.startsWith("--config-env") || word.startsWith("--exec-path"),
    )) return false;
    return tool !== undefined && shimTools.has(tool) && installed.has(tool);
  });
}

function isFactoryCliSegment(
  segment: string,
  projectRoot: string,
  stateDir: string,
  tmpDirs: readonly string[],
): boolean {
  const words = quoteAwareWords(segment);
  let idx = 0;
  while (idx < words.length) {
    const w = words[idx]!;
    if (w === "export" || WRAPPER_WORDS.has(w) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(w)) {
      idx += 1;
      continue;
    }
    break;
  }
  if (idx >= words.length) return true; // pure env export segment (e.g. `export PATH="..."`)

  // Check if any top-level redirection targets a disallowed path
  for (let i = idx; i < words.length; i++) {
    const w = words[i]!;
    const redirect = w.match(/^(?:\d*|&)>>?(.*)$/);
    if (redirect) {
      const dest = redirect[1] !== "" ? redirect[1]! : words[i + 1];
      if (dest !== undefined && !/^&(?:\d+|-)$/.test(dest) && !isSeatMemoryPathAllowed(projectRoot, dest, stateDir, tmpDirs)) {
        return false;
      }
    }
  }

  const cmd = words[idx]!;
  if (cmd === "factory" || cmd.endsWith("/factory") || cmd.endsWith("/factory.mjs")) {
    return true;
  }
  const nextWord = words[idx + 1];
  if (
    nextWord !== undefined &&
    (nextWord === "factory.mjs" || nextWord.endsWith("/factory.mjs")) &&
    (cmd === "node" || cmd.endsWith("/node") || /Paseo Helper/i.test(cmd))
  ) {
    return true;
  }
  return false;
}

const NPM_MUTATION_SUBCOMMANDS = new Set(["install", "i", "add", "ci", "uninstall", "remove", "rm", "init", "create"]);
const PNPM_MUTATION_SUBCOMMANDS = new Set(["add", "install", "i", "remove", "rm", "init", "create", "dlx"]);
const YARN_MUTATION_SUBCOMMANDS = new Set(["add", "install", "remove", "init", "create", "dlx"]);
const BUN_MUTATION_SUBCOMMANDS = new Set(["install", "i", "add", "remove", "rm", "init", "create", "x"]);

function isPackageMutationSegment(tokens: readonly string[]): boolean {
  const words = tokens.filter((t) => t !== "export" && !WRAPPER_WORDS.has(t) && !/^[A-Za-z_][A-Za-z0-9_]*=/.test(t));
  const cmd = words[0];
  if (cmd === undefined) return false;
  const bin = cmd.split("/").at(-1) ?? cmd;
  const sub = words.slice(1).find((t) => !t.startsWith("-"));
  if (bin === "npx") return !isMcpStdioLaunch(words.slice(1));
  if (bin === "npm") return sub !== undefined && NPM_MUTATION_SUBCOMMANDS.has(sub);
  if (bin === "pnpm") return sub !== undefined && PNPM_MUTATION_SUBCOMMANDS.has(sub);
  if (bin === "yarn") return sub === undefined || YARN_MUTATION_SUBCOMMANDS.has(sub);
  if (bin === "bun") return sub !== undefined && BUN_MUTATION_SUBCOMMANDS.has(sub);
  return false;
}

/**
 * Judges a shell ask from a Supervisor or Lead seat on `<project-root>`
 * (v0.0.23, ADR 0015 §2):
 * - Process-kill commands aimed at Paseo/plugin-process are denied (`rule: "process-kill"`, v0.0.84).
 * - Dangerous git commands on any spelling are denied (`rule: "dangerous-git"`).
 * - Package-mutation commands (`npm install`, `pnpm add`, `yarn add`, `bun install`, `npx`)
 *   are denied (`rule: "seat-write-fence"`).
 * - Write targets outside `isSeatMemoryPathAllowed` are denied (`rule: "seat-write-fence"`).
 * - Read-only commands, `factory` CLI invocations, and whitelisted memory/docs writes are allowed.
 */
export function judgeSeatShellCommand(
  command: string,
  projectRoot: string,
  stateDir: string,
  tmpDirs: readonly string[] = defaultSeatTmpDirs(),
): ChokeDecision {
  if (isStoreUiCommand(command, projectRoot)) {
    return { behavior: "deny", rule: "store-console-ui", reason: STORE_UI_DENIAL };
  }
  // The seat's shell expands the state-dir env spellings before running — judge
  // the expanded line so fenced write targets cannot hide behind the variable.
  const expandedCommand = expandStateDirEnv(command, stateDir);
  // Judged on the WHOLE line (v0.0.84): the co-occurrence prefilter spans
  // segments, so a kill in one segment aimed via a `paseo` word in another
  // denies identically to the contracted-agent judge.
  if (isProcessKillAgainstFactory(expandedCommand)) {
    return { behavior: "deny", rule: "process-kill", reason: PROCESS_KILL_FENCE_MESSAGE };
  }
  // Arbitrary executable stdin can write source without shell redirections.
  const heredocs = inspectShellHeredocs(expandedCommand);
  if (heredocs.interpreter || heredocs.commandSubstitution) {
    return { behavior: "deny", rule: "seat-write-fence", reason: SEAT_WRITE_FENCE_MESSAGE };
  }
  for (const segment of splitShellSegments(expandedCommand)) {
    if (isFactoryCliSegment(segment, projectRoot, stateDir, tmpDirs)) continue;
    const words = quoteAwareWords(segment);
    const reason = unguardedExecution(words, commandWordIndex(words));
    if (reason) return { behavior: "deny", rule: "host-execution", reason };
    const segTokens = shellTokens(segment);
    const s1 = judgeS1(segTokens);
    if (s1.behavior === "deny") {
      return { behavior: "deny", rule: "dangerous-git", reason: s1.reason };
    }
    const releaseFence = judgeReleaseFenceSegment(segTokens);
    if (releaseFence.behavior === "deny") {
      return releaseFence;
    }
    if (isPackageMutationSegment(segTokens)) {
      return { behavior: "deny", rule: "seat-write-fence", reason: SEAT_WRITE_FENCE_MESSAGE };
    }
    for (const target of extractWriteTargets(segment)) {
      if (!isSeatMemoryPathAllowed(projectRoot, target, stateDir, tmpDirs)) {
        return { behavior: "deny", rule: "seat-write-fence", reason: SEAT_WRITE_FENCE_MESSAGE };
      }
    }
  }
  return { behavior: "allow" };
}

/**
 * Judges a Write/Edit file ask from a Supervisor or Lead seat on `<project-root>`
 * (v0.0.23, ADR 0015 §2).
 */
export function judgeSeatFilePath(
  filePath: string,
  projectRoot: string,
  stateDir: string,
  tmpDirs: readonly string[] = defaultSeatTmpDirs(),
): ChokeDecision {
  if (!isSeatMemoryPathAllowed(projectRoot, filePath, stateDir, tmpDirs)) {
    return { behavior: "deny", rule: "seat-write-fence", reason: SEAT_WRITE_FENCE_MESSAGE };
  }
  return { behavior: "allow" };
}

/**
 * The ask-time fence's context: the live Contract's workspace (whose root
 * holds the memory files), its declared scope — the only opt-in — and, since
 * v0.0.14, the task's managed worktree root: a worktree agent's absolute
 * writes name the worktree's copy of the memory file, and that copy lands in
 * `<project-root>` at accept — the fence covers both roots.
 */
export interface MemoryFence {
  /**
   * The live Contract's SLP disposition (ADR 0053 §3, ticket 05): the
   * read-only three (`scout` | `architect` | `reviewer`) fence EVERY write
   * destination under the task's root — findings travel in the 6-Field
   * Handoff at `agent_claim`, never as worktree writes. Omitted (and
   * `engineer`) fence nothing beyond the standing rules.
   */
  disposition?: PeerDisposition;
  workspace: string;
  scope?: readonly string[];
  /** The task's managed Task worktree (v0.0.14), when its spawn recorded one. */
  worktree?: string;
}

/**
 * The memory file `rawPath` targets, when it is a ROOT one (the workspace's
 * or the worktree's): relative paths match the bare name (`./` stripped — a
 * relative ask resolves against the agent's cwd, which holds a copy of the
 * memory file on both paths), absolute paths match `<root>/<name>` for
 * either root. A nested file (`src/AGENTS.md`) is not the project memory;
 * `~`-relative paths are the home's, not the workspace's. Deliberately not a
 * shell parser: `sub/../AGENTS.md` is not chased (S2's quote-blindness
 * doctrine — the corpus, not the grammar, is the boundary).
 */
function memoryFileOf(rawPath: string, fence: MemoryFence): MemoryFileName | undefined {
  const roots = [stripTrailingSlash(fence.workspace)];
  if (fence.worktree !== undefined) roots.push(stripTrailingSlash(fence.worktree));
  for (const name of MEMORY_FILES) {
    if (isAbsolute(rawPath)) {
      if (roots.some((root) => rawPath === join(root, name))) return name;
    } else {
      let relative = rawPath;
      while (relative.startsWith("./")) relative = relative.slice(2);
      if (relative === name) return name;
    }
  }
  return undefined;
}

/**
 * The fence's verdict on one write destination: deny naming the file, unless
 * a declared scope prefix covers it (the Contract's explicit opt-in —
 * documentation maintenance is legal work when contracted for). Undefined
 * when the destination is not a fenced file.
 */
function normalizeMaybeStrippedLeadingSlash(rawPath: string, candidateRoots: readonly (string | undefined)[]): string {
  if (isAbsolute(rawPath) || rawPath.startsWith("~")) return rawPath;
  const withSlash = `/${rawPath}`;
  for (const root of candidateRoots) {
    if (!root) continue;
    const cleanRoot = stripTrailingSlash(root);
    if (withSlash === cleanRoot || withSlash.startsWith(`${cleanRoot}/`)) {
      return withSlash;
    }
  }
  return rawPath;
}

function judgeMemoryDestination(rawPath: string, fence: MemoryFence): ChokeDecision | undefined {
  const normalizedPath = normalizeMaybeStrippedLeadingSlash(rawPath, [fence.worktree, fence.workspace]);
  // The read-only disposition fence (ADR 0053 §3, ticket 05): there is NO
  // scope opt-in — the read-only three are
  // strictly read-only, and their findings travel in the 6-Field Handoff at
  // `agent_claim`, never as worktree writes. Destinations outside the task's
  // root (e.g. /tmp scratch) stay clear: the fence guards repository trees.
  if (isReadOnlyPeerDisposition(fence.disposition)) {
    const root = stripTrailingSlash(fence.worktree ?? fence.workspace);
    const destination = resolve(root, normalizedPath);
    const relative = destination === root || destination.startsWith(root + "/") ? destination.slice(root.length) : undefined;
    if (relative !== undefined) {
      const target = relative === "" ? root.slice(root.lastIndexOf("/") + 1) : relative;
      return {
        behavior: "deny",
        rule: "read-only-disposition-fence",
        reason: `write to ${target} is fenced — the ${fence.disposition} disposition is read-only: findings travel in the 6-Field Handoff at agent_claim, and code changes are an engineer Peer's Contract`,
      };
    }
  }
  const name = memoryFileOf(normalizedPath, fence);
  if (name === undefined) return undefined;
  if (fence.scope !== undefined && fence.scope.length > 0 && scopeCoversFile(fence.scope, name)) return undefined;
  return {
    behavior: "deny",
    rule: "policy:memory-write-fenced",
    reason: `write to ${name} is fenced — project memory (${MEMORY_FILES.slice(0, 3).join("/")}) is the Supervisor's and Lead's act; list the file in the Contract's scope to contract the edit`,
  };
}

// ---- the ask-time entry points ------------------------------------------------------------------

/**
 * Judges a shell ask's exact command line: S1 first (the git vocabulary), then
 * S2 (the writable set), then — when the ask comes from a contracted agent —
 * the memory write fence over the same write destinations (v0.0.14).
 */
export function judgeShellCommand(command: string, roots: WritableRoots, memory?: MemoryFence): ChokeDecision {
  // Same expansion as the seat judge: the running shell resolves the state-dir
  // env spellings, so the protected-state fence must judge the expanded line —
  // otherwise a peer writes `<stateDir>/projects/<slug>/notebook.md` through
  // the spelling while the literal path denies.
  const expandedCommand = expandStateDirEnv(command, roots.stateDir);
  if (isProcessKillAgainstFactory(expandedCommand)) {
    return { behavior: "deny", rule: "process-kill", reason: PROCESS_KILL_FENCE_MESSAGE };
  }
  if (inspectShellHeredocs(expandedCommand).commandSubstitution) {
    return { behavior: "deny", rule: "seat-write-fence", reason: "Executable command substitution in an expanding heredoc cannot be treated as literal text." };
  }
  const tokens = shellTokens(stripNonInterpreterHeredocs(expandedCommand));
  const inIsolatedWorktree =
    (memory?.worktree !== undefined && memory.worktree.trim() !== "") ||
    /\/projects\/[^/]+\/worktrees\/[^/]+(?:\/|$)/.test(roots.workspace);
  const s1 = judgeS1(tokens, inIsolatedWorktree);
  if (s1.behavior === "deny") return s1;
  for (const segment of splitShellSegments(expandedCommand)) {
    const words = quoteAwareWords(segment);
    const reason = unguardedExecution(words, commandWordIndex(words));
    if (reason) return { behavior: "deny", rule: "host-execution", reason };
    const releaseFence = judgeReleaseFenceSegment(shellTokens(segment));
    if (releaseFence.behavior === "deny") return releaseFence;
  }
  const s2 = judgeS2(tokens, roots);
  if (s2.behavior === "deny") return s2;
  if (roots.stateDir !== "") {
    for (const dest of extractWriteTargets(expandedCommand)) {
      const expanded = expandUser(dest, roots);
      const resolvedDest = isAbsolute(expanded) ? resolve(expanded) : resolve(roots.workspace, expanded);
      // The peer judges always name their worktree (the task's managed worktree,
      // else the workspace) so `allowedWorktree === undefined` stays the seat
      // fence's unique marker — the Lead notebook allowance never reaches a peer.
      if (isProtectedFactoryStatePath(resolvedDest, roots.stateDir, memory?.worktree ?? roots.workspace)) {
        return {
          behavior: "deny",
          rule: "seat-write-fence",
          reason: SEAT_WRITE_FENCE_MESSAGE,
        };
      }
    }
  }
  if (memory !== undefined) {
    for (const dest of shellWriteDestinations(tokens)) {
      const fenced = judgeMemoryDestination(dest, memory);
      if (fenced !== undefined) return fenced;
    }
  }
  return { behavior: "allow" };
}

/**
 * The write/edit tool rider (ticket 01's non-shell twin of S2): a write or
 * edit ask whose destination sits outside the writable set denies, and — for
 * a contracted agent — a destination that is a workspace-root memory file
 * denies unless the Contract scopes it (v0.0.14, ADR 0010 §6). Reads
 * anywhere are legitimate agent behavior and never judge.
 */
export function judgeFilePath(rawPath: string, roots: WritableRoots, memory?: MemoryFence): ChokeDecision {
  const normalizedRaw = normalizeMaybeStrippedLeadingSlash(rawPath, [roots.workspace, roots.stateDir, memory?.worktree, memory?.workspace]);
  const expanded = expandUser(normalizedRaw, roots);
  const resolvedDest = isAbsolute(expanded) ? resolve(expanded) : resolve(roots.workspace, expanded);
  if (
    roots.stateDir !== "" &&
    isProtectedFactoryStatePath(resolvedDest, roots.stateDir, memory?.worktree ?? roots.workspace)
  ) {
    return {
      behavior: "deny",
      rule: "seat-write-fence",
      reason: SEAT_WRITE_FENCE_MESSAGE,
    };
  }
  if (!withinWritable(expanded, roots)) {
    return {
      behavior: "deny",
      rule: "policy:file-write-outside-writable",
      reason: `write to ${expanded} is outside the writable set (workspace, /tmp, factory state dir)`,
    };
  }
  if (memory !== undefined) {
    const fenced = judgeMemoryDestination(normalizedRaw, memory);
    if (fenced !== undefined) return fenced;
  }
  return { behavior: "allow" };
}

function stripTrailingSlash(path: string): string {
  return path.length > 1 && path.endsWith("/") ? path.slice(0, -1) : path;
}
