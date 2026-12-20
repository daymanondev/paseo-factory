import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { readRepoManifest } from "./docs-alignment.ts";

const BASELINE_FILES = ["AGENTS.md", "CLAUDE.md", "CONTEXT.md"] as const;

function isRegularFile(workspace: string, relPath: string): boolean {
  try {
    return statSync(join(workspace, relPath)).isFile();
  } catch {
    return false;
  }
}

function isStrictAgentsShim(workspace: string, relPath: string): boolean {
  try {
    if (!statSync(join(workspace, relPath)).isFile()) return false;
    return readFileSync(join(workspace, relPath), "utf8").trim() === "@AGENTS.md";
  } catch {
    return false;
  }
}

/** Probe the execution workspace, including Task worktrees, before suggesting reads. */
export function projectMemoryPresence(workspace?: string): string {
  if (!workspace) return "Project memory: check the Seat kickoff packet; read only files marked present and skip absent files.";

  const manifestRes = readRepoManifest(workspace);
  let present: string[];
  let absent: string[];

  if (manifestRes.ok) {
    const docs = manifestRes.manifest.docs;
    const claudeShim = docs.claudeShim;
    const omitClaudeShim = isStrictAgentsShim(workspace, claudeShim);
    const ordered = [
      docs.entry,
      ...(omitClaudeShim ? [] : [claudeShim]),
      docs.architecture,
      docs.productSpec,
    ].filter((file): file is string => typeof file === "string" && file.length > 0);
    const candidates = [...new Set(ordered)];
    present = candidates.filter((file) => isRegularFile(workspace, file));
    absent = candidates.filter((file) => !present.includes(file));
  } else {
    const omitClaudeShim = isStrictAgentsShim(workspace, "CLAUDE.md");
    const candidates = BASELINE_FILES.filter((file) => !(omitClaudeShim && file === "CLAUDE.md"));
    present = candidates.filter((file) => isRegularFile(workspace, file));
    if (isRegularFile(workspace, "ARCHITECTURE.md")) {
      present.push("ARCHITECTURE.md");
    }
    absent = candidates.filter((file) => !present.includes(file));
  }

  if (!present.length) {
    return "Project memory: none present on disk (AGENTS.md, CLAUDE.md, CONTEXT.md are absent — do not call read_file on them)";
  }
  if (absent.length === 0) {
    return `Project memory: read before acting: ${present.join(", ")}`;
  }
  return `Project memory: read before acting: ${present.join(", ")}; ${absent.map((file) => `${file} (absent — do not call read_file)`).join("; ")}`;
}
