import type { ChildProcess } from "node:child_process";

/** Gates own a detached process group; wrappers preserve the child's native outcome. */
export function killProcessGroup(child: ChildProcess, signal: NodeJS.Signals = "SIGKILL"): void {
  if (child.pid === undefined || process.platform === "win32") {
    child.kill(signal);
    return;
  }
  try { process.kill(-child.pid, signal); }
  catch { child.kill(signal); }
}

/** Run in a native executable wrapper after spawning its real executable. */
export function inheritChildOutcome(child: ChildProcess, onError: (error: Error) => void): void {
  const forwarded: NodeJS.Signals[] = ["SIGINT", "SIGTERM", "SIGHUP"];
  const handlers = new Map(forwarded.map((signal) => [signal, () => { child.kill(signal); }]));
  for (const [signal, handler] of handlers) process.on(signal, handler);
  child.on("error", (error) => {
    onError(error);
    process.exit(127);
  });
  child.on("close", (code, signal) => {
    if (signal !== null) {
      for (const [forwardedSignal, handler] of handlers) process.removeListener(forwardedSignal, handler);
      process.kill(process.pid, signal);
    } else process.exit(code ?? 1);
  });
}

/** Infrastructure stays protected even when its arguments mention a Task worktree. */
export function isFactoryInfrastructureProcess(text: string): boolean {
  return /(?:^|[\s/])paseo(?:\s|$)|Paseo\.app|Paseo Helper|paseo-factory\/bin\/|runtime-bin\/|(?:bridge|driver|factory|claim)\.mjs|plugin-process|opencode/i.test(text.replace(/\\/g, "/"));
}

/** A managed Task path overrides the broad factory-state protection for test processes. */
export function isTaskWorktreeScopedProcess(text: string): boolean {
  const normalized = text.replace(/\\/g, "/");
  const paths = /[^\s"'`;|&]*\/projects\/[^/\s"'`;|&]+\/worktrees\/[^/\s"'`;|&]+(?:\/[^\s"'`;|&]*)?/g;
  return paths.test(normalized)
    && !/(?:^|\/)\.\.(?:\/|$)/.test(normalized)
    && !isFactoryInfrastructureProcess(normalized)
    // A scoped path must never mask another daemon target or command.
    && !/plugin-process|paseo|opencode/i.test(normalized.replace(paths, ""));
}

/** PATH tools that can start builds or execute project code (ADR 0106). */
export const HOST_EXECUTABLES = [
  "npm", "npx", "pnpm", "yarn", "bun", "node", "deno", "tsx", "tsc", "vitest", "jest",
  "gradle", "gradlew", "mvn", "mvnw", "xcodebuild", "swift", "swiftc", "make", "cmake",
  "ninja", "cargo", "go", "dotnet", "pytest", "python", "python3", "java", "javac", "flutter",
];

export function unguardedExecution(words: readonly string[], index: number): string | undefined {
  const executable = words[index] ?? "";
  const name = executable.split("/").pop()!;
  if (!HOST_EXECUTABLES.includes(name)) return;
  if (name !== executable || words.slice(0, index).some(w => w.startsWith("PATH=") || w === "sudo")) {
    return "Execution would bypass the Factory host slot. Use a managed PATH command or ask the Lead for a Gate.";
  }
}
