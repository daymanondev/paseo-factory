/**
 * Per-Project Quota Fallback section inside Project Panel → Models tab.
 *
 * Lets the Owner define an ordered fallback chain per SLP role (Worker, Lead,
 * Supervisor) across Codex account slots and cross-provider lanes (e.g.
 * Codex 5h < 10% → Antigravity model bucket < 20% → back to Codex).
 * Strictly pure React Native primitives — zero Node/server imports.
 */
import type { PluginTheme } from "@getpaseo/plugin";
import { Modal, TextInput } from "@getpaseo/plugin/client/ui";
import { useEffect, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import type {
  CodexAccountView,
  ProjectQuotaFallbackConfigView,
  ProjectQuotaFallbackView,
  QuotaFallbackMode,
  QuotaFallbackRole,
  QuotaFallbackStepView,
  QuotaStepStatusView,
} from "../../shared/view.ts";
import { Btn, Chip, Pill, SegmentedControl } from "../kit/pill.tsx";
import { CONTROL_SM, MONO_FONT, RADIUS, SPACING, factoryPalette, text } from "../kit/theme.ts";
import { formatResetCountdown } from "./accounts-settings.tsx";
import { LANE_CARDS, LaneModalBody, splitLaneParts } from "./lane-editor.tsx";
import type { LanePickerView } from "./lane-editor.tsx";

const MODE_OPTIONS: readonly { value: QuotaFallbackMode; label: string }[] = [
  { value: "off", label: "Off" },
  { value: "sticky", label: "Sticky" },
  { value: "priority", label: "Priority" },
];

const ROLE_LABELS: Record<QuotaFallbackRole, string> = {
  worker: "Worker",
  lead: "Lead",
  supervisor: "Supervisor",
};

const ROLE_ORDER: readonly QuotaFallbackRole[] = ["worker", "lead", "supervisor"];

function isCodexProvider(provider: string): boolean {
  return provider.trim().toLowerCase() === "codex";
}

function isAgyProvider(provider: string): boolean {
  const lower = provider.trim().toLowerCase();
  return lower === "antigravity" || lower === "agy";
}

function isCopilotProvider(provider: string): boolean {
  return provider.trim().toLowerCase() === "copilot";
}

function stepGuardSummary(step: QuotaFallbackStepView): string {
  const { provider } = splitLaneParts(step.lane);
  if (isCodexProvider(provider)) {
    const five = step.guard?.fiveHourMinPct ?? 10;
    const wk = step.guard?.weeklyMinPct ?? 10;
    return `5h < ${five}% · wk < ${wk}%`;
  }
  if (isAgyProvider(provider)) {
    const bucket = step.guard?.bucketMinPct ?? 20;
    return `bucket < ${bucket}%`;
  }
  if (isCopilotProvider(provider)) {
    const bucket = step.guard?.bucketMinPct ?? 10;
    return `Premium < ${bucket}%`;
  }
  return "Always available";
}

function stepLiveSummary(step: QuotaFallbackStepView, status: QuotaStepStatusView | undefined): string {
  const { provider } = splitLaneParts(step.lane);
  if (!status) return "not checked";
  if (status.status === "cooldown") {
    const left = formatResetCountdown(status.cooldownUntil);
    return `Cooldown${left ? ` · ${left}` : ""}`;
  }
  if (isCodexProvider(provider)) {
    if (status.fiveHourRemainingPct == null && status.weeklyRemainingPct == null) {
      return status.reason || "quota not checked";
    }
    const fiveReset = formatResetCountdown(status.fiveHourResetsAt);
    const five = status.fiveHourRemainingPct == null ? "–" : `${Math.round(status.fiveHourRemainingPct)}%`;
    const wk = status.weeklyRemainingPct == null ? "–" : `${Math.round(status.weeklyRemainingPct)}%`;
    return `5h ${five}${fiveReset ? ` (${fiveReset})` : ""} · wk ${wk}`;
  }
  if (isAgyProvider(provider)) {
    if (status.bucketRemainingPct == null) return status.reason || "manual refresh";
    const reset = formatResetCountdown(status.bucketResetsAt);
    return `${status.bucketLabel ? `${status.bucketLabel} ` : ""}${Math.round(status.bucketRemainingPct)}%${reset ? ` (${reset})` : ""}`;
  }
  if (isCopilotProvider(provider)) {
    if (status.bucketRemainingPct == null) return status.reason || "quota not checked";
    const reset = formatResetCountdown(status.bucketResetsAt);
    return `${status.bucketLabel || "Premium"} ${Math.round(status.bucketRemainingPct)}%${reset ? ` (${reset})` : ""}`;
  }
  return "Always available";
}

function makeStepId(lane: string, account: string | undefined, existing: readonly QuotaFallbackStepView[]): string {
  const parts = splitLaneParts(lane);
  const base = [parts.provider || "step", account || undefined, parts.model || "model"]
    .filter((x): x is string => Boolean(x))
    .join("-")
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 56);
  const stem = base || "step";
  const taken = new Set(existing.map((s) => s.id));
  if (!taken.has(stem)) return stem;
  let n = 2;
  while (taken.has(`${stem}-${n}`)) n++;
  return `${stem}-${n}`;
}

function parsePctInput(raw: string, fallback: number, min = 0, max = 99): number {
  const num = Number(raw.trim());
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.min(max, Math.round(num)));
}

function defaultConfig(): ProjectQuotaFallbackConfigView {
  return {
    version: 1,
    mode: "off",
    returnMinPct: 25,
    policy: {
      applyOnSpawnAndHandoff: true,
      proactiveHandoff: true,
      reactiveFallbackOn429: true,
    },
    roles: {
      worker: { chain: [] },
      lead: { chain: [] },
      supervisor: { chain: [] },
    },
  };
}

function PolicyRow({
  theme,
  testID,
  label,
  checked,
  disabled,
  onToggle,
}: {
  theme: PluginTheme;
  testID: string;
  label: string;
  checked: boolean;
  disabled: boolean;
  onToggle: () => void;
}) {
  return (
    <Pressable
      testID={testID}
      accessibilityRole="checkbox"
      accessibilityState={{ checked, disabled }}
      disabled={disabled}
      onPress={onToggle}
      style={{ flexDirection: "row", alignItems: "center", gap: SPACING[2], paddingVertical: 2 }}
    >
      <View
        style={{
          width: 14,
          height: 14,
          borderRadius: 3,
          borderWidth: 1,
          borderColor: checked ? theme.colors.accent : theme.colors.border,
          backgroundColor: checked ? theme.colors.accent : "transparent",
          alignItems: "center",
          justifyContent: "center",
        }}
      >
        {checked ? <Text style={{ fontSize: 10, lineHeight: 11, color: theme.colors.accentForeground, fontWeight: "700" }}>✓</Text> : null}
      </View>
      <Text style={text(theme, "meta", checked ? undefined : "foregroundMuted")}>{label}</Text>
    </Pressable>
  );
}

export function QuotaFallbackSection({
  theme,
  projectSlug,
  quotaFallback,
  codexAccounts,
  modelView,
  mobile,
  busy,
  onSave,
  onRefresh,
}: {
  theme: PluginTheme;
  projectSlug?: string;
  quotaFallback?: ProjectQuotaFallbackView;
  codexAccounts: readonly CodexAccountView[];
  modelView?: LanePickerView;
  mobile: boolean;
  busy: boolean;
  onSave?: (config: ProjectQuotaFallbackConfigView) => Promise<boolean> | boolean | void;
  onRefresh?: (includeAntigravity: boolean) => Promise<boolean> | boolean | void;
}) {
  const palette = factoryPalette(theme);
  const savedConfig = quotaFallback?.config ?? defaultConfig();
  const savedSerialized = JSON.stringify(savedConfig);
  const [draft, setDraft] = useState<ProjectQuotaFallbackConfigView>(savedConfig);
  const [returnDraft, setReturnDraft] = useState(String(savedConfig.returnMinPct));
  const [saving, setSaving] = useState(false);
  const lastSavedRef = useRef(savedSerialized);
  const lastProjectRef = useRef(projectSlug);

  const [role, setRole] = useState<QuotaFallbackRole>("worker");
  const [editing, setEditing] = useState<null | { index: number | null; step: QuotaFallbackStepView }>(null);
  const [draftAccount, setDraftAccount] = useState<string>("");
  const [draft5h, setDraft5h] = useState("10");
  const [draftWeekly, setDraftWeekly] = useState("10");
  const [draftBucket, setDraftBucket] = useState("20");

  useEffect(() => {
    const projectChanged = lastProjectRef.current !== projectSlug;
    const savedChanged = lastSavedRef.current !== savedSerialized;
    if (projectChanged) {
      lastProjectRef.current = projectSlug;
      lastSavedRef.current = savedSerialized;
      setDraft(savedConfig);
      setReturnDraft(String(savedConfig.returnMinPct));
      setEditing(null);
      return;
    }
    if (savedChanged) {
      const hadUnsavedEdits = JSON.stringify(draft) !== lastSavedRef.current;
      lastSavedRef.current = savedSerialized;
      if (!hadUnsavedEdits) {
        setDraft(savedConfig);
        setReturnDraft(String(savedConfig.returnMinPct));
      }
    }
  }, [projectSlug, savedSerialized, savedConfig, draft]);

  const canWrite = !mobile && onSave !== undefined && modelView !== undefined;
  const config = canWrite ? draft : savedConfig;
  const parsedReturnPct = parsePctInput(returnDraft, config.returnMinPct, 1, 100);
  const effectiveDraft: ProjectQuotaFallbackConfigView =
    canWrite && parsedReturnPct !== config.returnMinPct ? { ...config, returnMinPct: parsedReturnPct } : config;
  const isDirty = canWrite && JSON.stringify(effectiveDraft) !== savedSerialized;

  const chain = config.roles[role].chain;
  const statuses = quotaFallback?.stepStatusByRole[role] ?? [];
  const activeId = quotaFallback?.activeStepByRole[role];
  const allExhausted = quotaFallback?.allExhaustedByRole[role] === true;
  const earliestReset = quotaFallback?.earliestResetAtByRole[role] ?? null;
  const hasAgyInAnyChain = ROLE_ORDER.some((r) =>
    config.roles[r].chain.some((s) => isAgyProvider(splitLaneParts(s.lane).provider)),
  );

  const commitConfig = (next: ProjectQuotaFallbackConfigView) => {
    if (!canWrite) return;
    setDraft(next);
  };

  const applyChanges = async () => {
    if (!canWrite || !isDirty || busy || saving) return;
    const finalConfig: ProjectQuotaFallbackConfigView = {
      ...draft,
      returnMinPct: parsePctInput(returnDraft, draft.returnMinPct, 1, 100),
    };
    setReturnDraft(String(finalConfig.returnMinPct));
    setSaving(true);
    try {
      const ok = await onSave(finalConfig);
      if (ok !== false) {
        const serialized = JSON.stringify(finalConfig);
        lastSavedRef.current = serialized;
        setDraft(finalConfig);
      }
    } finally {
      setSaving(false);
    }
  };

  const discardChanges = () => {
    setDraft(savedConfig);
    setReturnDraft(String(savedConfig.returnMinPct));
    setEditing(null);
  };

  const setRoleChain = (nextChain: QuotaFallbackStepView[]) => {
    commitConfig({
      ...config,
      roles: {
        ...config.roles,
        [role]: { chain: nextChain },
      },
    });
  };

  const openAdd = () => {
    setDraftAccount("");
    setDraft5h("10");
    setDraftWeekly("10");
    setDraftBucket("20");
    setEditing({
      index: null,
      step: { id: "", lane: modelView?.lanes[role] ?? "codex/gpt-5.3-codex" },
    });
  };

  const openEdit = (index: number, step: QuotaFallbackStepView) => {
    const { provider } = splitLaneParts(step.lane);
    setDraftAccount(step.account ?? "");
    setDraft5h(String(step.guard?.fiveHourMinPct ?? 10));
    setDraftWeekly(String(step.guard?.weeklyMinPct ?? 10));
    setDraftBucket(String(step.guard?.bucketMinPct ?? (isCopilotProvider(provider) ? 10 : 20)));
    setEditing({ index, step });
  };

  const saveModalStep = (laneValue: string) => {
    if (!editing) return;
    const { provider } = splitLaneParts(laneValue);
    const account = isCodexProvider(provider) && draftAccount.trim() !== "" ? draftAccount.trim() : undefined;
    const guard = isCodexProvider(provider)
      ? {
          fiveHourMinPct: parsePctInput(draft5h, 10, 0, 99),
          weeklyMinPct: parsePctInput(draftWeekly, 10, 0, 99),
        }
      : isAgyProvider(provider)
        ? { bucketMinPct: parsePctInput(draftBucket, 20, 0, 99) }
        : isCopilotProvider(provider)
          ? { bucketMinPct: parsePctInput(draftBucket, 10, 0, 99) }
          : undefined;
    const nextStep: QuotaFallbackStepView = {
      id: editing.index === null ? makeStepId(laneValue, account, chain) : editing.step.id,
      lane: laneValue,
      ...(account !== undefined ? { account } : {}),
      ...(guard !== undefined ? { guard } : {}),
    };
    const nextChain =
      editing.index === null
        ? [...chain, nextStep]
        : chain.map((item, idx) => (idx === editing.index ? nextStep : item));
    setRoleChain(nextChain);
    setEditing(null);
  };

  const moveStep = (index: number, delta: -1 | 1) => {
    const target = index + delta;
    if (target < 0 || target >= chain.length) return;
    const next = [...chain];
    const tmp = next[index]!;
    next[index] = next[target]!;
    next[target] = tmp;
    setRoleChain(next);
  };

  const modeHint =
    config.mode === "sticky"
      ? "Sticky: stays on the active step until its quota drops below threshold, then rotates to the next step (e.g. Codex → AGY, returns to Codex only when AGY drops low)."
      : config.mode === "priority"
        ? "Priority: always prefers #1 — borrows lower steps while #1 is low, then returns to #1 as soon as it recovers ≥ Return %."
        : "Off: seats use their configured model directly with no automatic quota rotation.";

  const laneCard = LANE_CARDS.find((c) => c.id === role) ?? LANE_CARDS[2]!;
  const roleOptions = ROLE_ORDER.map((r) => ({
    value: r,
    label: config.roles[r].chain.length > 0 ? `${ROLE_LABELS[r]} · ${config.roles[r].chain.length}` : ROLE_LABELS[r],
  }));

  const activeIdx = activeId ? chain.findIndex((s) => s.id === activeId) : -1;

  return (
    <View
      testID="factory-quota-fallback"
      style={{ paddingTop: SPACING[3], borderTopWidth: 1, borderTopColor: theme.colors.border, gap: SPACING[2.5] }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: SPACING[2] }}>
        <Text style={text(theme, "badge")}>QUOTA FALLBACK</Text>
        {canWrite ? (
          <SegmentedControl
            theme={theme}
            size="sm"
            accentColour={palette.lead}
            testID="factory-quota-fallback-mode"
            value={config.mode}
            onChange={(mode) => commitConfig({ ...config, mode })}
            options={MODE_OPTIONS}
          />
        ) : (
          <View testID="factory-quota-fallback-mode-readonly">
            <Pill
              theme={theme}
              label={config.mode === "off" ? "Off" : config.mode === "sticky" ? "Sticky" : "Priority"}
              tone={config.mode === "off" ? "foregroundMuted" : "statusSuccess"}
            />
          </View>
        )}
      </View>

      <Text style={text(theme, "meta")}>{modeHint}</Text>

      <SegmentedControl
        theme={theme}
        size="sm"
        accentColour={palette.peer}
        testID="factory-quota-fallback-role"
        value={role}
        onChange={setRole}
        options={roleOptions}
      />

      {allExhausted ? (
        <Text testID="factory-quota-fallback-exhausted" style={text(theme, "meta", "statusDanger")}>
          {`All ${ROLE_LABELS[role]} steps are low or on cooldown${earliestReset ? ` · earliest reset ${formatResetCountdown(earliestReset) ?? earliestReset}` : ""}.`}
        </Text>
      ) : null}

      {chain.length === 0 ? (
        <Text testID="factory-quota-fallback-empty" style={text(theme, "meta")}>
          {`No fallback steps for ${ROLE_LABELS[role]} yet.${canWrite ? " Add a step to enable automatic switching." : ""}`}
        </Text>
      ) : (
        <View style={{ gap: SPACING[2] }}>
          {chain.map((step, index) => {
            const st = statuses.find((s) => s.stepId === step.id);
            const parts = splitLaneParts(step.lane);
            const isActive = step.id === activeId;
            const isNext =
              !isActive &&
              activeIdx >= 0 &&
              index === (activeIdx + 1) % chain.length &&
              st?.status !== "low" &&
              st?.status !== "cooldown";
            const badgeLabel =
              st?.status === "cooldown"
                ? "COOLDOWN"
                : st?.status === "low"
                  ? "LOW"
                  : isActive
                    ? "ACTIVE"
                    : isNext
                      ? "NEXT"
                      : st?.status === "always"
                        ? "ALWAYS"
                        : null;
            const badgeTone =
              st?.status === "cooldown"
                ? "statusDanger"
                : st?.status === "low"
                  ? "statusWarning"
                  : isActive
                    ? "statusSuccess"
                    : "foregroundMuted";
            const muted = st?.status === "low" || st?.status === "cooldown";

            return (
              <View
                key={step.id}
                testID={`factory-quota-fallback-step-${step.id}`}
                style={{
                  borderWidth: 1,
                  borderColor: isActive ? theme.colors.statusSuccess : theme.colors.border,
                  borderRadius: RADIUS.md,
                  backgroundColor: theme.colors.surface0,
                  padding: SPACING[2.5],
                  gap: SPACING[1],
                  opacity: muted ? 0.72 : 1,
                }}
              >
                <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: SPACING[2] }}>
                  <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: SPACING[1.5], flexShrink: 1 }}>
                    <Text style={text(theme, "code")}>{`#${index + 1}`}</Text>
                    {badgeLabel ? <Pill theme={theme} label={badgeLabel} tone={badgeTone} lit={isActive || muted} /> : null}
                    <Text style={text(theme, "rowTitle")}>
                      {`${parts.provider} / ${parts.model}${parts.thinking ? ` · ${parts.thinking}` : ""}`}
                    </Text>
                    {step.account ? <Pill theme={theme} label={`acc: ${step.account}`} tone="foregroundMuted" /> : null}
                  </View>
                  {canWrite ? (
                    <View style={{ flexDirection: "row", alignItems: "center", gap: SPACING[1] }}>
                      <Btn testID={`factory-quota-step-up-${step.id}`} theme={theme} small variant="ghost" label="↑" disabled={busy || index === 0} onPress={() => moveStep(index, -1)} />
                      <Btn testID={`factory-quota-step-down-${step.id}`} theme={theme} small variant="ghost" label="↓" disabled={busy || index === chain.length - 1} onPress={() => moveStep(index, 1)} />
                      <Btn testID={`factory-quota-step-edit-${step.id}`} theme={theme} small variant="ghost" label="Edit" disabled={busy} onPress={() => openEdit(index, step)} />
                      <Btn testID={`factory-quota-step-delete-${step.id}`} theme={theme} small variant="ghost" label="×" disabled={busy} onPress={() => setRoleChain(chain.filter((_, i) => i !== index))} />
                    </View>
                  ) : null}
                </View>
                <Text style={text(theme, "meta")}>
                  {`Switch below: ${stepGuardSummary(step)}  ·  Live: ${stepLiveSummary(step, st)}`}
                </Text>
              </View>
            );
          })}
        </View>
      )}

      {canWrite ? (
        <View style={{ gap: SPACING[2] }}>
          <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: SPACING[2] }}>
            <Btn testID="factory-quota-step-add" theme={theme} small label="+ Add step" disabled={busy} onPress={openAdd} />
            <View style={{ flexDirection: "row", alignItems: "center", gap: SPACING[1.5] }}>
              <Text style={text(theme, "meta")}>Return ≥</Text>
              <View
                style={{
                  minHeight: CONTROL_SM,
                  width: 52,
                  justifyContent: "center",
                  borderWidth: 1,
                  borderColor: theme.colors.border,
                  borderRadius: RADIUS.md,
                  backgroundColor: theme.colors.surface0,
                }}
              >
                <TextInput
                  testID="factory-quota-return-pct"
                  value={returnDraft}
                  onChangeText={setReturnDraft}
                  onBlur={() => {
                    const next = parsePctInput(returnDraft, config.returnMinPct, 1, 100);
                    setReturnDraft(String(next));
                    if (next !== config.returnMinPct) commitConfig({ ...config, returnMinPct: next });
                  }}
                  keyboardType="numeric"
                  style={{ paddingHorizontal: SPACING[1.5], paddingVertical: 2, color: theme.colors.foreground, fontSize: 12, fontFamily: MONO_FONT, textAlign: "center" }}
                />
              </View>
              <Text style={text(theme, "meta")}>%</Text>
            </View>
            {onRefresh ? (
              <Btn
                testID="factory-quota-refresh"
                theme={theme}
                small
                variant="secondary"
                label="Refresh quota"
                disabled={busy}
                onPress={() => { void onRefresh(hasAgyInAnyChain); }}
              />
            ) : null}
          </View>

          <View style={{ gap: 2 }}>
            <Text style={text(theme, "badge")}>HANDOFF POLICY</Text>
            <PolicyRow
              theme={theme}
              testID="factory-quota-policy-spawn"
              label="Apply on new Peer spawn & handoff"
              checked={config.policy.applyOnSpawnAndHandoff}
              disabled={busy}
              onToggle={() =>
                commitConfig({
                  ...config,
                  policy: { ...config.policy, applyOnSpawnAndHandoff: !config.policy.applyOnSpawnAndHandoff },
                })
              }
            />
            <PolicyRow
              theme={theme}
              testID="factory-quota-policy-proactive"
              label="Proactively hand off running seat when quota drops below threshold"
              checked={config.policy.proactiveHandoff}
              disabled={busy}
              onToggle={() =>
                commitConfig({
                  ...config,
                  policy: { ...config.policy, proactiveHandoff: !config.policy.proactiveHandoff },
                })
              }
            />
            <PolicyRow
              theme={theme}
              testID="factory-quota-policy-reactive"
              label="Auto-fallback on 429 / quota exhausted (substitute handover)"
              checked={config.policy.reactiveFallbackOn429}
              disabled={busy || saving}
              onToggle={() =>
                commitConfig({
                  ...config,
                  policy: { ...config.policy, reactiveFallbackOn429: !config.policy.reactiveFallbackOn429 },
                })
              }
            />
          </View>

          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "space-between",
              flexWrap: "wrap",
              gap: SPACING[2],
              paddingTop: SPACING[2],
              borderTopWidth: 1,
              borderTopColor: theme.colors.border,
            }}
          >
            <View style={{ minWidth: 0, flexShrink: 1 }}>
              {isDirty ? (
                <Text testID="factory-quota-dirty" style={text(theme, "meta", "statusWarning")}>
                  Unsaved changes
                </Text>
              ) : (
                <Text style={text(theme, "meta")}>All changes applied</Text>
              )}
            </View>
            <View style={{ flexDirection: "row", alignItems: "center", gap: SPACING[1.5] }}>
              <Btn
                testID="factory-quota-discard"
                theme={theme}
                small
                variant="ghost"
                label="Discard"
                disabled={!isDirty || busy || saving}
                onPress={discardChanges}
              />
              <Btn
                testID="factory-quota-apply"
                theme={theme}
                small
                solid
                label={saving ? "Applying…" : "Apply"}
                disabled={!isDirty || busy || saving}
                onPress={() => { void applyChanges(); }}
              />
            </View>
          </View>
        </View>
      ) : (
        <Text style={text(theme, "meta")}>{`Return ≥ ${config.returnMinPct}% · Edit fallback chains from Paseo Desktop.`}</Text>
      )}

      {canWrite && editing !== null ? (
        <Modal open title={editing.index === null ? `Add ${ROLE_LABELS[role]} fallback step` : `Edit ${ROLE_LABELS[role]} fallback step`} onOpenChange={(open) => { if (!open) setEditing(null); }}>
          <Modal.Content>
            <LaneModalBody
              theme={theme}
              view={modelView!}
              card={laneCard}
              currentValue={editing.step.lane}
              busy={busy}
              primaryLabel={() => (editing.index === null ? "Add step" : "Save step")}
              primaryTestID="factory-quota-modal-save"
              onClose={() => setEditing(null)}
              onSave={saveModalStep}
              extraContent={(value) => {
                const { provider } = splitLaneParts(value);
                if (isCodexProvider(provider)) {
                  return (
                    <View testID="factory-quota-modal-codex-options" style={{ gap: SPACING[2], paddingTop: SPACING[1] }}>
                      <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: SPACING[1.5] }}>
                        <Text style={text(theme, "badge")}>ACCOUNT</Text>
                        <Chip
                          theme={theme}
                          label={quotaFallback?.agentSwitchLinked ? "Default (Agent Switch)" : "Default (~/.codex)"}
                          active={draftAccount === ""}
                          count={0}
                          onPress={() => setDraftAccount("")}
                        />
                        {codexAccounts.map((acc) => (
                          <Chip
                            key={acc.id}
                            theme={theme}
                            label={acc.label}
                            active={draftAccount === acc.id}
                            count={0}
                            onPress={() => setDraftAccount(acc.id)}
                          />
                        ))}
                      </View>
                      <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: SPACING[3] }}>
                        <View style={{ flexDirection: "row", alignItems: "center", gap: SPACING[1.5] }}>
                          <Text style={text(theme, "meta")}>5h &lt;</Text>
                          <View style={{ minHeight: CONTROL_SM, width: 52, justifyContent: "center", borderWidth: 1, borderColor: theme.colors.border, borderRadius: RADIUS.md, backgroundColor: theme.colors.surface1 }}>
                            <TextInput testID="factory-quota-modal-5h" value={draft5h} onChangeText={setDraft5h} keyboardType="numeric" style={{ paddingHorizontal: SPACING[1.5], paddingVertical: 2, color: theme.colors.foreground, fontSize: 12, fontFamily: MONO_FONT, textAlign: "center" }} />
                          </View>
                          <Text style={text(theme, "meta")}>%</Text>
                        </View>
                        <View style={{ flexDirection: "row", alignItems: "center", gap: SPACING[1.5] }}>
                          <Text style={text(theme, "meta")}>Weekly &lt;</Text>
                          <View style={{ minHeight: CONTROL_SM, width: 52, justifyContent: "center", borderWidth: 1, borderColor: theme.colors.border, borderRadius: RADIUS.md, backgroundColor: theme.colors.surface1 }}>
                            <TextInput testID="factory-quota-modal-weekly" value={draftWeekly} onChangeText={setDraftWeekly} keyboardType="numeric" style={{ paddingHorizontal: SPACING[1.5], paddingVertical: 2, color: theme.colors.foreground, fontSize: 12, fontFamily: MONO_FONT, textAlign: "center" }} />
                          </View>
                          <Text style={text(theme, "meta")}>%</Text>
                        </View>
                      </View>
                    </View>
                  );
                }
                if (isAgyProvider(provider)) {
                  return (
                    <View testID="factory-quota-modal-agy-options" style={{ flexDirection: "row", alignItems: "center", gap: SPACING[1.5], paddingTop: SPACING[1] }}>
                      <Text style={text(theme, "meta")}>Model bucket &lt;</Text>
                      <View style={{ minHeight: CONTROL_SM, width: 52, justifyContent: "center", borderWidth: 1, borderColor: theme.colors.border, borderRadius: RADIUS.md, backgroundColor: theme.colors.surface1 }}>
                        <TextInput testID="factory-quota-modal-bucket" value={draftBucket} onChangeText={setDraftBucket} keyboardType="numeric" style={{ paddingHorizontal: SPACING[1.5], paddingVertical: 2, color: theme.colors.foreground, fontSize: 12, fontFamily: MONO_FONT, textAlign: "center" }} />
                      </View>
                      <Text style={text(theme, "meta")}>%</Text>
                    </View>
                  );
                }
                if (isCopilotProvider(provider)) {
                  return (
                    <View testID="factory-quota-modal-copilot-options" style={{ flexDirection: "row", alignItems: "center", gap: SPACING[1.5], paddingTop: SPACING[1] }}>
                      <Text style={text(theme, "meta")}>Premium &lt;</Text>
                      <View style={{ minHeight: CONTROL_SM, width: 52, justifyContent: "center", borderWidth: 1, borderColor: theme.colors.border, borderRadius: RADIUS.md, backgroundColor: theme.colors.surface1 }}>
                        <TextInput testID="factory-quota-modal-bucket" value={draftBucket} onChangeText={setDraftBucket} keyboardType="numeric" style={{ paddingHorizontal: SPACING[1.5], paddingVertical: 2, color: theme.colors.foreground, fontSize: 12, fontFamily: MONO_FONT, textAlign: "center" }} />
                      </View>
                      <Text style={text(theme, "meta")}>%</Text>
                    </View>
                  );
                }
                return (
                  <Text style={text(theme, "meta")}>Always available (no quota guard for this provider).</Text>
                );
              }}
            />
          </Modal.Content>
        </Modal>
      ) : null}
    </View>
  );
}
