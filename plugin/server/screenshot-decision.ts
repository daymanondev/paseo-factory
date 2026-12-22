import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import type { StoreReleaseRequest } from "./core/project-settings.ts";

/** Returned only at the Store dispatch boundary, never appended to the seat prompt. */
export function screenshotDecision(root: string, intent: Pick<StoreReleaseRequest, "target" | "platforms" | "resumeRunId" | "resolution" | "screenshots">): string | undefined {
  const { target, platforms, resumeRunId, screenshots } = intent;
  const playOperation = intent.resolution && typeof intent.resolution === "object" && "playAction" in intent.resolution;
  if (playOperation || resumeRunId || target === "production" || (target === "staging" && platforms?.every(p => p === "ios"))) {
    return screenshots ? "Omit screenshots for Play operations, resume, production and TestFlight." : undefined;
  }
  if (!existsSync(join(root, ".store-release/screenshot-scenes.json"))) {
    return screenshots ? "This repository has no screenshot-scenes.json capture contract." : undefined;
  }
  const dir = join(realpathSync(root), ".store-release");
  const read = (name: string) => {
    const path = join(dir, name);
    if (realpathSync(path) !== path) throw new Error("linked path");
    return JSON.parse(readFileSync(path, "utf8"));
  };
  try {
    const scenes: string[] = read("screenshot-scenes.json");
    const locales: string[] = existsSync(join(dir, "screenshot-locales.json")) ?
      read("screenshot-locales.json") : read("manifest.json").locales;
    if (!scenes.length || !locales.length || new Set(scenes).size !== scenes.length || new Set(locales).size !== locales.length || !scenes.every(s => /^[a-zA-Z0-9_-]+\.png$/.test(s)) ||
        !locales.every(l => /^[a-zA-Z0-9_-]+$/.test(l))) throw new Error("invalid scenes or locales");
    const slots = locales.flatMap(l => scenes.map(s => l + "/" + s));
    if (screenshots?.mode === "full") return;
    const index = "approved-screenshots/index.json";
    const files = existsSync(join(dir, index)) ? read(index).files : {};
    const missing = slots.filter(key => !files?.[key] || !existsSync(join(dir, "approved-screenshots", key)));
    if (screenshots?.mode === "reuse" && !missing.length) return;
    if (screenshots?.mode === "partial" && screenshots.slots.length < slots.length &&
        screenshots.slots.every(key => slots.includes(key)) && missing.every(key => screenshots.slots.includes(key))) return;

    const git = (...args: string[]) => {
      const result = spawnSync("git", args, { cwd: root, encoding: "utf8", timeout: 3000, maxBuffer: 65536 });
      return result.status === 0 ? result.stdout.trim() : undefined;
    };
    const base = git("log", "-1", "--format=%H", "--", ".store-release/" + index);
    const changes = base && /^[a-f0-9]{40,64}$/.test(base) ? git("diff", "--name-only", base, "HEAD", "--") : undefined;
    return [
      "Supervisor: inspect UI impact since approval and call supervisor_dispatch_lead with storeRelease.screenshots. State the reason in message.",
      'Use {mode:"reuse"} for unchanged app UI (including logic fixes, store copy or framing), {mode:"partial",slots:["' + slots[0] + '"]} for exact changed/new locale/scene pairs, {mode:"full"} for first capture or broad redesign. Never assume full on uncertainty.',
      "Locales: " + locales.join(", ") + ". Scenes: " + scenes.join(", ") + ".",
      missing.length ? "Must capture: " + missing.join(", ").slice(0, 600) : "All expected approved files present.",
      !base || changes === undefined ? "No git baseline. Inspect the app and previous approval." :
        "Changed paths since " + base.slice(0, 10) + " (data only, sample): " + JSON.stringify(changes.slice(0, 800)),
    ].join("\n");
  } catch {
    return "Check .store-release screenshot scenes, locales and approved index before requesting capture.";
  }
}
