/**
 * "Store Release" card on the Project panel's Project tab (Tickets 06–07, ADR 0066).
 * Pure React Native view: defaults to a compact summary bar (1 slim line on
 * non-mobile Projects, 2 lines on mobile Projects) and auto-expands only when
 * Owner attention is needed (active Hole, failed lastRun, or missing Vault
 * keys while mode !== "off"), preserving manual collapse across snapshot polls.
 * Mobile renders strictly read-only with zero buttons.
 */
import type { PluginTheme } from "@getpaseo/plugin";
import { useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { Text, View } from "react-native";
import type {
  StoreExecutionTarget,
  StoreReleaseMode,
  StoreReleasePlatform,
  StoreReleaseRunSummary,
  StoreReleaseVaultReadiness,
  StoreReleaseView,
} from "../../shared/view.ts";
import { AlertRow, Btn, Card, SegmentedControl, ToneBadge, formatRelativeAgo } from "../kit/pill.tsx";
import { SPACING, factoryPalette, text } from "../kit/theme.ts";
import { StoreReleaseStepper, storeReleaseRunStatusColour } from "./store-release-progress.tsx";

export const STORE_RELEASE_MODES: readonly StoreReleaseMode[] = ["off", "on-request", "auto-staging"];

export const STORE_RELEASE_MODE_MEANINGS: Record<StoreReleaseMode, string> = {
  off: "Store uploads disabled — Lead refuses store releases.",
  "on-request": "Lead builds and uploads to store staging only on explicit Supervisor dispatch.",
  "auto-staging": "Lead automatically stages mobile builds after GitHub Release succeeds; production still requires approval.",
};

export interface StoreReleaseCardFeedback {
  text: string;
  tone: "info" | "success" | "error";
}

export interface StoreReleaseActions {
  setMode?: (mode: StoreReleaseMode) => void | Promise<void>;
  setExecutionTarget?: (target: StoreExecutionTarget) => void | Promise<void>;
  clearPendingRequest?: () => void | Promise<void>;
  openAssetStudio?: (runId?: string, tab?: "brand" | "screenshots") => void | Promise<void>;
  prepareStoreAssets?: () => void | Promise<void>;
}

/** Allows `https://` and loopback / RFC1918 LAN / Tailscale CGNAT `http://host:port` Studio URLs; rejects `javascript:`, `file:`, `data:`, and public `http://`. */
export function isSafeStudioUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol === "https:") return true;
    if (parsed.protocol !== "http:" || parsed.port === "") return false;
    const host = parsed.hostname.toLowerCase();
    if (host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]") return true;
    const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
    if (!ipv4) return false;
    const a = Number(ipv4[1]);
    const b = Number(ipv4[2]);
    const c = Number(ipv4[3]);
    const d = Number(ipv4[4]);
    if ([a, b, c, d].some((n) => n < 0 || n > 255)) return false;
    if (a === 10) return true;
    if (a === 192 && b === 168) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    return false;
  } catch {
    return false;
  }
}

const PLATFORM_LABELS: Record<StoreReleasePlatform, string> = {
  android: "Android",
  ios: "iOS",
  expo: "Expo",
};

type FactoryPalette = ReturnType<typeof factoryPalette>;

function missingVaultKeysForPlatforms(
  platforms: readonly StoreReleasePlatform[],
  vault: StoreReleaseVaultReadiness,
): string[] {
  const needsApple = platforms.includes("ios") || platforms.includes("expo");
  const needsAndroid = platforms.includes("android") || platforms.includes("expo");
  const missing: string[] = [];
  if (needsApple) {
    if (!vault.ascKey) missing.push("ASC .p8");
    if (!vault.appleTeamId) missing.push("Team ID");
  }
  if (needsAndroid && !vault.gplayJson) {
    missing.push("GPlay JSON");
  }
  return missing;
}

function assetsStatusBadgeMeta(
  palette: FactoryPalette,
  status: StoreReleaseView["assetsStatus"],
): { label: string; colour: string; dot: boolean } {
  if (status === "approved") return { label: "Assets · Approved", colour: palette.ok, dot: true };
  if (status === "draft") return { label: "Assets · Draft", colour: palette.wait, dot: true };
  return { label: "Assets · Not set", colour: palette.idle, dot: false };
}

function modeColour(palette: FactoryPalette, mode: StoreReleaseMode): string {
  if (mode === "auto-staging") return palette.ok;
  if (mode === "on-request") return palette.lead;
  return palette.idle;
}

function formatRunHeadline(run: StoreReleaseRunSummary, now: number): string {
  const platforms = run.platforms.length > 0 ? run.platforms.map((p) => PLATFORM_LABELS[p as StoreReleasePlatform] ?? p).join(", ") : "none";
  const when = formatRelativeAgo(run.completedAt ?? run.updatedAt, now);
  return `${run.playbook} · ${platforms} · ${run.id} · ${when}`;
}

function StoreReleaseRow({
  theme,
  wide,
  label,
  testID,
  children,
}: {
  theme: PluginTheme;
  wide: boolean;
  label: string;
  testID?: string;
  children: ReactNode;
}) {
  return (
    <View
      {...(testID === undefined ? {} : { testID })}
      style={wide ? { flexDirection: "row", alignItems: "flex-start", gap: SPACING[3] } : { gap: SPACING[1] }}
    >
      <View style={wide ? { width: 124, flexShrink: 0, paddingTop: 2 } : undefined}>
        <Text style={text(theme, "label")}>{label}</Text>
      </View>
      <View style={wide ? { flex: 1, minWidth: 0, gap: SPACING[1] } : { gap: SPACING[1] }}>
        {children}
      </View>
    </View>
  );
}

function cleanStoreFailureHeadline(raw: string): string {
  const marker = "--- key diagnostics ---";
  const markerIdx = raw.lastIndexOf(marker);
  const focused = markerIdx !== -1 ? raw.slice(markerIdx + marker.length) : raw;
  const nonEnv = focused
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !/^Runner (?:env|host):/i.test(line));
  const lines =
    nonEnv.length > 1
      ? nonEnv.filter((line) => !/^\*\*\s*(?:EXPORT|ARCHIVE)\s+FAILED\s*\*\*$/i.test(line))
      : nonEnv;
  if (lines.length === 0) return raw.trim().slice(0, 200);
  const chosen =
    lines.find((line) =>
      /^(?:error:|fatal:|FAILURE:|Exception\b|\*\*\s*[A-Z ]+FAILED\s*\*\*)/i.test(line),
    ) ??
    lines.find((line) => !/^warning:/i.test(line)) ??
    lines[0]!;
  const cleaned = chosen
    .replace(/\.?\s*Expected one of:\s*['"`].*$/i, "")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned.length > 200 ? `${cleaned.slice(0, 199)}…` : cleaned;
}

function LatestRunDetail({
  theme,
  palette,
  lastRun,
  activeHole = null,
  now,
  mobile = false,
  inlinePrefix,
  onOpenUrl,
}: {
  theme: PluginTheme;
  palette: FactoryPalette;
  lastRun: StoreReleaseRunSummary | null;
  activeHole?: StoreReleaseView["activeHole"];
  now: number;
  mobile?: boolean;
  inlinePrefix?: string;
  onOpenUrl?: (url: string) => void;
}) {
  const rawFailureText =
    lastRun?.failure !== null && lastRun?.failure !== undefined
      ? `${lastRun.failure.failureClass} · ${lastRun.failure.code}: ${cleanStoreFailureHeadline(lastRun.failure.message)}`
      : lastRun?.error !== null && lastRun?.error !== undefined
        ? cleanStoreFailureHeadline(lastRun.error)
        : null;
  const upstreamPath = lastRun?.failure?.upstreamIssuePath;
  const upstreamBasename = upstreamPath ? (upstreamPath.split(/[\\/]/).pop() ?? upstreamPath) : null;
  return (
    <View style={{ gap: SPACING[1] }}>
      <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: SPACING[1.5] }}>
        {inlinePrefix !== undefined ? <Text style={text(theme, "label")}>{inlinePrefix}</Text> : null}
        {lastRun === null ? (
          <Text style={text(theme, "meta")}>No store runs yet</Text>
        ) : (
          <>
            <ToneBadge
              theme={theme}
              label={lastRun.status}
              colour={storeReleaseRunStatusColour(palette, lastRun.status)}
              dot={lastRun.status !== "pending"}
            />
            <Text style={{ ...text(theme, "meta"), color: theme.colors.foreground }}>
              {formatRunHeadline(lastRun, now)}
            </Text>
          </>
        )}
      </View>
      {lastRun !== null && (lastRun.phases?.length ?? 0) > 0 ? (
        <StoreReleaseStepper
          theme={theme}
          run={lastRun}
          activeHole={activeHole}
          now={now}
          compact
          mobile={mobile}
          allowButtons={!mobile}
          testID="factory-panel-store-release-stepper"
          {...(onOpenUrl === undefined ? {} : { onOpenUrl })}
        />
      ) : null}
      {rawFailureText !== null ? (
        <Text style={{ ...text(theme, "meta"), color: palette.bad }} numberOfLines={2}>
          {rawFailureText}
        </Text>
      ) : null}
      {upstreamBasename ? (
        <Text style={text(theme, "meta")} numberOfLines={1}>
          {`Upstream issue: ${upstreamBasename}`}
        </Text>
      ) : null}
    </View>
  );
}

export function StoreReleaseCard({
  theme,
  storeRelease,
  mobile,
  now,
  busy = false,
  feedback = null,
  wide = false,
  actions = {},
  onOpenAssetStudio,
  onOpenReleaseLab,
  onOpenSettings,
  onOpenVault,
  onOpenUrl,
}: {
  theme: PluginTheme;
  storeRelease: StoreReleaseView;
  mobile: boolean;
  now: number;
  busy?: boolean;
  feedback?: StoreReleaseCardFeedback | null;
  wide?: boolean;
  actions?: StoreReleaseActions;
  onOpenAssetStudio?: (runId?: string, tab?: "brand" | "screenshots") => void | Promise<void>;
  onOpenReleaseLab?: () => void;
  onOpenSettings?: () => void;
  onOpenVault?: () => void;
  onOpenUrl?: (url: string) => void;
}) {
  const palette = factoryPalette(theme);
  const openVault = onOpenVault ?? onOpenSettings;
  const missingKeys = missingVaultKeysForPlatforms(storeRelease.platforms, storeRelease.vault);
  const needsVaultWarning = missingKeys.length > 0 && storeRelease.mode !== "off";
  const attentionKey =
    storeRelease.activeHole !== null
      ? `hole:${storeRelease.activeHole.runId}:${storeRelease.activeHole.pausedAt}`
      : storeRelease.lastRun?.status === "running"
        ? `run:${storeRelease.lastRun.id}`
        : storeRelease.lastRun?.status === "failed"
          ? `fail:${storeRelease.lastRun.id}`
          : needsVaultWarning
            ? `vault:${missingKeys.join(",")}`
            : "";

  const [expanded, setExpanded] = useState(attentionKey !== "");
  const prevProjectRootRef = useRef(storeRelease.projectRoot);
  const prevAttentionKeyRef = useRef(attentionKey);

  useEffect(() => {
    if (storeRelease.projectRoot !== prevProjectRootRef.current) {
      prevProjectRootRef.current = storeRelease.projectRoot;
      prevAttentionKeyRef.current = attentionKey;
      setExpanded(attentionKey !== "");
      return;
    }
    if (attentionKey !== prevAttentionKeyRef.current) {
      prevAttentionKeyRef.current = attentionKey;
      if (attentionKey !== "") {
        setExpanded(true);
      }
    }
  }, [storeRelease.projectRoot, attentionKey]);

  const activeModeColour = modeColour(palette, storeRelease.mode);
  const effectiveTarget: StoreExecutionTarget = storeRelease.executionTarget ?? "local";
  const targetInteractive = !mobile && actions.setExecutionTarget !== undefined;
  const assetsBadge = assetsStatusBadgeMeta(palette, storeRelease.assetsStatus);
  const platformLabels = storeRelease.platforms.map((p) => PLATFORM_LABELS[p]);
  const modeInteractive = !mobile && actions.setMode !== undefined;
  const runnerReady = storeRelease.runner.installed && storeRelease.runner.enabled && storeRelease.runner.binPath !== null;
  const headerStudioHandler =
    onOpenAssetStudio !== undefined
      ? () => {
          const runId = storeRelease.activeHole?.kind === "store-assets-approval" ? storeRelease.activeHole.runId : undefined;
          const tab = storeRelease.activeHole?.kind === "store-assets-approval" ? storeRelease.activeHole.recommendedTab : undefined;
          void onOpenAssetStudio(runId, tab);
        }
      : actions.openAssetStudio !== undefined
        ? () => {
            const runId = storeRelease.activeHole?.kind === "store-assets-approval" ? storeRelease.activeHole.runId : undefined;
            const tab = storeRelease.activeHole?.kind === "store-assets-approval" ? storeRelease.activeHole.recommendedTab : undefined;
            void actions.openAssetStudio!(runId, tab);
          }
        : undefined;
  const runnerNote = !storeRelease.runner.installed
    ? "factory-release-lab not installed"
    : !storeRelease.runner.enabled
      ? "factory-release-lab disabled"
      : storeRelease.runner.binPath === null
        ? "factory-release-lab runner CLI unavailable"
        : "Runner ready (factory-release-lab)";

  const needsAndroid = storeRelease.platforms.includes("android") || storeRelease.platforms.includes("expo");
  const keystoreCheck: { label: string; colour: string; dot: boolean } | null =
    !needsAndroid || storeRelease.vault.androidKeystore === undefined
      ? null
      : storeRelease.vault.androidKeystore === "vault"
        ? { label: "Keystore · Ready", colour: palette.ok, dot: true }
        : storeRelease.vault.androidKeystore === "local_only"
          ? { label: "Keystore · Local only", colour: palette.wait, dot: true }
          : { label: "Keystore · Auto on Day-0", colour: palette.idle, dot: false };

  const vaultChecks: readonly { label: string; colour: string; dot: boolean }[] = [
    { label: storeRelease.vault.ascKey ? "ASC .p8 · Ready" : "ASC .p8 · Missing", colour: storeRelease.vault.ascKey ? palette.ok : palette.idle, dot: storeRelease.vault.ascKey },
    { label: storeRelease.vault.appleTeamId ? "Team ID · Ready" : "Team ID · Missing", colour: storeRelease.vault.appleTeamId ? palette.ok : palette.idle, dot: storeRelease.vault.appleTeamId },
    { label: storeRelease.vault.gplayJson ? "GPlay JSON · Ready" : "GPlay JSON · Missing", colour: storeRelease.vault.gplayJson ? palette.ok : palette.idle, dot: storeRelease.vault.gplayJson },
    ...(keystoreCheck === null ? [] : [keystoreCheck]),
  ];

  return (
    <Card theme={theme} testID="factory-panel-store-release">
      {!storeRelease.isMobile ? (
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: SPACING[2] }}>
          <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", flex: 1, minWidth: 0, gap: SPACING[1.5] }}>
            <Text style={{ ...text(theme, "badge"), textTransform: "uppercase" }}>Store Release</Text>
            <ToneBadge
              theme={theme}
              label={storeRelease.mode}
              colour={activeModeColour}
              dot={storeRelease.mode !== "off"}
            />
            <Text style={text(theme, "meta")}>No mobile platforms detected</Text>
          </View>
          {!mobile ? (
            <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: SPACING[1.5] }}>
              {openVault !== undefined ? (
                <Btn
                  theme={theme}
                  small
                  variant="secondary"
                  icon="Shield"
                  testID="factory-panel-store-release-vault-shortcut"
                  label="Vault"
                  onPress={openVault}
                />
              ) : null}
              <Btn
                theme={theme}
                small
                variant="ghost"
                testID="factory-panel-store-release-toggle"
                label={expanded ? "▾ Hide" : "Configure ▾"}
                onPress={() => setExpanded(!expanded)}
              />
            </View>
          ) : null}
        </View>
      ) : (
        <View style={{ gap: SPACING[1.5] }}>
          <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: SPACING[2] }}>
            <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", flex: 1, minWidth: 0, gap: SPACING[1.5] }}>
              <Text style={{ ...text(theme, "badge"), textTransform: "uppercase" }}>Store Release</Text>
              <ToneBadge
                theme={theme}
                label={storeRelease.mode}
                colour={activeModeColour}
                dot={storeRelease.mode !== "off"}
              />
              {storeRelease.executionTarget !== undefined ? (
                <ToneBadge
                  theme={theme}
                  testID="factory-panel-store-release-target-badge"
                  label={storeRelease.executionTarget === "github-actions" ? "GitHub Actions" : "Local"}
                  colour={storeRelease.executionTarget === "github-actions" ? palette.lead : palette.idle}
                  dot={false}
                />
              ) : null}
              {storeRelease.platforms.map((platform) => (
                <ToneBadge
                  key={platform}
                  theme={theme}
                  label={PLATFORM_LABELS[platform]}
                  colour={palette.peer}
                  dot={false}
                />
              ))}
              <ToneBadge
                theme={theme}
                label={missingKeys.length === 0 ? "Vault ready" : `Vault · ${missingKeys.length} missing`}
                colour={missingKeys.length === 0 ? palette.ok : storeRelease.mode === "off" ? palette.idle : palette.wait}
                dot={missingKeys.length === 0 || storeRelease.mode !== "off"}
              />
              {keystoreCheck !== null ? (
                <ToneBadge
                  theme={theme}
                  label={keystoreCheck.label}
                  colour={keystoreCheck.colour}
                  dot={keystoreCheck.dot}
                />
              ) : null}
              <ToneBadge
                theme={theme}
                testID="factory-panel-store-release-assets-badge"
                label={assetsBadge.label}
                colour={assetsBadge.colour}
                dot={assetsBadge.dot}
              />
              {!expanded && storeRelease.activeHole !== null ? (
                <ToneBadge theme={theme} label="Active Hole" colour={palette.wait} />
              ) : null}
              {!expanded && storeRelease.lastRun?.status === "failed" ? (
                <ToneBadge theme={theme} label="Failed" colour={palette.bad} />
              ) : null}
            </View>
            {!mobile ? (
              <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: SPACING[1.5] }}>
                {openVault !== undefined ? (
                  <Btn
                    theme={theme}
                    small
                    variant="secondary"
                    icon="Shield"
                    testID="factory-panel-store-release-vault-shortcut"
                    label="Vault"
                    onPress={openVault}
                  />
                ) : null}
                <Btn
                  theme={theme}
                  small
                  variant={storeRelease.assetsStatus === undefined || storeRelease.assetsStatus === "not-set" ? "primary" : "secondary"}
                  icon={storeRelease.assetsStatus === "approved" ? "RefreshCw" : "Wrench"}
                  testID="factory-panel-store-release-prepare-assets"
                  label={storeRelease.assetsStatus === "approved" ? "Refresh Store Assets" : "Prepare Store Assets"}
                  disabled={busy || actions.prepareStoreAssets === undefined}
                  onPress={() => {
                    void actions.prepareStoreAssets?.();
                  }}
                />
                <Btn
                  theme={theme}
                  small
                  variant={storeRelease.assetsStatus === "draft" || storeRelease.activeHole?.kind === "store-assets-approval" ? "primary" : "secondary"}
                  icon="Palette"
                  testID="factory-panel-store-release-open-studio"
                  label="Asset Studio"
                  disabled={busy || !runnerReady || headerStudioHandler === undefined}
                  onPress={() => {
                    headerStudioHandler?.();
                  }}
                />
                <Btn
                  theme={theme}
                  small
                  variant="secondary"
                  icon="Rocket"
                  testID="factory-panel-store-release-open-lab"
                  label="Release Lab"
                  disabled={onOpenReleaseLab === undefined}
                  onPress={() => onOpenReleaseLab?.()}
                />
                <Btn
                  theme={theme}
                  small
                  variant="ghost"
                  testID="factory-panel-store-release-toggle"
                  label={expanded ? "▾ Hide" : "Configure ▾"}
                  onPress={() => setExpanded(!expanded)}
                />
              </View>
            ) : null}
          </View>
          <View testID="factory-panel-store-release-last">
            <LatestRunDetail
              theme={theme}
              palette={palette}
              lastRun={storeRelease.lastRun}
              activeHole={storeRelease.activeHole}
              now={now}
              mobile={mobile}
              inlinePrefix="Latest run"
              {...(onOpenUrl === undefined ? {} : { onOpenUrl })}
            />
          </View>
        </View>
      )}

      {expanded ? (
        <View
          style={{
            gap: SPACING[2.5],
            paddingTop: SPACING[2.5],
            borderTopWidth: 1,
            borderTopColor: theme.colors.border,
          }}
        >
          <StoreReleaseRow
            theme={theme}
            wide={wide}
            label="Store release mode"
            testID="factory-panel-store-release-mode"
          >
            <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: SPACING[1.5] }}>
              {modeInteractive ? (
                <SegmentedControl
                  theme={theme}
                  size="sm"
                  optionTestIDPrefix="factory-panel-store-release-mode"
                  value={storeRelease.mode}
                  disabled={busy}
                  onChange={(m) => {
                    if (m !== storeRelease.mode) void actions.setMode?.(m);
                  }}
                  options={[
                    { value: "off", label: "off", accentColour: palette.idle },
                    { value: "on-request", label: "on-request", accentColour: palette.lead },
                    { value: "auto-staging", label: "auto-staging", accentColour: palette.ok },
                  ]}
                />
              ) : (
                <ToneBadge
                  theme={theme}
                  label={storeRelease.mode}
                  colour={activeModeColour}
                  dot={storeRelease.mode !== "off"}
                />
              )}
              {busy ? (
                <Text testID="factory-panel-store-release-pending" style={text(theme, "meta")}>
                  Saving…
                </Text>
              ) : null}
              {storeRelease.pendingRequest !== null ? (
                <View style={{ flexDirection: "row", alignItems: "center", gap: SPACING[1] }}>
                  <ToneBadge
                    theme={theme}
                    label={
                      storeRelease.pendingRequest.platforms && storeRelease.pendingRequest.platforms.length > 0
                        ? `Pending request: ${storeRelease.pendingRequest.target} (${storeRelease.pendingRequest.platforms.join(", ")})`
                        : `Pending request: ${storeRelease.pendingRequest.target}`
                    }
                    colour={palette.wait}
                  />
                  {!mobile && actions.clearPendingRequest !== undefined ? (
                    <Btn
                      theme={theme}
                      small
                      variant="ghost"
                      label="Clear"
                      testID="factory-panel-store-release-clear-request"
                      disabled={busy}
                      onPress={() => {
                        void actions.clearPendingRequest?.();
                      }}
                    />
                  ) : null}
                </View>
              ) : null}
            </View>
            <Text style={text(theme, "meta")}>{STORE_RELEASE_MODE_MEANINGS[storeRelease.mode]}</Text>
          </StoreReleaseRow>

          {storeRelease.isMobile ? (
            <StoreReleaseRow
              theme={theme}
              wide={wide}
              label="Execution target"
              testID="factory-panel-store-release-target"
            >
              <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: SPACING[1.5] }}>
                {targetInteractive ? (
                  <SegmentedControl
                    theme={theme}
                    size="sm"
                    optionTestIDPrefix="factory-panel-store-release-target"
                    value={effectiveTarget}
                    disabled={busy}
                    onChange={(nextTarget) => {
                      if (nextTarget !== effectiveTarget) void actions.setExecutionTarget?.(nextTarget);
                    }}
                    options={[
                      { value: "local", label: "Local", accentColour: palette.idle },
                      { value: "github-actions", label: "GitHub Actions", accentColour: palette.lead },
                    ]}
                  />
                ) : (
                  <ToneBadge
                    theme={theme}
                    label={effectiveTarget === "github-actions" ? "GitHub Actions" : "Local"}
                    colour={effectiveTarget === "github-actions" ? palette.lead : palette.idle}
                    dot={false}
                  />
                )}
              </View>
              <Text style={text(theme, "meta")}>
                {effectiveTarget === "github-actions"
                  ? storeRelease.remoteDispatchRepo
                    ? `Remote runner via Hub: ${storeRelease.remoteDispatchRepo}`
                    : "Remote runner via per-repo GitHub Actions workflow"
                  : "Builds and uploads run locally on this machine."}
              </Text>
            </StoreReleaseRow>
          ) : null}

          {feedback !== null ? (
            <Text
              testID="factory-panel-store-release-feedback"
              style={{
                ...text(theme, "label"),
                color:
                  feedback.tone === "error"
                    ? palette.bad
                    : feedback.tone === "success"
                      ? palette.ok
                      : palette.wait,
              }}
            >
              {feedback.text}
            </Text>
          ) : null}

          <StoreReleaseRow theme={theme} wide={wide} label="Platforms" testID="factory-panel-store-release-platforms">
            {storeRelease.platforms.length === 0 ? (
              <Text style={text(theme, "meta")}>None detected (non-mobile project)</Text>
            ) : (
              <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: SPACING[1.5] }}>
                {storeRelease.platforms.map((platform) => (
                  <ToneBadge
                    key={platform}
                    theme={theme}
                    label={PLATFORM_LABELS[platform]}
                    colour={palette.peer}
                    dot={false}
                  />
                ))}
              </View>
            )}
            <Text style={runnerReady ? text(theme, "meta") : { ...text(theme, "meta"), color: palette.wait }}>
              {runnerNote}
            </Text>
          </StoreReleaseRow>

          <StoreReleaseRow theme={theme} wide={wide} label="Private vault" testID="factory-panel-store-release-vault">
            <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: SPACING[1.5] }}>
              {vaultChecks.map((item) => (
                <ToneBadge
                  key={item.label}
                  theme={theme}
                  label={item.label}
                  colour={item.colour}
                  dot={item.dot}
                />
              ))}
            </View>
            {needsVaultWarning ? (
              <AlertRow
                theme={theme}
                testID="factory-panel-store-release-vault-warning"
                colour={palette.wait}
                title={`Missing Vault keys for ${platformLabels.join(" / ")}`}
                wide={wide}
                actions={
                  !mobile && openVault !== undefined ? (
                    <Btn
                      theme={theme}
                      small
                      variant="secondary"
                      icon="Settings"
                      testID="factory-panel-store-release-open-vault-settings"
                      label="Open Vault Settings"
                      onPress={openVault}
                    />
                  ) : undefined
                }
              >
                <Text style={text(theme, "meta")}>
                  {`Missing: ${missingKeys.join(", ")}. Import them in Factory Settings → Vault.`}
                </Text>
              </AlertRow>
            ) : null}
          </StoreReleaseRow>

          {storeRelease.activeHole !== null ? (() => {
            const hole = storeRelease.activeHole;
            const isAssetStudioHole = hole.kind === "store-assets-approval";
            const effectiveExecutionTarget = hole.executionTarget ?? storeRelease.lastRun?.executionTarget;
            const studioUrl = hole.studioUrl;
            const handleOpenStudio =
              onOpenAssetStudio !== undefined
                ? () => { void onOpenAssetStudio(hole.runId, hole.recommendedTab); }
                : actions.openAssetStudio !== undefined
                  ? () => { void actions.openAssetStudio!(hole.runId, hole.recommendedTab); }
                  : studioUrl !== undefined && isSafeStudioUrl(studioUrl) && onOpenUrl !== undefined
                    ? () => { onOpenUrl(studioUrl); }
                    : undefined;
            const shotCount = hole.rawShots?.length ?? 0;
            const candidateCount = hole.candidatesFound ?? 0;
            const localesLabel = hole.locales && hole.locales.length > 0 ? hole.locales.join(", ") : "default";
            return (
              <AlertRow
                theme={theme}
                testID="factory-panel-store-release-hole"
                colour={palette.wait}
                title={`Active Hole · ${hole.kind}`}
                wide={wide}
                actions={
                  isAssetStudioHole && !mobile ? (
                    <Btn
                      theme={theme}
                      small
                      variant="primary"
                      icon="Palette"
                      testID="factory-store-release-open-studio"
                      label="Open Asset Studio"
                      disabled={busy || handleOpenStudio === undefined}
                      onPress={() => {
                        handleOpenStudio?.();
                      }}
                    />
                  ) : undefined
                }
              >
                <Text style={text(theme, "meta")}>
                  {`Phase ${hole.phase} · Run ${hole.runId} · paused ${formatRelativeAgo(hole.pausedAt, now)}`}
                </Text>
                {isAssetStudioHole ? (
                  <>
                    <Text testID="factory-store-release-studio-summary" style={text(theme, "meta")}>
                      {`Assets: ${shotCount} raw shots · ${candidateCount} candidates · locales: ${localesLabel}`}
                    </Text>
                    {hole.note ? (
                      <Text testID="factory-store-release-studio-note" style={{ ...text(theme, "meta"), color: palette.wait }}>
                        {hole.note}
                      </Text>
                    ) : null}
                    {hole.rawShots && hole.rawShots.length > 0 ? (
                      <Text style={text(theme, "meta")}>{`Raw shots: ${hole.rawShots.join(", ")}`}</Text>
                    ) : null}
                    {effectiveExecutionTarget === "github-actions" ? (
                      <Text testID="factory-store-release-studio-gh-note" style={text(theme, "meta")}>
                        GitHub Actions: approving in Store Asset Studio auto-commits, pushes, and wakes Supervisor to resume.
                      </Text>
                    ) : null}
                    {mobile ? (
                      <Text testID="factory-store-release-open-studio-mobile-hint" style={text(theme, "meta")}>
                        Approve in Store Asset Studio on Paseo Desktop.
                      </Text>
                    ) : null}
                  </>
                ) : null}
                <Text style={text(theme, "meta")}>Resolve in Supervisor chat or Release Lab.</Text>
              </AlertRow>
            );
          })() : null}

          {!storeRelease.isMobile ? (
            <StoreReleaseRow theme={theme} wide={wide} label="Latest store run" testID="factory-panel-store-release-last">
              <LatestRunDetail
                theme={theme}
                palette={palette}
                lastRun={storeRelease.lastRun}
                activeHole={storeRelease.activeHole}
                now={now}
                mobile={mobile}
                {...(onOpenUrl === undefined ? {} : { onOpenUrl })}
              />
            </StoreReleaseRow>
          ) : null}

          {!storeRelease.isMobile && !mobile ? (
            <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: SPACING[1.5] }}>
              <Btn
                theme={theme}
                small
                variant="secondary"
                icon="Rocket"
                testID="factory-panel-store-release-open-lab"
                label="Open Release Lab"
                disabled={onOpenReleaseLab === undefined}
                onPress={() => onOpenReleaseLab?.()}
              />
            </View>
          ) : null}
        </View>
      ) : null}

      {mobile && (storeRelease.isMobile || expanded) ? (
        <Text testID="factory-panel-store-release-open-lab" style={text(theme, "meta")}>
          Open Release Lab on Paseo Desktop.
        </Text>
      ) : null}
    </Card>
  );
}
