/**
 * Read-only Store release phase stepper & elapsed progress summary (ADR 0079).
 * Shared across `NowRunningSection` (Team tab), `StoreReleaseCard` (Project tab),
 * and `FactoryOverviewView` (`Store releases` strip).
 *
 * Function components only — zero `class` syntax reaches the Hermes bundle.
 */
import type { PluginTheme } from "@getpaseo/plugin";
import { Text, View } from "react-native";
import type {
  StoreReleaseHoleSummary,
  StoreReleasePhaseSummary,
  StoreReleaseRunSummary,
} from "../../shared/view.ts";
import { Btn, ToneBadge, formatRelativeAgo } from "../kit/pill.tsx";
import { RADIUS, SPACING, factoryPalette, text, tint } from "../kit/theme.ts";

/** Formats elapsed duration cleanly for Store release progress rows. */
export function formatElapsedDuration(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (minutes < 60) return seconds === 0 ? `${minutes}m` : `${minutes}m ${seconds}s`;
  const hours = Math.floor(minutes / 60);
  const remMinutes = minutes % 60;
  return remMinutes === 0 ? `${hours}h` : `${hours}h ${remMinutes}m`;
}

export function storeReleaseRunStatusColour(
  palette: ReturnType<typeof factoryPalette>,
  status: string,
): string {
  if (status === "completed") return palette.ok;
  if (status === "failed") return palette.bad;
  if (status === "paused-hole" || status === "running" || status === "interrupted") return palette.wait;
  return palette.idle;
}

function findRemoteRange(
  phases: readonly StoreReleasePhaseSummary[],
  activeRun: boolean,
): {
  phase: StoreReleasePhaseSummary;
  fromIdx: number;
  toIdx: number;
  ghRunUrl: string | null;
} | null {
  for (let i = 0; i < phases.length; i++) {
    const phase = phases[i]!;
    const remote = phase.remoteDispatch;
    if (remote == null) continue;
    const isActiveRemote = phase.state === "waiting-async" || (activeRun && remote.status === "in_progress");
    if (!isActiveRemote && remote.ghRunUrl === undefined) continue;
    const fromIdx = remote.fromPhase ? phases.findIndex((p) => p.id === remote.fromPhase) : i;
    const toIdx = remote.toPhase ? phases.findIndex((p) => p.id === remote.toPhase) : i;
    return {
      phase,
      fromIdx: fromIdx >= 0 ? fromIdx : i,
      toIdx: toIdx >= 0 ? toIdx : i,
      ghRunUrl: remote.ghRunUrl ?? null,
    };
  }
  return null;
}

function latestGhRunUrl(phases: readonly StoreReleasePhaseSummary[]): string | null {
  for (let i = phases.length - 1; i >= 0; i--) {
    const url = phases[i]?.remoteDispatch?.ghRunUrl;
    if (typeof url === "string" && url.trim() !== "") return url;
  }
  return null;
}

function phaseAppearance(
  palette: ReturnType<typeof factoryPalette>,
  phase: StoreReleasePhaseSummary,
  index: number,
  remoteActive: boolean,
  remoteRange: { fromIdx: number; toIdx: number } | null,
): { glyph: string; colour: string; active: boolean } {
  if (phase.state === "green" || phase.state === "completed") {
    return { glyph: "✓", colour: palette.ok, active: false };
  }
  if (phase.state === "red" || phase.state === "failed") {
    return { glyph: "✕", colour: palette.bad, active: true };
  }
  if (phase.state === "paused-hole") {
    return { glyph: "⏸", colour: palette.wait, active: true };
  }
  if (phase.state === "waiting-async" || phase.state === "running") {
    return { glyph: "●", colour: palette.lead, active: true };
  }
  if (
    remoteActive &&
    remoteRange !== null &&
    index >= remoteRange.fromIdx &&
    index <= remoteRange.toIdx
  ) {
    return { glyph: "⋯", colour: palette.lead, active: true };
  }
  return { glyph: "○", colour: palette.idle, active: false };
}

/** Shared read-only Store release phase stepper and status summary. */
export function StoreReleaseStepper({
  theme,
  run,
  activeHole = null,
  now,
  compact = false,
  mobile = false,
  allowButtons = true,
  testID = "store-release-stepper",
  onOpenUrl,
  onOpenReleaseLab,
}: {
  theme: PluginTheme;
  run: StoreReleaseRunSummary;
  activeHole?: StoreReleaseHoleSummary | null;
  now: number;
  compact?: boolean;
  mobile?: boolean;
  allowButtons?: boolean;
  testID?: string;
  onOpenUrl?: (url: string) => void;
  onOpenReleaseLab?: () => void;
}) {
  const palette = factoryPalette(theme);
  const visiblePhases = (run.phases ?? []).filter((phase) => phase.state !== "skipped");
  const isRunning = run.status === "running";
  const isHole = run.status === "paused-hole" || activeHole !== null;
  const isInterrupted = run.status === "interrupted" || run.stale === true;
  const remote = findRemoteRange(visiblePhases, isRunning);
  const remoteActive = isRunning && remote !== null && remote.phase.state === "waiting-async";
  const ghRunUrl = remote?.ghRunUrl ?? latestGhRunUrl(visiblePhases);

  const createdMs = Date.parse(run.createdAt);
  const endMs =
    isRunning || isHole
      ? now
      : Date.parse(run.completedAt ?? run.updatedAt);
  const elapsedLabel =
    Number.isFinite(createdMs) && Number.isFinite(endMs)
      ? formatElapsedDuration(Math.max(0, endMs - createdMs))
      : null;

  const activePhaseIdx = visiblePhases.findIndex(
    (phase) => phase.state === "running" || phase.state === "waiting-async",
  );
  const activePhase = activePhaseIdx >= 0 ? visiblePhases[activePhaseIdx]! : null;
  const failedPhase = visiblePhases.find((phase) => phase.state === "red" || phase.state === "failed");

  let statusLine: string | null = null;
  if (remoteActive && remote !== null) {
    const startNum = remote.fromIdx + 1;
    const endNum = remote.toIdx + 1;
    const rangeLabel = endNum > startNum ? `Phases ${startNum}–${endNum}` : `Phase ${startNum}`;
    const parts = [`Running on GitHub Actions (${rangeLabel})`];
    if (elapsedLabel !== null) parts.push(`Elapsed ${elapsedLabel}`);
    parts.push(`Updated ${formatRelativeAgo(run.updatedAt, now)}`);
    statusLine = parts.join(" · ");
  } else if (isHole && activeHole !== null) {
    const parts = [`Paused at ${activeHole.phase} (${activeHole.kind})`];
    if (elapsedLabel !== null) parts.push(`Elapsed ${elapsedLabel}`);
    statusLine = parts.join(" · ");
  } else if (isRunning) {
    const parts: string[] = [];
    if (activePhase !== null) {
      parts.push(`Phase ${activePhaseIdx + 1}/${visiblePhases.length}: ${activePhase.label}`);
    } else if (run.executionTarget === "github-actions") {
      parts.push("Running on GitHub Actions");
    } else {
      parts.push("Running locally");
    }
    if (elapsedLabel !== null) parts.push(`Elapsed ${elapsedLabel}`);
    statusLine = parts.join(" · ");
  } else if (isInterrupted) {
    statusLine = `Runner process no longer active · last updated ${formatRelativeAgo(run.updatedAt, now)}`;
  } else if (run.status === "failed" && failedPhase !== undefined) {
    const parts = [`Failed at ${failedPhase.label}`];
    if (elapsedLabel !== null) parts.push(`Duration ${elapsedLabel}`);
    statusLine = parts.join(" · ");
  } else if (run.status === "completed" && elapsedLabel !== null) {
    statusLine = `Completed in ${elapsedLabel}`;
  }

  const showGhBtn = allowButtons && ghRunUrl !== null && onOpenUrl !== undefined;
  const showLabBtn = allowButtons && !mobile && onOpenReleaseLab !== undefined;

  return (
    <View testID={testID} style={{ gap: compact ? SPACING[1] : SPACING[1.5] }}>
      {visiblePhases.length > 0 ? (
        <View
          testID={`${testID}-phases`}
          style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: SPACING[1] }}
        >
          {visiblePhases.map((phase, index) => {
            const look = phaseAppearance(
              palette,
              phase,
              index,
              remoteActive,
              remote === null ? null : { fromIdx: remote.fromIdx, toIdx: remote.toIdx },
            );
            return (
              <View
                key={phase.id}
                testID={`${testID}-phase-${phase.id}`}
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 4,
                  paddingHorizontal: compact ? 6 : 8,
                  paddingVertical: compact ? 2 : 3,
                  borderRadius: RADIUS.sm,
                  borderWidth: 1,
                  borderColor: look.active ? tint(look.colour, "77") : theme.colors.border,
                  backgroundColor: look.active ? tint(look.colour, "18") : theme.colors.surface0,
                }}
              >
                <Text style={{ ...text(theme, "badge"), color: look.colour, fontSize: 10 }}>
                  {look.glyph}
                </Text>
                <Text
                  style={{
                    ...text(theme, "badge"),
                    color: look.active || phase.state === "green" ? theme.colors.foreground : theme.colors.foregroundMuted,
                    fontSize: compact ? 10 : 11,
                  }}
                >
                  {phase.label}
                </Text>
              </View>
            );
          })}
        </View>
      ) : null}

      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          flexWrap: "wrap",
          gap: SPACING[1.5],
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: SPACING[1.5], flex: 1, minWidth: 180 }}>
          {run.executionTarget === "github-actions" ? (
            <ToneBadge theme={theme} label="GitHub Actions" colour={palette.lead} dot={remoteActive} pill={false} />
          ) : null}
          {run.versionName !== undefined ? (
            <Text style={text(theme, "code", "foregroundMuted")}>
              {`v${run.versionName}${run.buildNumber !== undefined ? ` (b${run.buildNumber}` : ""}${run.versionCode !== undefined ? `${run.buildNumber !== undefined ? "/" : " ("}vc${run.versionCode})` : run.buildNumber !== undefined ? ")" : ""}`}
            </Text>
          ) : null}
          {statusLine !== null ? (
            <Text
              testID={`${testID}-status`}
              style={{
                ...text(theme, "meta", isInterrupted ? "statusWarning" : undefined),
                fontVariant: ["tabular-nums"],
              }}
            >
              {statusLine}
            </Text>
          ) : null}
        </View>

        {showGhBtn || showLabBtn ? (
          <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: SPACING[1.5] }}>
            {showGhBtn ? (
              <Btn
                theme={theme}
                small
                variant="secondary"
                icon="ExternalLink"
                testID={`${testID}-gh-actions`}
                label="GitHub Actions ↗"
                onPress={() => onOpenUrl(ghRunUrl)}
              />
            ) : null}
            {showLabBtn ? (
              <Btn
                theme={theme}
                small
                variant="secondary"
                icon="Rocket"
                testID={`${testID}-release-lab`}
                label="Release Lab"
                onPress={onOpenReleaseLab}
              />
            ) : null}
          </View>
        ) : null}
      </View>
    </View>
  );
}
