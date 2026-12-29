/**
 * The Settings screen's render half (v0.6.0 W8, ADR 0056 §7): one scrolling
 * screen of collapsible machine-wide sections — Default models & Lane
 * profiles · Skills & Tools · Plugins · Vault · Diagnostics. A section whose
 * warning is non-null opens by default; the rest start collapsed. The
 * sections' bodies are slots the shell fills with the panes it owns the RPC
 * wiring for; on Paseo mobile the shell fills them with `SettingsReadOnly`
 * instead, so no settings write is ever mounted there. Pure render — no useRpc.
 */
import type { PluginTheme } from "@getpaseo/plugin";
import { Icon, TextInput } from "@getpaseo/plugin/client/ui";
import { useEffect, useState } from "react";
import type { ReactNode } from "react";
import { Pressable, Text, View } from "react-native";
import type { CompanionPluginView, FactoryView } from "../../shared/view.ts";
import { Btn, Card, Pill } from "../kit/pill.tsx";
import { CONTROL_SM, MONO_FONT, RADIUS, SPACING, text, tint } from "../kit/theme.ts";
import { SkillPackInventory } from "./skill-hub.tsx";
import { SETTINGS_SECTION_ORDER } from "./settings-state.ts";
import type { SettingsSectionId, SettingsWarnings } from "./settings-state.ts";

const TITLES: Record<SettingsSectionId, string> = {
  models: "Default models & Lane profiles",
  accounts: "Accounts",
  "skills-tools": "Skills & Tools",
  plugins: "Plugins",
  vault: "Vault",
  diagnostics: "Diagnostics",
};

/** One collapsible section — its warning (if any) or explicit focus request decides whether it starts open. */
function SettingsSection({
  theme,
  id,
  warning,
  forceOpen = false,
  requestSequence = 0,
  children,
}: {
  theme: PluginTheme;
  id: SettingsSectionId;
  warning: string | null;
  forceOpen?: boolean;
  requestSequence?: number;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(warning !== null || forceOpen);
  useEffect(() => {
    if (forceOpen) setOpen(true);
  }, [forceOpen, requestSequence]);
  return (
    <Card theme={theme} gap={SPACING[2.5]}>
      <View testID={`settings-section-${id}`} style={{ gap: SPACING[2.5] }}>
        <Pressable
          testID={`settings-section-${id}-toggle`}
          accessibilityRole="button"
          accessibilityState={{ expanded: open }}
          onPress={() => setOpen(!open)}
          style={{ flexDirection: "row", alignItems: "center", gap: SPACING[2], flexWrap: "wrap" }}
        >
          <Icon name={open ? "ChevronDown" : "ChevronRight"} size={14} color={theme.colors.foregroundMuted} />
          <Text style={text(theme, "section")}>{TITLES[id]}</Text>
          {warning !== null ? <Pill theme={theme} label={warning} tone="statusWarning" lit /> : null}
        </Pressable>
        {open ? <View testID={`settings-section-${id}-body`} style={{ gap: SPACING[2.5] }}>{children}</View> : null}
      </View>
    </Card>
  );
}

export function SettingsScreen({
  theme,
  warnings,
  slots,
  forceOpenSection = null,
  requestSequence = 0,
}: {
  theme: PluginTheme;
  warnings: SettingsWarnings;
  slots: Record<SettingsSectionId, ReactNode>;
  forceOpenSection?: SettingsSectionId | null;
  requestSequence?: number;
}) {
  return (
    <View style={{ gap: SPACING[3] }}>
      {SETTINGS_SECTION_ORDER.map((id) => (
        <SettingsSection
          key={id}
          theme={theme}
          id={id}
          warning={warnings[id]}
          forceOpen={forceOpenSection === id}
          requestSequence={requestSequence}
        >
          {slots[id]}
        </SettingsSection>
      ))}
    </View>
  );
}

function Row({ theme, label, value }: { theme: PluginTheme; label: string; value: string }) {
  return (
    <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: SPACING[2] }}>
      <Text style={text(theme, "label")}>{label}</Text>
      <Text style={{ ...text(theme, "code"), flexShrink: 1 }}>{value}</Text>
    </View>
  );
}

const pluginLine = (p: CompanionPluginView): string =>
  `${p.version === null ? "" : `v${p.version} · `}${p.status.replace("_", " ")}${p.updateAvailable === true ? " · update available" : ""}`;

/** The mobile body of every section: values only, no write control (settings are view-only on Paseo mobile). */
export function SettingsReadOnly({ theme, view, section }: { theme: PluginTheme; view: FactoryView; section: SettingsSectionId }) {
  let rows: ReactNode;
  switch (section) {
    case "models": {
      const dispLanes = view.machineDispositionLanes ?? view.dispositionLanes ?? {};
      const dispFallback = view.machineDispositionFallbackToWorker ?? view.dispositionFallbackToWorker;
      rows = [
        ...Object.entries(view.lanes).map(([lane, value]) => <Row key={lane} theme={theme} label={lane} value={value} />),
        ...Object.entries(dispLanes)
          .filter((entry): entry is [string, string] => typeof entry[1] === "string" && entry[1] !== "")
          .map(([disp, value]) => <Row key={`disp-${disp}`} theme={theme} label={`disposition.${disp}`} value={value} />),
        ...(dispFallback === false
          ? [<Row key="disp-fallback" theme={theme} label="disposition.fallbackToWorker" value="false" />]
          : []),
      ];
      break;
    }
    case "accounts": {
      const accounts = view.codexAccounts ?? [];
      rows =
        accounts.length === 0
          ? [<Text key="empty" style={text(theme, "meta")}>No Codex account slots configured.</Text>]
          : accounts.map((acc) => {
              const q = acc.quota;
              const summary =
                q?.status === "available"
                  ? `5h ${q.fiveHourRemainingPct == null ? "–" : `${Math.round(q.fiveHourRemainingPct)}%`} · wk ${q.weeklyRemainingPct == null ? "–" : `${Math.round(q.weeklyRemainingPct)}%`}`
                  : acc.hasAuth
                    ? "ready"
                    : "no auth";
              return <Row key={acc.id} theme={theme} label={acc.label} value={acc.email ? `${acc.email} · ${summary}` : summary} />;
            });
      break;
    }
    case "skills-tools":
      rows = [
        ...(view.companionTools ?? []).map((t) => <Row key={t.id} theme={theme} label={t.title} value={t.error ?? t.status.replace("_", " ")} />),
        ...(view.helperMcps ?? []).map((s) => <Row key={`mcp-${s.name}`} theme={theme} label={`${s.name} (Helper MCP)`} value={s.enabled ? s.status.replace("_", " ") : "local on host"} />),
        ...(view.skillHub === undefined ? [] : [<Row key="skills" theme={theme} label="Skills installed" value={String(view.skillHub.totalInstalled)} />, <SkillPackInventory key="packs" theme={theme} hub={view.skillHub} />]),
      ];
      break;
    case "plugins":
      rows = [view.corePlugin, ...view.companions].map((p) => <Row key={p.id} theme={theme} label={p.title} value={pluginLine(p)} />);
      break;
    case "vault":
      rows = [
        <Row key="repo" theme={theme} label="Repository" value={view.vault.configured ? (view.vault.repo ?? "configured") : "not configured"} />,
        ...(view.vault.lastPushedAt === null ? [] : [<Row key="pushed" theme={theme} label="Last synced" value={view.vault.lastPushedAt} />]),
      ];
      break;
    case "diagnostics":
      rows = [
        <Row key="daemon" theme={theme} label="Daemon" value={view.daemonError ?? "healthy"} />,
        <Row key="state" theme={theme} label="State directory" value={view.stateDir} />,
        <Row key="gate-queue-concurrency" theme={theme} label="Gate queue concurrency" value={String(view.gateQueueConcurrency ?? 1)} />,
      ];
      break;
  }
  return (
    <View style={{ gap: SPACING[1.5] }}>
      {rows}
      <Text style={text(theme, "meta")}>View-only on mobile — change settings from Paseo Desktop.</Text>
    </View>
  );
}

/** The Diagnostics body — machine state the Owner reads when something is off, plus rare GateQueue concurrency setting. */
export function DiagnosticsBody({
  theme,
  view,
  serverId,
  busy = false,
  onSetGateQueueConcurrency,
}: {
  theme: PluginTheme;
  view: FactoryView;
  serverId?: string;
  busy?: boolean;
  onSetGateQueueConcurrency?: (concurrency: number) => Promise<boolean> | boolean;
}) {
  const currentConcurrency = view.gateQueueConcurrency ?? 1;
  const [draft, setDraft] = useState(String(currentConcurrency));
  useEffect(() => {
    setDraft(String(currentConcurrency));
  }, [currentConcurrency]);
  const trimmed = draft.trim();
  const parsedConcurrency = /^[1-9]\d*$/.test(trimmed) ? Number(trimmed) : undefined;
  const validConcurrency = parsedConcurrency !== undefined && Number.isSafeInteger(parsedConcurrency) && parsedConcurrency >= 1;
  const dirty = validConcurrency && parsedConcurrency !== currentConcurrency;

  return (
    <View style={{ gap: SPACING[2] }}>
      <View style={{ gap: SPACING[1] }}>
        <Text style={text(theme, "code")}>stateDir: {view.stateDir}</Text>
        <Text style={text(theme, "code")}>serverId: {serverId ?? "local"}</Text>
        <Text style={text(theme, "code")}>daemon: {view.daemonError ?? "healthy"}</Text>
      </View>
      <View style={{ gap: SPACING[1] }}>
        <Text style={text(theme, "label")}>Gate queue max concurrency</Text>
        <Text style={text(theme, "meta")}>Gate requests admitted by this daemon. Only one heavy job can run on the host at a time.</Text>
        <View style={{ flexDirection: "row", alignItems: "center", gap: SPACING[1.5], flexWrap: "wrap" }}>
          <View
            style={{
              minHeight: CONTROL_SM,
              minWidth: 72,
              justifyContent: "center",
              borderWidth: 1,
              borderColor: validConcurrency ? theme.colors.border : theme.colors.statusDanger,
              borderRadius: RADIUS.md,
              backgroundColor: theme.colors.surface0,
            }}
          >
            <TextInput
              testID="gate-queue-concurrency-input"
              value={draft}
              onChangeText={setDraft}
              keyboardType="numeric"
              style={{ paddingHorizontal: SPACING[2], paddingVertical: 4, color: theme.colors.foreground, fontSize: 12, fontFamily: MONO_FONT }}
            />
          </View>
          <Btn
            testID="gate-queue-concurrency-save"
            theme={theme}
            small
            solid
            label="Save"
            disabled={busy || onSetGateQueueConcurrency === undefined || !dirty}
            onPress={() => {
              if (!validConcurrency || parsedConcurrency === undefined || onSetGateQueueConcurrency === undefined) return;
              void onSetGateQueueConcurrency(parsedConcurrency);
            }}
          />
        </View>
        {!validConcurrency ? <Text style={text(theme, "meta", "statusDanger")}>Enter a whole number ≥ 1.</Text> : null}
      </View>
    </View>
  );
}

/** The prerequisite setup card (ADR 0036): missing Factory skills & tools with one Install action — the Skills & Tools section's banner. */
export function PrerequisiteSetupCard({
  theme,
  tools,
  installing,
  elapsedSeconds,
  busy,
  onInstall,
}: {
  theme: PluginTheme;
  tools: CompanionPluginView[];
  installing: boolean;
  elapsedSeconds: number;
  busy: boolean;
  onInstall: () => void;
}) {
  if (tools.length === 0) return null;
  return (
    <Card theme={theme} gap={SPACING[2]} style={{ borderColor: tint(theme.colors.statusWarning, "88"), backgroundColor: tint(theme.colors.statusWarning, "10") }}>
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: SPACING[2] }}>
        <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: SPACING[1.5], flexShrink: 1 }}>
          <Pill theme={theme} label="PREREQUISITE SETUP GATE" tone="statusWarning" lit />
          <Text style={text(theme, "rowTitle")}>Required Factory Skills & Tools Setup</Text>
          <Pill theme={theme} label={`${tools.length} required component${tools.length === 1 ? "" : "s"} missing or incomplete`} tone="statusWarning" />
        </View>
        <Btn theme={theme} small solid label={installing ? `Installing Prerequisites… (${elapsedSeconds}s)` : "Install Required Skills & Tools"} disabled={busy} onPress={onInstall} />
      </View>
      <Text style={text(theme, "meta")}>
        Factory requires these open-source skills and verification tools on this host before running SLP workflows. Click &quot;Install Required Skills &amp; Tools&quot; to install them directly from GitHub and npm.
      </Text>
      <View style={{ gap: SPACING[1] }}>
        {tools.map((tool) => (
          <View
            key={tool.id}
            style={{
              flexDirection: "row",
              alignItems: "center",
              flexWrap: "wrap",
              gap: SPACING[1.5],
              borderWidth: 1,
              borderColor: theme.colors.border,
              borderRadius: RADIUS.md,
              backgroundColor: theme.colors.surface0,
              paddingHorizontal: SPACING[2.5],
              paddingVertical: SPACING[1.5],
            }}
          >
            <Text style={text(theme, "label")}>{tool.title}</Text>
            <Pill theme={theme} label={tool.canonicalSource} mono />
            {tool.error !== null ? <Text style={{ ...text(theme, "meta", "statusDanger"), flexShrink: 1 }}>{tool.error}</Text> : <Pill theme={theme} label="Not Installed" tone="statusWarning" />}
          </View>
        ))}
      </View>
    </Card>
  );
}
