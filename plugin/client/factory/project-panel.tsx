/**
 * The native Factory tab (v0.7.0 W10–11, ADR 0057 §8–9).
 * The server owns seat, lane, profile and progress data; the Shell owns RPCs.
 * Measured width selects the wide columns or the narrow reading order.
 * Inline model/profile/pack controls dispatch through the Shell. Onboarding,
 * adoption and existing handoff/Open Design actions retain their host gates.
 */
import type { PluginTheme } from "@getpaseo/plugin";
import { Icon, Modal, TextInput } from "@getpaseo/plugin/client/ui";
import { createContext, useContext, useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { Platform, Pressable, Text, View } from "react-native";
import type { TextStyle } from "react-native";
import type { CodexAccountView, DocsAlignmentStatusView, DocsAlignmentView, GitHubPublishPreflightView, OsSandboxStatus, PanelGateQueueEntry, PanelNeedsYouItem, PanelOpenDesign, PanelPeerRow, PanelSeatRow, PanelSupervisorCandidateRow, PanelTone, PanelView, PeerDispositionView, ProductPanelContext, ProductSummaryView, ProjectActivityView, ProjectHelperMcpView, ProjectQuotaFallbackConfigView, Lanes, ReleaseSettingsView, StoreReleaseView } from "../../shared/view.ts";
import { GitHubReleaseCard } from "./github-release-card.tsx";
import type { GitHubReleaseActions, ReleaseCardFeedback } from "./github-release-card.tsx";
import { StoreReleaseCard } from "./store-release-card.tsx";
import type { StoreReleaseActions, StoreReleaseCardFeedback } from "./store-release-card.tsx";
import { StoreReleaseStepper, formatElapsedDuration, storeReleaseRunStatusColour } from "./store-release-progress.tsx";
import { AlertRow, Btn, Card, Pill, RoleName, SegmentedControl, ToneBadge } from "../kit/pill.tsx";
import { Tabs } from "../kit/tabs.tsx";
import { CONTROL_H, DOT, MONO_FONT, RADIUS, SPACING, dispositionColour, factoryPalette, hoveredOf, statusBadgeColour, text, thinkingColour, tint } from "../kit/theme.ts";
import type { Colour } from "../kit/theme.ts";
import type { SeatEditorRequest } from "./editor-request.ts";
import type { SettingsOpenInput } from "./settings-request.ts";
import { SelfUpdateControls, SelfUpdateNote } from "./self-update.tsx";
import type { SelfUpdateView } from "./self-update.tsx";
import { FactoryTabErrorBoundary } from "./tab-error-boundary.tsx";
import type { MenuSkillPack } from "./project-menu.tsx";
import { LANE_CARDS, LaneModalBody, splitLaneParts } from "./lane-editor.tsx";
import type { LaneMoreAction, LanePickerView } from "./lane-editor.tsx";
import { DispositionLanesSection } from "./disposition-lanes.tsx";
import { QuotaFallbackSection } from "./quota-fallback.tsx";
import type { ScopedLaneRef } from "../../shared/view.ts";

export interface ProductContractUpdateInput {
  product: string;
  project: string;
  role?: string;
  dependsOn?: string[];
  contractPaths?: string[];
  contractPolicy?: "read-only";
}

export interface ProductPrimaryUpdateInput {
  product: string;
  project: string;
}

export interface DocsAlignmentActions {
  run: () => Promise<void> | void;
  busy?: boolean;
}

export type ProductPanelMutationReply =
  | {
      ok: true;
      product: ProductSummaryView;
      summary: string;
      supervisorNeedsHandoff?: boolean;
    }
  | { ok: false; code: string; error: string };

/** The panel's action surface — the Shell owns the RPC and navigation calls. */
export interface ProjectPanelActions {
  /** Jump to an agent's conversation — a Needs-you item's primary action. */
  openAgent(agentId: string): void;
  /** Install the missing required skills & tools (desktop only — a settings write). */
  installPrerequisites(): void;
  /** Rotate a seat to a fresh session. A host may return the outcome so the modal can stay open on a refusal. */
  handoffStart(seat: string): Promise<boolean> | void;
  handoffReplaceNow(seat: string): void;
  handoffCancel(seat: string): void;
  /** Failed handoff retry is Desktop-only. */
  handoffRetry(seat: string): void;
  viewHandover(seat: string): void;
  /** Start the Supervisor on a vacant seat and open its conversation directly (desktop only). */
  startSupervisor(): void;
  /** Reopen a Closed · Revivable Supervisor or Lead seat and open its conversation (desktop & mobile). */
  reopenSeat?(seat: "supervisor" | "lead"): Promise<void> | void;
  /** Sync the linked Open Design project again from the host — a broken link's primary action (desktop only). */
  syncOpenDesign(): void;
  openDesignStudio?(): void;
  /** "Use this chat as Supervisor" (v0.6.1, ADR 0057 §5) — adopt a candidate chat; available on mobile (ADR 0057 §10). */
  adoptSupervisor(agentId: string): void;
  /** Every Peer choice requests a handoff; worker choices configure future Peers. */
  saveSeatModel?(seat: string, value: string): Promise<boolean> | void;
  /** Explicit secondary action: writes the machine lane only. */
  setMachineDefault?(seat: string, value: string): Promise<boolean> | void;
  applyProfile?(profileId: string): void;
  toggleSkillPack?(pack: string, enabled: boolean): void;
  saveProfile?(input: { id?: string; name: string; description?: string }): Promise<boolean> | void;
  setQuotaFallback?(config: ProjectQuotaFallbackConfigView): Promise<boolean> | boolean | void;
  refreshQuotaFallback?(includeAntigravity: boolean): Promise<boolean> | boolean | void;
  setDispositionLane?(disposition: PeerDispositionView, value: string | null): Promise<boolean> | boolean | void;
  setDispositionFallback?(fallbackToWorker: boolean): Promise<boolean> | boolean | void;
  resetProjectLanes?(): void;
  resetSkillPacks?(): void;
  manageSkillPacks?(): void;
  setProjectHelperMcp?(name: string, enabled: boolean): void;
  resetProjectHelperMcps?(): void;
  approveRepoHelperMcp?(name: string, sha256: string): void;
  retryIntegration?(): void;
  cancelGateQueueItem?(id: string): void;
  resumePeer?(task: string): Promise<boolean | { ok: boolean; error?: string }> | void;
  handBackPeerToLead?(task: string): Promise<boolean | { ok: boolean; error?: string }> | void;
  approveSetupProposal?: (proposalId: string, actionsHash: string) => void;
  declineSetupProposal?: (proposalId: string) => void;
  dismissSetupProposal?: (proposalId: string) => void;
  onSetProductMemberContract?(input: ProductContractUpdateInput): Promise<ProductPanelMutationReply>;
  onSetProductPrimary?(input: ProductPrimaryUpdateInput): Promise<ProductPanelMutationReply>;
  busy: boolean;
}

export type GateQueueCancelError = string | { queueId?: string; message: string };

/**
 * UI-only state a host may seed — what is open and which tab or seat editor is
 * active. Never data. Kept deliberately (review S7): the panel's tests render
 * to static markup, which cannot click a `⋯`, so seeding the initial UI state
 * is the only door to the open-menu render. The live state stays local to the
 * component either way.
 */
export interface ProjectPanelInitialUi {
  menuOpen?: boolean;
  /** Stable targets: supervisor, lead, peer:<task>, worker. */
  editingSeat?: string;
  /** Which tab opens first (default `team`) — static markup cannot click a tab. */
  tab?: ProjectPanelTab;
  /** Pack membership drawers opened initially — useful for static rendering. */
  expandedSkillPacks?: readonly string[];
}

export type ProjectPanelTab = "team" | "models" | "project";
const PANEL_TABS: readonly { id: ProjectPanelTab; label: string }[] = [
  { id: "team", label: "Team" },
  { id: "models", label: "Models" },
  { id: "project", label: "Project" },
];

/** Measured width (px) from which a seat is one grid line and an alert puts its actions beside its title. */
const WIDE = 720;
/** The seat grid's fixed columns; the model chip takes the rest. The status column fits a status pill and Peer disposition badge side by side. */
const COL = { name: 150, status: 164, context: 170 } as const;

/** Items the Owner must resolve themselves are red; items that wait on the Owner's attention are amber. */
const NEEDS_YOU_TONE: Record<PanelNeedsYouItem["kind"], "wait" | "bad"> = {
  "setup-proposal": "wait",
  "needs-human": "wait",
  "store-release-hole": "wait",
  "attempt-ceiling": "bad",
  "merge-blocked": "bad",
  "seat-stuck": "bad",
  "no-supervisor": "bad",
  "supervisor-near-mark": "wait",
  "handoff-failed": "bad",
  "handoff-stuck": "bad",
  prerequisites: "wait",
  "open-design-broken": "bad",
  "design-draft-review": "wait",
};

function needsYouTone(item: PanelNeedsYouItem): "wait" | "bad" {
  if (item.kind === "setup-proposal") {
    return item.setupProposal?.status === "failed" ? "bad" : "wait";
  }
  return NEEDS_YOU_TONE[item.kind];
}

/** What mobile says in place of a desktop-only act — a settings write, a seat start, a design sync or a setup approval cannot finish on a phone. */
const DESKTOP_ONLY_HINT: Record<"install-prerequisites" | "start-supervisor" | "sync-open-design" | "open-design-studio" | "setup-proposal" | "open-release-lab" | "open-asset-studio", string> = {
  "install-prerequisites": "Install them on Paseo Desktop.",
  "start-supervisor": "Start the Supervisor on Paseo Desktop.",
  "sync-open-design": "Sync the design again on Paseo Desktop.",
  "open-design-studio": "Preview and approve in Design Studio on Paseo Desktop.",
  "setup-proposal": "Approve on Paseo Desktop.",
  "open-release-lab": "Open Release Lab on Paseo Desktop.",
  "open-asset-studio": "Approve in Store Asset Studio on Paseo Desktop.",
};

function toneColour(tone: PanelTone): Colour | undefined {
  return tone === "error" ? "statusDanger" : tone === "waiting" ? "statusWarning" : undefined;
}

/** How long ago an ISO timestamp was, in the panel's own plain words. */
function agoOf(iso: string | null, now: number): string {
  if (iso === null) return "never";
  const at = Date.parse(iso);
  if (!Number.isFinite(at)) return "unknown";
  const seconds = Math.max(0, Math.round((now - at) / 1000));
  if (seconds < 60) return "just now";
  if (seconds < 3600) return `${Math.round(seconds / 60)}m ago`;
  if (seconds < 86_400) return `${Math.round(seconds / 3600)}h ago`;
  return `${Math.round(seconds / 86_400)}d ago`;
}

/** A Models / Project section's heading: the quiet `badge` caps. */
function SectionTitle({ theme, label }: { theme: PluginTheme; label: string }) {
  return <Text style={{ ...text(theme, "badge"), textTransform: "uppercase" }}>{label}</Text>;
}

/** The one bordered box left: onboarding and the header menu. The tabs use `Section` instead. */
function Block({ theme, testID, children }: { theme: PluginTheme; testID?: string; children: ReactNode }) {
  return (
    <View testID={testID} style={{ gap: SPACING[2], padding: SPACING[3], borderRadius: RADIUS.lg, borderWidth: 1, borderColor: theme.colors.border, backgroundColor: "transparent" }}>
      {children}
    </View>
  );
}

/** A tab section: no card — spacing, and a hairline above every section but the first. */
function Section({ theme, testID, divider = true, children }: { theme: PluginTheme; testID?: string; divider?: boolean; children: ReactNode }) {
  return (
    <View testID={testID} style={{ gap: SPACING[2], ...(divider ? { marginTop: SPACING[4], paddingTop: SPACING[4], borderTopWidth: 1, borderTopColor: theme.colors.border } : {}) }}>
      {children}
    </View>
  );
}

const alertActions = (children: ReactNode) => <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: SPACING[1.5] }}>{children}</View>;

function setupStepStatusColour(palette: ReturnType<typeof factoryPalette>, status: "pending" | "done" | "failed" | "skipped"): string {
  if (status === "done") return palette.ok;
  if (status === "failed") return palette.bad;
  return palette.idle;
}

function SetupProposalCard({ theme, item, mobile, wide, actions }: { theme: PluginTheme; item: PanelNeedsYouItem; mobile: boolean; wide: boolean; actions: ProjectPanelActions }) {
  const palette = factoryPalette(theme);
  const sp = item.setupProposal;
  const colour = palette[needsYouTone(item)];
  const reasonText = sp?.reason ?? item.detail;
  const controls = mobile ? (
    <Text testID={`factory-panel-needs-you-hint-${item.key}`} style={text(theme, "meta")}>{DESKTOP_ONLY_HINT["setup-proposal"]}</Text>
  ) : sp === undefined ? null : sp.status === "applying" ? (
    <Btn theme={theme} small variant="primary" accentColour={colour} testID="factory-setup-proposal-approve" label="Applying…" disabled onPress={() => {}} />
  ) : sp.status === "failed" ? (
    <>
      <Btn theme={theme} small variant="primary" accentColour={colour} testID="factory-setup-proposal-retry" label={actions.busy ? "Applying…" : "Retry"} disabled={actions.busy} onPress={() => actions.approveSetupProposal?.(sp.id, sp.actionsHash)} />
      <Btn theme={theme} small variant="secondary" testID="factory-setup-proposal-dismiss" label="Dismiss" disabled={actions.busy} onPress={() => actions.dismissSetupProposal?.(sp.id)} />
    </>
  ) : (
    <>
      <Btn theme={theme} small variant="primary" accentColour={colour} testID="factory-setup-proposal-approve" label={actions.busy ? "Applying…" : "Approve & Apply"} disabled={actions.busy} onPress={() => actions.approveSetupProposal?.(sp.id, sp.actionsHash)} />
      <Btn theme={theme} small variant="secondary" testID="factory-setup-proposal-decline" label="Decline" disabled={actions.busy} onPress={() => actions.declineSetupProposal?.(sp.id)} />
    </>
  );

  return (
    <AlertRow theme={theme} testID="factory-setup-proposal" colour={colour} title={item.title} wide={wide} actions={controls !== null ? alertActions(controls) : undefined}>
      {reasonText !== null && reasonText !== "" ? <Text style={text(theme, "meta")}>{reasonText}</Text> : null}
      {sp !== undefined && sp.actions.length > 0 ? (
        <View style={{ gap: SPACING[1] }}>
          {sp.actions.map((step, index) => {
            const isMachineWide = step.machineWide === true || step.scope === "machine-wide";
            const isProductScoped = !isMachineWide && step.scope === "product-scoped";
            const isProjectScoped = !isMachineWide && !isProductScoped && (step.scope === "project-scoped" || step.machineWide === false);
            return (
              <View key={`${index}-${step.label}`} testID={`factory-setup-proposal-action-${index}`} style={{ gap: SPACING[0.5] }}>
                <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: SPACING[1.5] }}>
                  <Text style={{ ...text(theme, "label"), color: theme.colors.foreground, flexShrink: 1 }}>{`• ${step.label}`}</Text>
                  {isMachineWide ? <ToneBadge theme={theme} label="machine-wide" colour={palette.wait} dot={false} pill={false} /> : null}
                  {isProductScoped ? <ToneBadge theme={theme} label="Product-scoped" colour={palette.supervisor} dot={false} pill={false} /> : null}
                  {isProjectScoped ? <ToneBadge theme={theme} label="project-scoped" colour={palette.idle} dot={false} pill={false} /> : null}
                  {step.visibility === "PRIVATE" ? (
                    <ToneBadge
                      theme={theme}
                      testID={`factory-setup-proposal-action-${index}-visibility`}
                      label={step.visibilityVerified ? "Verified PRIVATE" : "PRIVATE"}
                      colour={palette.ok}
                      dot={false}
                      pill={false}
                    />
                  ) : null}
                  <ToneBadge theme={theme} label={step.status} colour={setupStepStatusColour(palette, step.status)} dot={step.status === "done" || step.status === "failed"} pill={false} />
                </View>
                {step.summary !== undefined && step.summary !== "" ? <Text style={text(theme, "meta")}>{step.summary}</Text> : null}
                {step.error !== undefined && step.error !== "" ? <Text style={{ ...text(theme, "meta"), color: palette.bad }}>{step.error}</Text> : null}
              </View>
            );
          })}
        </View>
      ) : null}
      {sp !== undefined && sp.warnings.length > 0 ? (
        <View style={{ gap: SPACING[1] }}>
          {sp.warnings.map((warning, index) => (
            <View
              key={`${index}-${warning}`}
              testID="factory-setup-proposal-warning"
              style={{ paddingHorizontal: SPACING[2], paddingVertical: SPACING[1], borderRadius: RADIUS.sm, borderWidth: 1, borderColor: tint(palette.wait, "55"), backgroundColor: tint(palette.wait, "14") }}
            >
              <Text style={{ ...text(theme, "meta"), color: palette.wait }}>{warning}</Text>
            </View>
          ))}
        </View>
      ) : null}
    </AlertRow>
  );
}

function NeedsYouRow({ theme, item, mobile, wide, actions, onOpenAssetStudio, onOpenReleaseLab }: { theme: PluginTheme; item: PanelNeedsYouItem; mobile: boolean; wide: boolean; actions: ProjectPanelActions; onOpenAssetStudio?: ((runId?: string, tab?: "brand" | "screenshots") => void | Promise<void>) | undefined; onOpenReleaseLab?: (() => void) | undefined }) {
  if (item.kind === "setup-proposal") {
    return <SetupProposalCard theme={theme} item={item} mobile={mobile} wide={wide} actions={actions} />;
  }
  const colour = factoryPalette(theme)[needsYouTone(item)];
  const action = item.action;
  const buttonId = `factory-panel-needs-you-action-${item.key}`;
  // The item's one action is its primary; mobile swaps a desktop-only act for a hint.
  const primary = (onPress: () => void, gateOnBusy = true) => <Btn theme={theme} small variant="primary" testID={buttonId} label={action.label} disabled={gateOnBusy && actions.busy} onPress={onPress} />;
  const secondaryStudio =
    item.kind === "store-release-hole" &&
    !mobile &&
    action.kind === "open-agent" &&
    item.secondaryAction?.kind === "open-asset-studio"
      ? item.secondaryAction
      : null;
  const openStudioSecondary =
    secondaryStudio !== null && onOpenAssetStudio !== undefined
      ? <Btn theme={theme} small variant="secondary" icon="Palette" testID={`factory-panel-needs-you-studio-${item.key}`} label={secondaryStudio.label} disabled={actions.busy} onPress={() => { void onOpenAssetStudio(secondaryStudio.runId, secondaryStudio.tab); }} />
      : null;
  const openLabSecondary =
    item.kind === "store-release-hole" && !mobile && onOpenReleaseLab !== undefined && action.kind === "open-agent"
      ? <Btn theme={theme} small variant="secondary" icon="Rocket" testID={`factory-panel-needs-you-lab-${item.key}`} label="Release Lab" onPress={onOpenReleaseLab} />
      : null;
  const control =
    action.kind === "open-agent" ? (
      openStudioSecondary !== null || openLabSecondary !== null
        ? <>{primary(() => actions.openAgent(action.agentId), false)}{openStudioSecondary}{openLabSecondary}</>
        : primary(() => actions.openAgent(action.agentId), false)
    )
    : action.kind === "handoff-supervisor" ? primary(() => actions.handoffStart("supervisor"))
    : action.kind === "reopen-seat" ? primary(() => { void actions.reopenSeat?.(action.seat); })
    : action.kind === "retry-handoff" ? (mobile ? <Text style={text(theme, "meta")}>Try again on Paseo Desktop, or use Replace now below.</Text> : primary(() => actions.handoffRetry(action.seat)))
    : action.kind === "retry-integration" ? (mobile ? <Text style={text(theme,"meta")}>Retry on Paseo Desktop.</Text> : primary(() => actions.retryIntegration?.()))
    : action.kind === "setup-proposal" ? null
    : mobile ? <Text testID={`factory-panel-needs-you-hint-${item.key}`} style={text(theme, "meta")}>{DESKTOP_ONLY_HINT[action.kind]}</Text>
    : action.kind === "open-asset-studio" ? (onOpenAssetStudio === undefined ? null : primary(() => { void onOpenAssetStudio(action.runId, action.tab); }, false))
    : action.kind === "open-release-lab" ? (onOpenReleaseLab === undefined ? null : primary(onOpenReleaseLab, false))
    : action.kind === "install-prerequisites" ? primary(actions.installPrerequisites)
    : action.kind === "start-supervisor" ? primary(() => actions.startSupervisor())
    : action.kind === "open-design-studio" ? (actions.openDesignStudio === undefined ? null : primary(actions.openDesignStudio, false))
    : primary(actions.syncOpenDesign);
  return (
    <AlertRow theme={theme} testID={`factory-panel-needs-you-${item.key}`} colour={colour} title={item.title} wide={wide} actions={control !== null ? alertActions(control) : undefined}>
      {item.detail !== null ? <Text style={text(theme, "meta")}>{item.detail}</Text> : null}
    </AlertRow>
  );
}

/** The Handoff block owns a failed handoff it shows; a duplicate Needs-you card would say the same failure twice. A failure with no handoff row (nothing to show it) stays. */
function withoutShownHandoffFailures(items: PanelNeedsYouItem[], handoffs: PanelView["handoffs"]): PanelNeedsYouItem[] {
  return items.filter(({ kind, action }) => !(kind === "handoff-failed" && action.kind === "retry-handoff" && handoffs.some((h) => h.seat === action.seat)));
}

/** No section title: the tone bars say enough; the wrapper keeps its hook. */
function NeedsYou({ theme, items, mobile, wide, actions, onOpenAssetStudio, onOpenReleaseLab }: { theme: PluginTheme; items: PanelNeedsYouItem[]; mobile: boolean; wide: boolean; actions: ProjectPanelActions; onOpenAssetStudio?: ((runId?: string, tab?: "brand" | "screenshots") => void | Promise<void>) | undefined; onOpenReleaseLab?: (() => void) | undefined }) {
  if (items.length === 0) return null;
  return (
    <View testID="factory-panel-needs-you" style={{ gap: SPACING[1.5] }}>
      {items.map((item) => (
        <NeedsYouRow key={item.key} theme={theme} item={item} mobile={mobile} wide={wide} actions={actions} onOpenAssetStudio={onOpenAssetStudio} onOpenReleaseLab={onOpenReleaseLab} />
      ))}
    </View>
  );
}

/** Adaptive single-focus Project activity block at the top of the Team tab (ADR 0079). */
function NowRunningSection({
  theme,
  activity,
  now,
  mobile,
  onOpenReleaseLab,
  onOpenUrl,
}: {
  theme: PluginTheme;
  activity: ProjectActivityView | null | undefined;
  now: number;
  mobile: boolean;
  onOpenReleaseLab?: (() => void) | undefined;
  onOpenUrl?: ((url: string) => void) | undefined;
}) {
  if (activity == null) return null;
  const palette = factoryPalette(theme);

  if (activity.kind === "store-release" && activity.storeReleaseRun != null) {
    const run = activity.storeReleaseRun;
    return (
      <Card theme={theme} testID="factory-panel-now-running" gap={SPACING[1.5]}>
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: SPACING[1.5] }}>
          <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: SPACING[1.5], flex: 1, minWidth: 180 }}>
            <Icon name="Rocket" size={14} color={palette.lead} />
            <Text style={{ ...text(theme, "badge"), textTransform: "uppercase" }}>Store release</Text>
            <ToneBadge
              theme={theme}
              label={run.status}
              colour={storeReleaseRunStatusColour(palette, run.status)}
              dot={run.status === "running" || run.status === "paused-hole"}
            />
            <Text style={text(theme, "rowTitle")} numberOfLines={1}>
              {activity.headline}
            </Text>
          </View>
        </View>
        <StoreReleaseStepper
          theme={theme}
          run={run}
          activeHole={activity.storeReleaseHole ?? null}
          now={now}
          mobile={mobile}
          allowButtons
          testID="factory-panel-now-running-stepper"
          {...(onOpenUrl === undefined ? {} : { onOpenUrl })}
          {...(onOpenReleaseLab === undefined ? {} : { onOpenReleaseLab })}
        />
      </Card>
    );
  }

  if (activity.kind === "wave" || activity.kind === "directive" || activity.kind === "release") {
    const sinceMs = activity.sinceAt !== null ? Date.parse(activity.sinceAt) : Number.NaN;
    const elapsed = Number.isFinite(sinceMs) ? formatElapsedDuration(Math.max(0, now - sinceMs)) : null;
    const badgeLabel = activity.badgeLabel ?? (activity.kind === "wave" ? "Active wave" : "Directive");
    const badgeColour =
      activity.tone === "error" ? palette.bad : activity.tone === "waiting" ? palette.wait : palette.ok;
    return (
      <Card theme={theme} testID={activity.kind === "release" ? "factory-panel-release-progress" : "factory-panel-now-running"} gap={SPACING[1]}>
        <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: SPACING[1.5] }}>
          <ToneBadge theme={theme} label={badgeLabel} colour={badgeColour} dot />
          <Text style={{ ...text(theme, "rowTitle"), flex: 1, minWidth: 160 }} numberOfLines={2}>
            {activity.headline}
          </Text>
          {elapsed !== null ? (
            <Text style={{ ...text(theme, "code", "foregroundMuted"), fontVariant: ["tabular-nums"] }}>
              {elapsed}
            </Text>
          ) : null}
        </View>
        {activity.detail !== null ? (
          <Text style={text(theme, "meta")}>{activity.detail}</Text>
        ) : null}
      </Card>
    );
  }

  // `idle`: quiet 1-line milestone
  const milestoneTone = toneColour(activity.tone);
  return (
    <View
      testID="factory-panel-last-activity"
      style={{
        flexDirection: "row",
        alignItems: "center",
        flexWrap: "wrap",
        gap: SPACING[1.5],
        paddingVertical: SPACING[1.5],
        paddingHorizontal: SPACING[2],
        borderRadius: RADIUS.md,
        backgroundColor: theme.colors.surface1,
      }}
    >
      <Text style={{ ...text(theme, "badge"), textTransform: "uppercase" }}>Last activity</Text>
      <Text style={{ ...text(theme, "meta", milestoneTone), flex: 1, minWidth: 160 }} numberOfLines={1}>
        {activity.headline}
      </Text>
      {activity.sinceAt !== null ? (
        <Text style={text(theme, "meta")}>{agoOf(activity.sinceAt, now)}</Text>
      ) : null}
    </View>
  );
}

/** Unknown readings stay explicit; the bar fills against this seat's actual handoff mark. No reading at all (a vacant seat) is a muted dash. */
function ContextBar({ theme, context }: { theme: PluginTheme; context: PanelSeatRow["context"] }) {
  const palette = factoryPalette(theme);
  if (context === null) return <Text style={text(theme, "meta")}>—</Text>;
  if (context.state === "unknown") return <Text style={text(theme, "meta")}>context unknown</Text>;
  const fraction = Math.max(0, Math.min(1, context.usedTokens === null || context.markTokens <= 0 ? 0 : context.usedTokens / context.markTokens));
  const colour = fraction >= 0.9 ? palette.move : fraction >= 0.7 ? palette.wait : palette.ok;
  return <View style={{ flexDirection: "row", alignItems: "center", gap: SPACING[1.5] }}>
    <View style={{ width: 80, height: 4, borderRadius: 2, backgroundColor: theme.colors.surface2, overflow: "hidden" }}>
      <View style={{ height: 4, width: `${Math.round(fraction * 100)}%`, backgroundColor: colour }} />
    </View>
    <Text style={text(theme, "meta")} numberOfLines={1}>{context.label}</Text>
  </View>;
}

/** A seat's hairline-separated row: padded, no card. */
const seatRowStyle = (theme: PluginTheme, divider: boolean) => ({ gap: SPACING[1], paddingVertical: SPACING[2.5], borderTopWidth: divider ? 1 : 0, borderTopColor: theme.colors.border });

/**
 * The seat grid. Wide: one line — role, status, model chip, context, actions —
 * on fixed columns so every row aligns. Narrow: role + status + actions, then
 * chip + context beneath.
 */
function SeatLine({ theme, testID, wide, name, status, chip, context, actions }: { theme: PluginTheme; testID: string; wide: boolean; name: ReactNode; status: ReactNode; chip: ReactNode; context: ReactNode; actions: ReactNode }) {
  const actionRow = { flexDirection: "row" as const, alignItems: "center" as const, flexWrap: "wrap" as const, gap: SPACING[1.5] };
  if (wide) {
    return <View testID={testID} style={{ flexDirection: "row", alignItems: "center", gap: SPACING[3] }}>
      <View style={{ width: COL.name, flexShrink: 0 }}>{name}</View>
      <View style={{ width: COL.status, flexShrink: 0 }}>{status}</View>
      <View style={{ flex: 1, minWidth: 0 }}>{chip}</View>
      <View style={{ width: COL.context, flexShrink: 0 }}>{context}</View>
      <View style={{ ...actionRow, flexShrink: 0, flexWrap: "nowrap" }}>{actions}</View>
    </View>;
  }
  return <View testID={testID} style={{ gap: SPACING[1.5] }}>
    <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: SPACING[2] }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: SPACING[2], flexShrink: 1 }}>{name}{status}</View>
      <View style={actionRow}>{actions}</View>
    </View>
    <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: SPACING[2] }}>{chip}{context}</View>
  </View>;
}

/** A seat holds a live session (not vacant, bound to an agent). */
const seatIsLive = (row: PanelSeatRow): boolean => !row.vacant && row.agentId !== null;
/** A standing seat's chip is editable when vacant with no handoff in flight, or when the seat may switch model or hand off. */
const seatChipEditable = (row: PanelSeatRow): boolean => (!seatIsLive(row) && (row.handoff === null || row.handoff.state === "done")) || row.allowedActions.includes("switch-model") || (seatIsLive(row) && row.allowedActions.includes("hand-off-now"));

/** Flags leftover post-turn background processes when an otherwise idle seat or Peer still owns running shells/monitors. */
function IdleBackgroundWork({ theme, seatKey, row }: { theme: PluginTheme; seatKey: string; row: PanelSeatRow | PanelPeerRow }) {
  const count = row.backgroundWorkCount;
  const isIdle = (row.role === "peer" || !row.vacant) && /^idle$/i.test(row.statusLabel.trim());
  if (!isIdle || typeof count !== "number" || !Number.isFinite(count) || count <= 0) return null;
  const processes = Math.trunc(count);
  if (processes <= 0) return null;
  const colour = factoryPalette(theme).wait;
  const label = `${processes} background ${processes === 1 ? "process" : "processes"} running`;
  return (
    <View
      testID={`factory-seat-background-work-${seatKey}`}
      style={{
        flexDirection: "row",
        alignItems: "center",
        alignSelf: "flex-start",
        maxWidth: "100%",
        gap: SPACING[1.5],
        paddingHorizontal: SPACING[2],
        paddingVertical: 2,
        borderRadius: RADIUS.sm,
        borderWidth: 1,
        borderColor: tint(colour, "66"),
        backgroundColor: tint(colour, "18"),
      }}
    >
      <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: colour, flexShrink: 0 }} />
      <Text style={{ ...text(theme, "label"), color: colour, flexShrink: 1 }}>{label}</Text>
    </View>
  );
}

function SeatRow({
  theme,
  name,
  row,
  mobile,
  wide,
  divider = true,
  actions,
}: {
  theme: PluginTheme;
  name: string;
  row: PanelSeatRow;
  mobile: boolean;
  wide: boolean;
  divider?: boolean;
  actions: ProjectPanelActions;
}) {
  const colour = toneColour(row.tone);
  const isSupervisor = row.role === "supervisor";
  const revivable = row.revivable === true;
  const live = !revivable && seatIsLive(row);
  const agentId = row.agentId;
  const handOff = useHandOff(row.role, actions);
  const canHandOff = live && row.allowedActions.includes("hand-off-now");
  return (
    <View testID={`factory-panel-seat-${row.role}`}><View testID={`factory-seat-${row.role}`} style={seatRowStyle(theme, divider)}>
      <SeatLine
        theme={theme}
        testID={`factory-seat-line-${row.role}`}
        wide={wide}
        name={<RoleName theme={theme} role={row.role} label={name} />}
        status={<ToneBadge theme={theme} label={row.statusLabel} colour={statusBadgeColour(theme, row.statusLabel)} testID={`factory-seat-status-${row.role}`} />}
        chip={<View style={{ flexDirection: "row", alignItems: "center", gap: SPACING[1], flexWrap: "wrap" }}>
          <SeatModelChip theme={theme} seat={row.role} lane={row.lane} pendingLane={row.pendingLane} live={live} viewHandover={row.allowedActions.includes("view-handover")} editable={seatChipEditable(row)} />
          {row.accountSlot ? <View testID={`factory-seat-account-${row.role}`}><Pill theme={theme} label={row.accountSlot} tone="foregroundMuted" /></View> : null}
        </View>}
        context={<ContextBar theme={theme} context={row.context} />}
        actions={<>
          {live && agentId !== null ? <Btn theme={theme} small variant="secondary" testID={`factory-panel-open-${row.role}`} label="Open" onPress={() => actions.openAgent(agentId)} /> : null}
          {revivable ? <Btn theme={theme} small variant="primary" accentColour={factoryPalette(theme).wait} testID={`factory-panel-reopen-${row.role}`} label="Reopen" disabled={actions.busy} onPress={() => { void actions.reopenSeat?.(row.role); }} /> : null}
          {canHandOff ? <Btn theme={theme} small variant="secondary" testID={`factory-seat-hand-off-now-${row.role}`} label="Hand off…" disabled={actions.busy} onPress={handOff} /> : null}
          {row.allowedActions.includes("view-handover") ? <Btn theme={theme} small variant="ghost" testID={`factory-seat-view-handover-${row.role}`} label="View handover" disabled={actions.busy} onPress={() => actions.viewHandover(row.role)} /> : null}
        </>}
      />
      <IdleBackgroundWork theme={theme} seatKey={row.role} row={row} />
      {row.hint !== null ? <Text style={text(theme, "meta", colour)}>{row.hint}</Text> : null}
      {row.handoff !== null && row.handoff.state !== "failed" ? <Text style={{ ...text(theme, "meta"), color: row.handoff.state === "done" ? factoryPalette(theme).ok : factoryPalette(theme).move }}>Handoff: {row.handoff.state === "scheduled" ? `Scheduled · waiting for ${row.handoff.waitingPeers ?? 0} Peers` : row.handoff.state}</Text> : null}
      {isSupervisor && row.vacant && !revivable && !mobile ? (
        <Btn
          theme={theme}
          small
          variant="primary"
          testID="factory-panel-start-supervisor"
          label="Start Supervisor"
          disabled={actions.busy}
          onPress={() => actions.startSupervisor()}
        />
      ) : null}
    </View></View>
  );
}

function teamGateQueueLabel(entry: PanelGateQueueEntry): string {
  if (entry.status === "running") return entry.stage ? "Gate · running · "+entry.stage : "Gate · running";
  if (entry.aheadLabel !== null) return `Gate · queued (#${entry.position} behind ${entry.aheadLabel})`;
  if (entry.paused) return `Gate · queued (#${entry.position} · paused)`;
  return `Gate · queued (#${entry.position})`;
}

/** Contextual Gate queue badge on a Team tab Peer row or unmatched Project queue item. */
function TeamGateQueuePill({
  theme,
  entry,
  onCancel,
  cancelling = false,
  error = null,
}: {
  theme: PluginTheme;
  entry: PanelGateQueueEntry;
  onCancel?: (id: string) => void;
  cancelling?: boolean;
  error?: string | null;
}) {
  const palette = factoryPalette(theme);
  const colour = entry.status === "running" ? palette.ok : palette.wait;
  return (
    <View style={{ gap: SPACING[1] }}>
      <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: SPACING[1.5] }}>
        <ToneBadge
          theme={theme}
          testID="factory-team-gate-queue-pill"
          label={teamGateQueueLabel(entry)}
          colour={colour}
          dot
        />
        {entry.status === "queued" && entry.paused && entry.aheadLabel !== null ? (
          <ToneBadge theme={theme} label="Paused" colour={palette.wait} dot={false} />
        ) : null}
        {entry.mechanical === "lead_verify" ? (
          <ToneBadge theme={theme} label="lead_verify" colour={palette.lead} dot={false} pill={false} />
        ) : null}
        {onCancel !== undefined ? (
          <Btn
            theme={theme}
            small
            variant="danger"
            icon="X"
            testID={`factory-queue-cancel-${entry.id}`}
            label={cancelling ? "Cancelling..." : "Cancel"}
            disabled={cancelling}
            onPress={() => {
              if (!cancelling) onCancel(entry.id);
            }}
          />
        ) : null}
      </View>
      {error !== null ? (
        <Text testID="factory-team-gate-queue-error" style={{ ...text(theme, "label"), color: palette.bad }}>
          {error}
        </Text>
      ) : null}
    </View>
  );
}

function PeerRowView({
  theme,
  row,
  wide,
  actions,
  cancellingGateQueueIds = [],
  gateQueueCancelError = null,
}: {
  theme: PluginTheme;
  row: PanelPeerRow;
  wide: boolean;
  actions: ProjectPanelActions;
  cancellingGateQueueIds?: readonly string[];
  gateQueueCancelError?: { queueId?: string; message: string } | null;
}) {
  const palette = factoryPalette(theme);
  const handOff = useHandOff(`peer:${row.task}`, actions);
  const canHandOff = row.allowedActions.includes("hand-off-now");
  const entry = row.gateQueue ?? null;
  const entryError =
    entry !== null && gateQueueCancelError?.queueId === entry.id ? gateQueueCancelError.message : null;
  const [pendingAct, setPendingAct] = useState<"resume" | "hand-back" | null>(null);
  const [actError, setActError] = useState<string | null>(null);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  useEffect(() => {
    if (row.pausedByOwner !== true && row.revivable !== true) {
      setPendingAct(null);
      setActError(null);
    }
  }, [row.pausedByOwner, row.revivable]);

  const revivable = row.revivable === true;
  const pausedByOwner = row.pausedByOwner === true;
  const statusIsPausedByOwner = row.statusLabel.trim().toLowerCase() === "paused by owner";
  const showResume = !revivable && pausedByOwner && row.canResume === true;
  const showReopenPeer = revivable && row.canReopen !== false;
  const showHandBack =
    (pausedByOwner && row.canHandBackToLead === true) ||
    (revivable && row.canHandBackToLead !== false);

  const runPeerAct = (
    kind: "resume" | "hand-back",
    fn: ((task: string) => Promise<boolean | { ok: boolean; error?: string }> | void) | undefined,
  ): void => {
    if (fn === undefined || actions.busy || pendingAct !== null) return;
    setActError(null);
    let result: Promise<boolean | { ok: boolean; error?: string }> | void;
    try {
      result = fn(row.task);
    } catch (error) {
      if (mountedRef.current) {
        setActError(error instanceof Error ? error.message : String(error));
      }
      return;
    }
    if (result !== undefined && typeof (result as Promise<unknown>).then === "function") {
      setPendingAct(kind);
      void Promise.resolve(result)
        .then((res) => {
          if (!mountedRef.current) return;
          const failMsg = kind === "resume"
            ? (revivable ? "Could not reopen Peer." : "Could not resume Peer.")
            : "Could not hand Task back to Lead.";
          if (res === false) {
            setActError(failMsg);
          } else if (typeof res === "object" && res !== null && res.ok === false) {
            setActError(res.error ?? failMsg);
          }
        })
        .catch((error) => {
          if (!mountedRef.current) return;
          setActError(error instanceof Error ? error.message : String(error));
        })
        .finally(() => {
          if (mountedRef.current) setPendingAct(null);
        });
    }
  };

  return (
    <View testID={`factory-panel-seat-peer-${row.task}`}><View testID={`factory-seat-peer-${row.task}`} style={seatRowStyle(theme, true)}>
      <SeatLine
        theme={theme}
        testID={`factory-seat-line-peer-${row.task}`}
        wide={wide}
        name={<RoleName theme={theme} role="peer" label={row.title} />}
        status={
          <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: SPACING[1] }}>
            {pausedByOwner && statusIsPausedByOwner ? (
              <ToneBadge theme={theme} label="Paused by Owner" colour={statusBadgeColour(theme, "paused by owner")} testID={`factory-seat-status-peer-${row.task}`} />
            ) : (
              <>
                <ToneBadge theme={theme} label={row.statusLabel} colour={statusBadgeColour(theme, row.statusLabel)} testID={`factory-seat-status-peer-${row.task}`} />
                {pausedByOwner ? (
                  <ToneBadge theme={theme} label="Paused by Owner" colour={statusBadgeColour(theme, "paused by owner")} testID={`factory-peer-paused-${row.task}`} />
                ) : null}
              </>
            )}
            <ToneBadge theme={theme} label={row.disposition} colour={dispositionColour(theme, row.disposition)} dot={false} pill={false} testID={`factory-peer-disposition-${row.task}`} />
          </View>
        }
        chip={<View style={{ flexDirection: "row", alignItems: "center", gap: SPACING[1], flexWrap: "wrap" }}>
          <SeatModelChip theme={theme} seat={`peer-${row.task}`} target={`peer:${row.task}`} lane={row.lane} pendingLane={row.pendingLane} viewHandover={row.allowedActions.includes("view-handover")} editable={row.allowedActions.includes("switch-model") || canHandOff} />
          {row.accountSlot ? <View testID={`factory-peer-account-${row.task}`}><Pill theme={theme} label={row.accountSlot} tone="foregroundMuted" /></View> : null}
        </View>}
        context={<ContextBar theme={theme} context={row.context} />}
        actions={<>
          {!revivable ? <Btn theme={theme} small variant="secondary" testID={`factory-panel-open-peer-${row.task}`} label="Open" onPress={() => actions.openAgent(row.agentId)} /> : null}
          {canHandOff ? <Btn theme={theme} small variant="secondary" testID={`factory-seat-hand-off-now-peer-${row.task}`} label="Hand off…" disabled={actions.busy} onPress={handOff} /> : null}
          {row.allowedActions.includes("view-handover") ? <Btn theme={theme} small variant="ghost" testID={`factory-seat-view-handover-peer-${row.task}`} label="View handover" disabled={actions.busy} onPress={() => actions.viewHandover(`peer:${row.task}`)} /> : null}
        </>}
      />
      {showResume || showReopenPeer || showHandBack || actError !== null ? (
        <View testID={revivable && !pausedByOwner ? `peer-revivable-actions-${row.task}` : `peer-paused-actions-${row.task}`} style={{ gap: SPACING[1] }}>
          {showResume || showReopenPeer || showHandBack ? (
            <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: SPACING[1.5] }}>
              {showReopenPeer ? (
                <Btn
                  theme={theme}
                  small
                  variant="primary"
                  accentColour={palette.wait}
                  testID={`peer-reopen-${row.task}`}
                  label={pendingAct === "resume" ? "Reopening…" : "Reopen Peer"}
                  disabled={actions.busy || pendingAct !== null}
                  onPress={() => runPeerAct("resume", actions.resumePeer)}
                />
              ) : showResume ? (
                <Btn
                  theme={theme}
                  small
                  variant="primary"
                  accentColour={palette.wait}
                  testID={`peer-resume-${row.task}`}
                  label={pendingAct === "resume" ? "Resuming…" : "Resume"}
                  disabled={actions.busy || actions.resumePeer === undefined || pendingAct !== null}
                  onPress={() => runPeerAct("resume", actions.resumePeer)}
                />
              ) : null}
              {showHandBack ? (
                <Btn
                  theme={theme}
                  small
                  variant="secondary"
                  testID={`peer-hand-back-${row.task}`}
                  label={pendingAct === "hand-back" ? "Handing back…" : "Hand back to Lead"}
                  disabled={actions.busy || (!revivable && actions.handBackPeerToLead === undefined) || pendingAct !== null}
                  onPress={() => runPeerAct("hand-back", actions.handBackPeerToLead)}
                />
              ) : null}
            </View>
          ) : null}
          {actError !== null ? (
            <Text testID={`peer-action-error-${row.task}`} style={{ ...text(theme, "label"), color: palette.bad }}>
              {actError}
            </Text>
          ) : null}
        </View>
      ) : null}
      {entry !== null ? (
        <TeamGateQueuePill
          theme={theme}
          entry={entry}
          {...(actions.cancelGateQueueItem === undefined ? {} : { onCancel: actions.cancelGateQueueItem })}
          cancelling={cancellingGateQueueIds.includes(entry.id)}
          error={entryError}
        />
      ) : null}
      <IdleBackgroundWork theme={theme} seatKey={`peer-${row.task}`} row={row} />
    </View></View>
  );
}

/**
 * One Supervisor candidate chat (v0.6.1, ADR 0057 §5) — the Owner's way to
 * choose it over the still-live bound Supervisor. Adoption is available on mobile
 * (ADR 0057 §10), so this action never gates on `mobile`.
 */
function SupervisorCandidateRow({ theme, row, actions }: { theme: PluginTheme; row: PanelSupervisorCandidateRow; actions: ProjectPanelActions }) {
  return (
    <View testID="factory-panel-supervisor-candidate" style={{ ...seatRowStyle(theme, true), gap: SPACING[0.5] }}>
      <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: SPACING[2] }}>
        <Text style={text(theme, "rowTitle")}>{row.title ?? row.agentId}</Text>
        <ToneBadge
          theme={theme}
          colour={statusBadgeColour(theme, row.statusLabel)}
          label={row.statusLabel}
          dot
          testID="factory-seat-status-supervisor-candidate"
        />
      </View>
      {row.model !== null ? <Text style={text(theme, "code", "foregroundMuted")} numberOfLines={1}>{row.model}</Text> : null}
      <Btn
        theme={theme}
        small
        variant="secondary"
        testID="factory-panel-adopt-supervisor"
        label="Use this chat as Supervisor"
        disabled={actions.busy}
        onPress={() => actions.adoptSupervisor(row.agentId)}
      />
    </View>
  );
}

/** A closed Peer is history, not work: hidden behind a toggle so the live ones read at a glance. Revivable Peers stay visible. */
const isClosedPeer = (peer: PanelPeerRow): boolean =>
  peer.revivable !== true &&
  peer.statusLabel.trim().toLowerCase() !== "closed · revivable" &&
  /^(closed|archived)$/i.test(peer.statusLabel.trim());

/** Sub-heading above the seat group it names (Supervisor and Lead need none). */
function GroupHeading({ theme, label }: { theme: PluginTheme; label: string }) {
  return <Text style={{ ...text(theme, "badge"), paddingTop: SPACING[3] }}>{label}</Text>;
}

function Seats({
  theme,
  seats,
  isProduct = false,
  gateQueue = [],
  cancellingGateQueueIds = [],
  gateQueueCancelError = null,
  mobile,
  wide,
  actions,
}: {
  theme: PluginTheme;
  seats: NonNullable<PanelView["seats"]>;
  isProduct?: boolean;
  gateQueue?: readonly PanelGateQueueEntry[];
  cancellingGateQueueIds?: readonly string[];
  gateQueueCancelError?: GateQueueCancelError | null;
  mobile: boolean;
  wide: boolean;
  actions: ProjectPanelActions;
}) {
  const palette = factoryPalette(theme);
  const [closedOpen, setClosedOpen] = useState(false);
  const live = seats.peers.filter((peer) => !isClosedPeer(peer));
  const closed = seats.peers.filter(isClosedPeer);
  const shownQueueIds = new Set(
    live.map((peer) => peer.gateQueue?.id).filter((id): id is string => typeof id === "string" && id !== ""),
  );
  const unmatchedQueueEntries = gateQueue.filter((entry) => !shownQueueIds.has(entry.id));
  const normalizedError =
    gateQueueCancelError === null
      ? null
      : typeof gateQueueCancelError === "string"
        ? { message: gateQueueCancelError }
        : gateQueueCancelError;
  const visibleErrorTargetIds = new Set([
    ...shownQueueIds,
    ...unmatchedQueueEntries.map((entry) => entry.id),
    ...(closedOpen
      ? closed.map((peer) => peer.gateQueue?.id).filter((id): id is string => typeof id === "string" && id !== "")
      : []),
  ]);
  const showFallbackError =
    normalizedError !== null &&
    (normalizedError.queueId === undefined || !visibleErrorTargetIds.has(normalizedError.queueId));

  return (
    <View testID="factory-panel-seats">
      <SeatRow theme={theme} name={isProduct ? "Product Supervisor" : "Supervisor"} row={seats.supervisor} mobile={mobile} wide={wide} divider={false} actions={actions} />
      <SeatRow theme={theme} name="Lead" row={seats.lead} mobile={mobile} wide={wide} actions={actions} />
      {showFallbackError ? (
        <Text testID="factory-team-gate-queue-error" style={{ ...text(theme, "label"), color: palette.bad, paddingTop: SPACING[2] }}>
          {normalizedError.message}
        </Text>
      ) : null}
      {unmatchedQueueEntries.length > 0 ? (
        <View testID="factory-panel-gate-queue">
          <GroupHeading theme={theme} label="GATE QUEUE" />
          {unmatchedQueueEntries.map((entry) => (
            <View key={entry.id} style={{ ...seatRowStyle(theme, true), flexDirection: "row", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: SPACING[2] }}>
              <Text style={text(theme, "rowTitle")}>{`${entry.task} · Attempt ${entry.attempt}`}</Text>
              <TeamGateQueuePill
                theme={theme}
                entry={entry}
                {...(actions.cancelGateQueueItem === undefined ? {} : { onCancel: actions.cancelGateQueueItem })}
                cancelling={cancellingGateQueueIds.includes(entry.id)}
                error={normalizedError?.queueId === entry.id ? normalizedError.message : null}
              />
            </View>
          ))}
        </View>
      ) : null}
      {seats.peers.length > 0 ? (
        <View testID="factory-panel-peers">
          <GroupHeading theme={theme} label="PEERS" />
          {live.map((peer) => (
            <PeerRowView
              key={peer.agentId}
              theme={theme}
              row={peer}
              wide={wide}
              actions={actions}
              cancellingGateQueueIds={cancellingGateQueueIds}
              gateQueueCancelError={normalizedError}
            />
          ))}
          {closed.length > 0 ? (
            <>
              <View style={{ paddingVertical: SPACING[1.5], borderTopWidth: 1, borderTopColor: theme.colors.border }}>
                <Btn theme={theme} small variant="ghost" testID="factory-panel-peers-closed-toggle" label={`${closedOpen ? "▾" : "▸"} Closed (${closed.length})`} onPress={() => setClosedOpen(!closedOpen)} />
              </View>
              {closedOpen ? (
                <View testID="factory-panel-peers-closed">
                  {closed.map((peer) => (
                    <PeerRowView
                      key={peer.agentId}
                      theme={theme}
                      row={peer}
                      wide={wide}
                      actions={actions}
                      cancellingGateQueueIds={cancellingGateQueueIds}
                      gateQueueCancelError={normalizedError}
                    />
                  ))}
                </View>
              ) : null}
            </>
          ) : null}
        </View>
      ) : null}
      {seats.supervisorCandidates.length > 0 ? (
        <View testID="factory-panel-supervisor-candidates">
          <GroupHeading theme={theme} label="SUPERVISOR CANDIDATES" />
          {seats.supervisorCandidates.map((candidate) => (
            <SupervisorCandidateRow key={candidate.agentId} theme={theme} row={candidate} actions={actions} />
          ))}
        </View>
      ) : null}
    </View>
  );
}

function docsAlignmentStatusMeta(
  palette: ReturnType<typeof factoryPalette>,
  docs: DocsAlignmentView,
): { label: string; colour: string; dot: boolean } {
  switch (docs.status) {
    case "not-aligned":
      return { label: "Not aligned", colour: palette.idle, dot: false };
    case "bootstrap":
      return { label: "Bootstrap", colour: docs.bootstrapHint ? palette.wait : palette.lead, dot: true };
    case "aligned":
      return { label: "Aligned (v1)", colour: palette.ok, dot: true };
    case "drifted":
      return { label: "Drifted", colour: palette.wait, dot: true };
    case "running":
      return { label: "Running", colour: palette.move, dot: true };
    case "failed":
      return { label: "Failed", colour: palette.bad, dot: true };
  }
}

function nonEmptyDocText(value: string | null | undefined): string | null {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

function docsAlignmentPrimaryNote(docs: DocsAlignmentView): string {
  return (
    (docs.status === "failed" ? nonEmptyDocText(docs.error) : null) ??
    (docs.status === "bootstrap" ? nonEmptyDocText(docs.bootstrapHint) : null) ??
    nonEmptyDocText(docs.notes) ??
    nonEmptyDocText(docs.warnings[0]) ??
    nonEmptyDocText(docs.driftReasons[0]) ??
    nonEmptyDocText(docs.summary) ??
    ""
  );
}

function docsAlignmentActionLabel(status: DocsAlignmentStatusView, aligning: boolean): string {
  if (aligning) return "Aligning…";
  switch (status) {
    case "not-aligned":
    case "bootstrap":
      return "Setup Docs";
    case "aligned":
    case "drifted":
      return "Re-align Docs";
    case "failed":
      return "Retry";
    case "running":
      return "Aligning…";
  }
}

function DocsAlignmentCard({
  theme,
  docsAlignment,
  mobile,
  busy = false,
  actions,
}: {
  theme: PluginTheme;
  docsAlignment: DocsAlignmentView;
  mobile: boolean;
  busy?: boolean;
  actions?: DocsAlignmentActions;
}) {
  const palette = factoryPalette(theme);
  const statusMeta = docsAlignmentStatusMeta(palette, docsAlignment);
  const isAligning = docsAlignment.status === "running" || actions?.busy === true;
  const primaryNote = docsAlignmentPrimaryNote(docsAlignment);
  const noteText = mobile
    ? primaryNote !== ""
      ? `${primaryNote} · Align docs on Paseo Desktop.`
      : "Align docs on Paseo Desktop."
    : primaryNote;
  const showErrorTone = docsAlignment.status === "failed" && nonEmptyDocText(docsAlignment.error) !== null;
  const actionColour =
    docsAlignment.status === "failed"
      ? palette.bad
      : docsAlignment.status === "drifted" || (docsAlignment.status === "bootstrap" && docsAlignment.bootstrapHint !== null)
        ? palette.wait
        : palette.lead;

  return (
    <Card theme={theme} testID="factory-docs-alignment-card" gap={SPACING[1.5]}>
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: SPACING[2] }}>
        <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: SPACING[1.5] }}>
          <SectionTitle theme={theme} label="Docs alignment" />
          <ToneBadge
            theme={theme}
            testID="factory-docs-alignment-status"
            label={statusMeta.label}
            colour={statusMeta.colour}
            dot={statusMeta.dot}
          />
        </View>
        {!mobile && actions !== undefined ? (
          <Btn
            theme={theme}
            small
            variant={docsAlignment.status === "aligned" ? "secondary" : "primary"}
            accentColour={docsAlignment.status === "aligned" ? undefined : actionColour}
            testID="factory-docs-alignment-action"
            label={docsAlignmentActionLabel(docsAlignment.status, isAligning)}
            disabled={isAligning || busy}
            onPress={() => {
              if (!isAligning && !busy) void actions.run();
            }}
          />
        ) : null}
      </View>
      {noteText !== "" ? (
        <Text
          testID="factory-docs-alignment-note"
          style={showErrorTone ? { ...text(theme, "meta"), color: palette.bad } : text(theme, "meta")}
          numberOfLines={mobile ? 2 : 1}
        >
          {noteText}
        </Text>
      ) : null}
    </Card>
  );
}

/**
 * The Open Design card: unlinked stays compact; a healthy link names the design
 * and its last sync; a broken link highlights via `AlertRow`. Desktop mounts the
 * Shell's unified actions in `desktopActions`; mobile shows status alone.
 */
function OpenDesign({ theme, openDesign, now, desktopActions }: { theme: PluginTheme; openDesign: PanelOpenDesign; now: number; desktopActions: ReactNode }) {
  const palette = factoryPalette(theme);
  const broken = openDesign.state === "broken";
  const unlinked = openDesign.state === "unlinked";
  const isNative = openDesign.source === "factory-native";
  const isDraft = isNative && openDesign.status === "draft";
  const isApproved = isNative && openDesign.status === "approved";
  const badgeLabel = broken
    ? "Broken"
    : isDraft
      ? "Draft · Review"
      : isApproved
        ? "Approved"
        : unlinked
          ? openDesign.source === "none" ? "Not set" : "Not linked"
          : "Linked";
  const badgeColour = broken ? palette.bad : isDraft ? palette.wait : isApproved || !unlinked ? palette.ok : palette.idle;
  const syncLine = openDesign.detail
    ?? (isNative
      ? [
          openDesign.screenCount !== undefined ? `${openDesign.screenCount} screen(s)` : null,
          (openDesign.changedCount ?? 0) > 0 ? `${openDesign.changedCount} changed/new` : null,
          (openDesign.pinCount ?? 0) > 0 ? `${openDesign.pinCount} pin(s)` : null,
        ].filter(Boolean).join(" · ") || (openDesign.status === "draft" ? "Draft awaiting approval" : "Factory-native design ready")
      : `Synced ${agoOf(openDesign.syncedAt, now)}`);
  const archetypeText = openDesign.archetype
    ? `Brand: ${openDesign.archetype}${openDesign.archetypeLocked ? " (Locked)" : " (Inferred)"}`
    : null;
  return (
    <Card theme={theme} testID="factory-panel-od">
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: SPACING[2] }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: SPACING[1.5] }}>
          <Icon name="Palette" size={14} color={palette.supervisor} />
          <SectionTitle theme={theme} label="Design Studio" />
        </View>
        <ToneBadge
          theme={theme}
          label={badgeLabel}
          colour={badgeColour}
          dot={!unlinked || isDraft || isApproved}
        />
      </View>
      {archetypeText !== null ? (
        <Text testID="factory-design-archetype-label" style={text(theme, "meta")}>{archetypeText}</Text>
      ) : null}
      {unlinked && !isNative ? (
        <Text style={text(theme, "meta")}>Not linked to a design yet.</Text>
      ) : broken ? (
        <AlertRow
          theme={theme}
          colour={palette.bad}
          title={`Open Design link is broken${openDesign.projectName === null ? "" : ` · ${openDesign.projectName}`}`}
          wide={false}
        >
          <Text style={text(theme, "meta")}>{syncLine}</Text>
        </AlertRow>
      ) : (
        <View style={{ gap: SPACING[0.5] }}>
          <Text style={text(theme, "rowTitle")}>{openDesign.projectName ?? "Factory Design Studio"}</Text>
          <Text style={text(theme, "meta")}>{syncLine}</Text>
        </View>
      )}
      {desktopActions}
    </Card>
  );
}

/**
 * A workspace that is not yet a Project: mobile points at Desktop (the wizard
 * cannot finish there and is never mounted); desktop shows the onboarding
 * wizard the Shell supplies (W7, onboarding-wizard.tsx) under "Set up Factory
 * for this folder".
 */
function NotAProject({ theme, mobile, wizard }: { theme: PluginTheme; mobile: boolean; wizard: ReactNode }) {
  return (
    <Block theme={theme} testID="factory-panel-onboarding">
      {mobile ? (
        <Text style={text(theme, "meta")}>Set this Project up on Paseo Desktop.</Text>
      ) : (
        <View style={{ gap: SPACING[2] }}>
          <Text style={text(theme, "rowTitle")}>Set up Factory for this folder</Text>
          {wizard}
        </View>
      )}
    </Block>
  );
}

interface ChipEditorState {
  modelView?: LanePickerView;
  mobile: boolean;
  actions: ProjectPanelActions;
  editingSeat: string | null;
  edit(seat: string | null): void;
}
const ChipEditorContext = createContext<ChipEditorState | null>(null);

/** What a row's `Hand off…` does: open that seat's modal. A host with no model picker (no `modelView` / `saveSeatModel`) has no modal to open, so it rotates directly. */
function useHandOff(target: string, actions: ProjectPanelActions): () => void {
  const editor = useContext(ChipEditorContext);
  const canOpen = editor?.modelView !== undefined && editor.actions.saveSeatModel !== undefined;
  return () => (canOpen ? editor.edit(target) : void actions.handoffStart(target));
}

/** Display and editing use the same chip, including the vacant standing seats; a row's `Hand off…` opens the same modal. */
export function SeatModelChip({ theme, lane, pendingLane, seat, target = seat, live = seat !== "worker", editable = true, viewHandover = false }: { theme: PluginTheme; lane: ScopedLaneRef; pendingLane: ScopedLaneRef | null; seat: string; target?: string; live?: boolean; editable?: boolean; viewHandover?: boolean }) {
  const editor = useContext(ChipEditorContext);
  const canEdit = editable && editor?.modelView !== undefined && editor.actions.saveSeatModel !== undefined;
  // A quiet pill: no border, a surface fill (surface2 on hover when editable); the model in code type, the thinking word in its ramp colour, the scope muted.
  const body = <>
    <Text style={text(theme, "code")} numberOfLines={1}>{lane.model || lane.provider}{pendingLane === null ? "" : ` → ${pendingLane.model || pendingLane.provider}`}</Text>
    <Text style={{ ...text(theme, "label"), color: thinkingColour(theme, pendingLane?.thinking ?? lane.thinking) }}>{pendingLane?.thinking ?? lane.thinking ?? "off"}</Text>
    <Text style={text(theme, "meta")}>{lane.scope === "project" ? "Project" : "Machine"}</Text>
  </>;
  const style = { flexDirection: "row" as const, alignItems: "center" as const, flexWrap: "wrap" as const, gap: SPACING[1.5], borderRadius: RADIUS.sm, paddingHorizontal: SPACING[2], paddingVertical: 3, backgroundColor: theme.colors.surface1 };
  const open = canEdit && editor.editingSeat === target;
  // The picker opens in a modal, never inline: an inline picker grew the seat
  // row to hundreds of pixels and pushed the role name out of line. The modal
  // mounts only while open so static-markup hosts need no Modal export.
  return <View style={{ flexShrink: 1, alignSelf: "flex-start" }}>
    {canEdit ? <Pressable testID={`factory-seat-chip-${seat}`} accessibilityRole="button" accessibilityLabel={`Change ${target.startsWith("peer:") ? "Peer" : target} model`} disabled={editor.actions.busy} onPress={() => editor.edit(open ? null : target)} style={(state) => ({ ...style, backgroundColor: hoveredOf(state) || state.pressed ? theme.colors.surface2 : theme.colors.surface1 })}>{body}</Pressable> : <View testID={`factory-seat-chip-${seat}`} style={style}>{body}</View>}
    {open ? (
      <Modal open onOpenChange={(next) => (next ? undefined : editor.edit(null))} title={modalTitleOf(target, live)}>
        {/* scrollable={false}: the picker bounds its own list, so nothing nests a ScrollView inside the host's scroll. */}
        <Modal.Content scrollable={false}>
          <SeatModelEditor theme={theme} lane={lane} target={target} live={live} viewHandover={viewHandover} editor={editor} />
        </Modal.Content>
      </Modal>
    ) : null}
  </View>;
}

/** The seat's name as the modal and its copy say it — `peer:<task>` reads as `Peer · <task>`. */
function seatTitleOf(target: string): string {
  if (target.startsWith("peer:")) return `Peer · ${target.slice(5)}`;
  if (target === "worker") return "Default worker";
  return target.charAt(0).toUpperCase() + target.slice(1);
}

/** One modal for rotate, successor choice and model change: a live seat hands off, a vacant seat or the worker only sets its model. */
function modalTitleOf(target: string, live: boolean): string {
  if (target === "worker") return "Default worker model";
  return live ? `Hand off ${seatTitleOf(target)}` : `${seatTitleOf(target)} model`;
}

/** Uses the same provider/model/thinking picker as Settings and onboarding. */
function SeatModelEditor({ theme, lane, target, live, viewHandover, editor }: { theme: PluginTheme; lane: ScopedLaneRef; target: string; live: boolean; viewHandover: boolean; editor: ChipEditorState }) {
  const role = target.startsWith("peer:") ? "worker" : target;
  const baseCard = LANE_CARDS.find((card) => card.id === role)!;
  const peer = target.startsWith("peer:");
  const standing = live && !peer && target !== "worker";
  const card = peer ? { ...baseCard, title: "Peer", hint: "Choose the model for this Peer's successor." } : baseCard;
  const current = `${lane.provider}/${lane.model}${lane.thinking ? `:${lane.thinking}` : ""}`;
  /** The primary's label tells which act it fires: rotate (value unchanged), in-place switch, or handoff onto another provider/Peer successor. */
  const label = (value: string): string => {
    if (target === "worker") return "Save Default worker";
    if (!live) return `Save ${card.title} model`;
    if (peer) return "Hand off Peer";
    if (value === current) return "Hand off to a fresh session";
    const provider = splitLaneParts(value).provider;
    return provider !== lane.provider ? `Hand off to ${provider || "provider"}` : "Switch model";
  };
  /** Closes on success; a refusal (`false`) keeps the modal open for retry. */
  const closeOnSuccess = (result: Promise<boolean> | void): void => void Promise.resolve(result).then((ok) => { if (ok !== false) editor.edit(null); });
  const save = (value: string, machine: boolean): void => closeOnSuccess(machine ? editor.actions.setMachineDefault?.(target, value) : editor.actions.saveSeatModel?.(target, value));
  // An unchanged live standing seat has nothing to write: confirming rotates it to a fresh session.
  const confirm = (value: string): void => (standing && value === current ? closeOnSuccess(editor.actions.handoffStart(target)) : save(value, false));
  /** One sentence on the act, shown in the picker's `⋯` row. */
  const explain = (value: string): string => {
    const machine = !editor.mobile && editor.actions.setMachineDefault !== undefined ? ` Machine defaults apply to Projects that inherit the ${peer || target === "worker" ? "Default worker" : card.title} model.` : "";
    if (target === "worker") return `Applies to future Peers in this Project. Running Peers keep their model.${machine}`;
    if (!live) return `Sets the ${card.title} model for this Project. The seat starts on this model.${machine}`;
    if (peer) return `The primary action hands this Peer to a successor with the selected model. Keeps its worktree, Contract and Attempts, and leaves the Default worker unchanged.${machine}`;
    if (value === current) return `Starts a fresh ${card.title} session on the same model. The current session writes a handover first.${machine}`;
    return `${splitLaneParts(value).provider === lane.provider ? "Switches this Project's live seat in place and keeps the session." : "Hands this Project's live seat over to a new session with its handover."}${machine}`;
  };
  /** The footer's one-line summary of the act the primary fires. */
  const summary = (value: string): string => {
    if (target === "worker" || !live) return "saves the Project model";
    if (value === current) return "unchanged · fresh session";
    const provider = splitLaneParts(value).provider;
    if (provider === lane.provider) return peer ? "same provider · new session" : "same provider · switch in place";
    return `${lane.provider} → ${provider} · new session`;
  };
  const moreActions: LaneMoreAction[] = [
    ...(!editor.mobile && editor.actions.setMachineDefault !== undefined ? [{ label: "Set as machine default", testID: "factory-chip-editor-machine-default", onPress: (value: string) => save(value, true) }] : []),
    ...(viewHandover ? [{ label: "View last handover", testID: "factory-chip-editor-view-handover", onPress: () => { editor.edit(null); editor.actions.viewHandover(target); } }] : []),
  ];
  return <View testID="factory-chip-editor" style={{ alignSelf: "stretch", flex: 1, minHeight: 0 }}>
    <LaneModalBody fill theme={theme} view={editor.modelView!} card={card} currentValue={current} busy={editor.actions.busy} onSave={confirm} onClose={() => editor.edit(null)} primaryLabel={label} primaryTestID="factory-chip-editor-primary"
      explanation={explain} summary={summary} moreActions={moreActions} />
  </View>;
}

/** Independent progress also includes failed handoffs whose outgoing Peer no longer exists. One alert row per handoff, toned by its own state. */
export function HandoffBlock({ theme, handoffs, mobile, wide = false, actions }: { theme: PluginTheme; handoffs: PanelView["handoffs"]; mobile: boolean; wide?: boolean; actions: ProjectPanelActions }) {
  if (handoffs.length === 0) return null;
  const palette = factoryPalette(theme);
  const stateLabel = { scheduled: "Scheduled", "handing-over": "Handing over", "creating-successor": "Creating successor", done: "Done", substitute: "Substitute handover", failed: "Failed" };
  return <View testID="factory-handoff-block" style={{ gap: SPACING[1.5] }}>
    {handoffs.map((handoff) => {
      const failed = handoff.state === "failed";
      const colour = failed ? palette.bad : handoff.state === "done" ? palette.ok : palette.move;
      const seatName = handoff.seat.startsWith("peer:") ? `Peer · ${handoff.seat.slice(5)}` : handoff.seat === "supervisor" ? "Supervisor" : "Lead";
      // A failed handoff's primary act is Try again (desktop only): primary and first. Other states keep the old order, all secondary.
      const retry = !mobile && handoff.allowedActions.includes("retry") ? <Btn theme={theme} small variant={failed ? "primary" : "secondary"} testID="factory-handoff-retry" label="Try again" disabled={actions.busy} onPress={() => actions.handoffRetry(handoff.seat)} /> : null;
      const controls = <>
        {failed ? retry : null}
        {handoff.allowedActions.includes("cancel") ? <Btn theme={theme} small variant="secondary" testID="factory-handoff-cancel" label="Cancel" disabled={actions.busy} onPress={() => actions.handoffCancel(handoff.seat)} /> : null}
        {handoff.allowedActions.includes("hand-off-now") ? <Btn theme={theme} small variant="secondary" testID="factory-handoff-now" label="Hand off now" disabled={actions.busy} onPress={() => actions.handoffStart(handoff.seat)} /> : null}
        {handoff.allowedActions.includes("replace-now") ? <Btn theme={theme} small variant="secondary" testID="factory-handoff-replace-now" label="Replace now" disabled={actions.busy} onPress={() => actions.handoffReplaceNow(handoff.seat)} /> : null}
        {failed ? null : retry}
        {handoff.allowedActions.includes("view-handover") ? <Btn theme={theme} small variant="secondary" testID="factory-handoff-view" label="View handover" disabled={actions.busy} onPress={() => actions.viewHandover(handoff.seat)} /> : null}
      </>;
      return <AlertRow key={handoff.seat} theme={theme} testID={`factory-handoff-${handoff.seat}`} colour={colour} title={`${seatName} · ${stateLabel[handoff.state]}`} wide={wide} actions={alertActions(controls)}>
        <Text style={text(theme, "meta")}>{`${handoff.reason === "context-mark" ? "Context mark" : handoff.reason === "provider-change" ? "Provider change" : handoff.reason === "quota-limit" ? "Quota limit" : "Owner requested"} · ${handoff.fromLane.provider}/${handoff.fromLane.model} → ${handoff.toLane.provider}/${handoff.toLane.model}${handoff.toLane.accountSlot ? ` [${handoff.toLane.accountSlot}]` : ""}${handoff.handover === "substitute" ? " · plugin-built handover" : ""}`}</Text>
        {handoff.state !== "scheduled" ? null : <Text style={text(theme, "meta")}>Scheduled · waiting for {handoff.waitingPeers ?? 0} Peers</Text>}
        {handoff.failure === undefined ? null : <Text testID={`factory-handoff-error-${handoff.seat}`} style={{ ...text(theme, "meta"), color: palette.bad }}>{handoff.failure}</Text>}
        {/* Retry is Desktop-only; the deduped Needs-you card used to carry this hint on mobile. */}
        {mobile && handoff.allowedActions.includes("retry") ? <Text testID={`factory-handoff-retry-hint-${handoff.seat}`} style={text(theme, "meta")}>Try again on Paseo Desktop{handoff.allowedActions.includes("replace-now") ? ", or use Replace now." : "."}</Text> : null}
      </AlertRow>;
    })}
  </View>;
}

/** A tiny on/off switch: a 34×20 track and a knob, accent (or `activeColour`) when on. Mobile never mounts it (the badge stands in). */
function Switch({ theme, testID, label, checked, disabled, onToggle, activeColour }: { theme: PluginTheme; testID: string; label: string; checked: boolean; disabled: boolean; onToggle: () => void; activeColour?: string }) {
  return (
    <Pressable
      testID={testID}
      accessibilityRole="switch"
      accessibilityLabel={label}
      accessibilityState={{ checked, disabled }}
      disabled={disabled}
      onPress={onToggle}
      style={{ width: 34, height: 20, borderRadius: 10, padding: 2, justifyContent: "center", alignItems: checked ? "flex-end" : "flex-start", backgroundColor: checked ? (activeColour ?? theme.colors.accent) : theme.colors.surface2, opacity: disabled ? 0.5 : 1 }}
    >
      <View style={{ width: 16, height: 16, borderRadius: 8, backgroundColor: theme.colors.surface0 }} />
    </Pressable>
  );
}

const CORE_SKILLS = ["tdd", "diagnosing-bugs", "code-review", "codebase-design", "domain-modeling", "research"] as const;
const PACK_KIND_LABELS: Record<NonNullable<MenuSkillPack["kind"]>, string> = { builtin: "Built-in", source: "Source", custom: "Custom" };

function SkillTags({ theme, skills }: { theme: PluginTheme; skills: readonly string[] }) {
  return (
    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: SPACING[1] }}>
      {skills.map((skill) => (
        <View
          key={skill}
          style={{
            paddingHorizontal: SPACING[1.5],
            paddingVertical: 2,
            borderRadius: RADIUS.sm,
            borderWidth: 1,
            borderColor: theme.colors.border,
            backgroundColor: theme.colors.surface0,
          }}
        >
          <Text style={text(theme, "code")}>{skill}</Text>
        </View>
      ))}
    </View>
  );
}

export function SkillPacks({ theme, packs, onToggle, onReset, onManage, explicit = false, busy = false, initiallyExpanded = [], divider: _divider = false }: { theme: PluginTheme; packs: readonly MenuSkillPack[]; onToggle?: (pack: string, enabled: boolean) => void; onReset?: () => void; onManage?: () => void; explicit?: boolean; busy?: boolean; initiallyExpanded?: readonly string[]; divider?: boolean }) {
  const palette = factoryPalette(theme);
  const [expanded, setExpanded] = useState<readonly string[]>(initiallyExpanded);
  const activePacks = packs.filter((pack) => pack.enabled);
  const inactivePacks = packs.filter((pack) => !pack.enabled);
  const [inactiveOpen, setInactiveOpen] = useState<boolean>(() => inactivePacks.some((pack) => initiallyExpanded.includes(pack.id)));
  const enabledCount = activePacks.length;
  const coreExpanded = expanded.includes("core");
  const toggleExpanded = (id: string) => {
    setExpanded((current) => (current.includes(id) ? current.filter((item) => item !== id) : [...current, id]));
  };

  const renderPackRow = (pack: MenuSkillPack) => {
    const isExpanded = expanded.includes(pack.id);
    return (
      <View key={pack.id} testID={`factory-panel-skill-${pack.id}`} style={{ gap: SPACING[1.5], paddingVertical: SPACING[2], borderTopWidth: 1, borderTopColor: theme.colors.border }}>
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: SPACING[2] }}>
          <Pressable
            testID={`factory-skill-pack-expand-${pack.id}`}
            accessibilityRole="button"
            accessibilityLabel={`${isExpanded ? "Collapse" : "Expand"} ${pack.label} skills`}
            accessibilityState={{ expanded: isExpanded }}
            onPress={() => toggleExpanded(pack.id)}
            style={(state) => ({
              flex: 1,
              minWidth: 0,
              flexDirection: "row",
              alignItems: "center",
              flexWrap: "wrap",
              gap: SPACING[1.5],
              borderRadius: RADIUS.sm,
              paddingVertical: 2,
              backgroundColor: hoveredOf(state) || state.pressed ? theme.colors.surface2 : "transparent",
            })}
          >
            <Text style={text(theme, "label")}>{isExpanded ? "▾" : "▸"}</Text>
            <Text style={text(theme, "rowTitle")}>{pack.label}</Text>
            <Text style={text(theme, "meta")}>
              {`${pack.installedCount ?? "?"} installed`}
              {pack.kind === undefined ? "" : ` · ${PACK_KIND_LABELS[pack.kind]}`}
            </Text>
            {pack.autoDetected ? <ToneBadge theme={theme} label="Auto-detected" colour={palette.peer} dot={false} pill={false} /> : null}
          </Pressable>
          {onToggle === undefined ? (
            <ToneBadge theme={theme} label={pack.enabled ? "On" : "Off"} colour={pack.enabled ? palette.ok : palette.idle} dot={false} />
          ) : (
            <Switch theme={theme} activeColour={palette.ok} testID={`factory-skill-pack-${pack.id}`} label={`${pack.enabled ? "Disable" : "Enable"} ${pack.label}`} checked={pack.enabled} disabled={busy} onToggle={() => onToggle(pack.id, !pack.enabled)} />
          )}
        </View>
        {isExpanded ? (
          <View testID={`factory-skill-pack-skills-${pack.id}`} style={{ gap: SPACING[1.5] }}>
            {pack.description ? <Text style={text(theme, "meta")}>{pack.description}</Text> : null}
            {pack.skills === undefined ? (
              <Text style={text(theme, "meta")}>Skill membership unavailable.</Text>
            ) : pack.skills.length === 0 ? (
              <Text style={text(theme, "meta")}>No skills in this pack.</Text>
            ) : (
              <SkillTags theme={theme} skills={pack.skills} />
            )}
          </View>
        ) : null}
      </View>
    );
  };

  return (
    <Card theme={theme} testID="factory-skill-packs" gap={SPACING[2]}>
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: SPACING[2] }}>
        <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: SPACING[2] }}>
          <SectionTitle theme={theme} label="Skill packs" />
          <ToneBadge theme={theme} label={enabledCount > 0 ? `Core + ${enabledCount} active` : "Core only"} colour={palette.peer} dot={false} />
        </View>
        {(explicit && onReset) || onManage ? (
          <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: SPACING[1] }}>
            {explicit && onReset ? <Btn theme={theme} small variant="ghost" testID="factory-skill-packs-reset" label="Reset" disabled={busy} onPress={onReset} /> : null}
            {onManage ? <Btn theme={theme} small variant="ghost" testID="factory-skill-packs-manage" label="Settings ↗" onPress={onManage} /> : null}
          </View>
        ) : null}
      </View>
      <View>
        <View style={{ paddingVertical: SPACING[1.5], gap: SPACING[1.5] }}>
          <Pressable
            testID="factory-skill-pack-expand-core"
            accessibilityRole="button"
            accessibilityLabel={`${coreExpanded ? "Collapse" : "Expand"} Core skills`}
            accessibilityState={{ expanded: coreExpanded }}
            onPress={() => toggleExpanded("core")}
            style={(state) => ({
              flexDirection: "row",
              alignItems: "center",
              flexWrap: "wrap",
              gap: SPACING[1.5],
              borderRadius: RADIUS.sm,
              paddingVertical: 2,
              backgroundColor: hoveredOf(state) || state.pressed ? theme.colors.surface2 : "transparent",
            })}
          >
            <Text style={text(theme, "label")}>{coreExpanded ? "▾" : "▸"}</Text>
            <Text style={text(theme, "rowTitle")}>Core</Text>
            <ToneBadge theme={theme} label="Always on" colour={palette.peer} dot={false} />
          </Pressable>
          {coreExpanded ? (
            <View testID="factory-skill-pack-skills-core" style={{ gap: SPACING[1.5] }}>
              <Text style={text(theme, "meta")}>Every Peer keeps the Core skills.</Text>
              <SkillTags theme={theme} skills={CORE_SKILLS} />
            </View>
          ) : null}
        </View>
        {packs.length === 0 ? (
          <Text style={text(theme, "meta")}>No skill packs available.</Text>
        ) : (
          <>
            {activePacks.map(renderPackRow)}
            {inactivePacks.length > 0 ? (
              <View style={{ borderTopWidth: 1, borderTopColor: theme.colors.border, paddingTop: SPACING[1.5], gap: SPACING[1.5] }}>
                <Btn
                  theme={theme}
                  small
                  variant="ghost"
                  testID="factory-skill-packs-inactive-toggle"
                  label={`${inactiveOpen ? "▾" : "▸"} Inactive packs (${inactivePacks.length})`}
                  onPress={() => setInactiveOpen(!inactiveOpen)}
                />
                {inactiveOpen ? <View>{inactivePacks.map(renderPackRow)}</View> : null}
              </View>
            ) : null}
          </>
        )}
      </View>
    </Card>
  );
}

function projectHelperMcpOriginMeta(
  palette: ReturnType<typeof factoryPalette>,
  server: ProjectHelperMcpView,
): { label: string; colour: string } {
  switch (server.origin) {
    case "universal":
      return { label: "Universal", colour: palette.peer };
    case "stack":
      return { label: "Detected", colour: palette.lead };
    case "explicit":
      return { label: "Explicit", colour: palette.supervisor };
    case "repo":
      return server.trustState === "trusted"
        ? { label: "Repo · Trusted", colour: palette.ok }
        : { label: "Repo · Approval required", colour: palette.wait };
  }
}

function projectHelperMcpStatusMeta(
  palette: ReturnType<typeof factoryPalette>,
  server: ProjectHelperMcpView,
): { label: string; colour: string } {
  switch (server.status) {
    case "connected":
      return { label: "Connected", colour: server.enabled ? palette.ok : palette.idle };
    case "auth_expired":
      return { label: "Auth expired", colour: palette.bad };
    case "missing_env":
      return { label: "Missing env", colour: palette.wait };
    case "unreachable":
      return { label: "Unreachable", colour: palette.bad };
    case "approval_required":
      return { label: "Approval required", colour: palette.wait };
    case "disabled":
      return { label: "Disabled", colour: palette.idle };
  }
}

/** Per-Project Helper MCPs card (ADR 0080 Waves 5–6, ADR 0082 Wave 4): read-only zero-button on Mobile, interactive controls on Desktop. */
export function ProjectHelperMcps({
  theme,
  servers,
  explicit = false,
  osSandbox,
  mobile = false,
  busy = false,
  onToggle,
  onReset,
  onApproveRepo,
}: {
  theme: PluginTheme;
  servers: readonly ProjectHelperMcpView[];
  explicit?: boolean;
  osSandbox?: OsSandboxStatus;
  mobile?: boolean;
  busy?: boolean;
  onToggle?: (name: string, enabled: boolean) => void;
  onReset?: () => void;
  onApproveRepo?: (name: string, sha256: string) => void;
}) {
  const palette = factoryPalette(theme);
  return (
    <Card theme={theme} testID="project-helper-mcps-card" gap={SPACING[2]}>
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: SPACING[2] }}>
        <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: SPACING[1.5] }}>
          <SectionTitle theme={theme} label="Project helper MCPs" />
          <ToneBadge
            theme={theme}
            testID="project-helper-mcps-explicit-badge"
            label={explicit ? "Explicit" : "Auto"}
            colour={explicit ? palette.wait : palette.peer}
            dot={false}
          />
        </View>
        {!mobile && explicit ? (
          <Btn
            theme={theme}
            small
            variant="ghost"
            testID="project-helper-mcps-reset-btn"
            label="Reset to auto"
            disabled={busy || onReset === undefined}
            onPress={() => onReset?.()}
          />
        ) : null}
      </View>
      {osSandbox?.supported === false ? (
        <View
          testID="project-helper-mcps-sandbox-warning"
          style={{
            padding: SPACING[2],
            borderRadius: RADIUS.sm,
            borderWidth: 1,
            borderColor: tint(palette.wait, "66"),
            backgroundColor: tint(palette.wait, "14"),
            gap: SPACING[0.5],
          }}
        >
          <Text style={{ ...text(theme, "label", "statusWarning"), fontWeight: "600" }}>
            OS network isolation ({osSandbox.kind}) unavailable
          </Text>
          <Text style={{ ...text(theme, "meta"), flexShrink: 1 }}>
            {osSandbox.detail
              ? `${osSandbox.detail} Code Mode helper_execute fails closed until OS network isolation is available.`
              : "Code Mode helper_execute fails closed until OS network isolation is available."}
          </Text>
        </View>
      ) : null}
      {servers.length === 0 ? (
        <Text style={text(theme, "meta")}>No project helper MCPs configured.</Text>
      ) : (
        <View>
          {servers.map((server, index) => {
            const origin = projectHelperMcpOriginMeta(palette, server);
            const status = projectHelperMcpStatusMeta(palette, server);
            const isRepo = server.origin === "repo";
            const blockedByMachine =
              !server.machineEnabled ||
              server.status === "disabled" ||
              server.status === "auth_expired" ||
              server.status === "missing_env";
            const toggleBlocked = !server.enabled && blockedByMachine;
            const trimmedSha = typeof server.repoSha256 === "string" ? server.repoSha256.trim() : "";
            const validRepoSha = /^[a-fA-F0-9]{64}$/.test(trimmedSha);
            const shortSha = trimmedSha ? trimmedSha.slice(0, 8) : "";
            const machineHint =
              !isRepo && toggleBlocked
                ? !server.machineEnabled || server.status === "disabled"
                  ? "Enable in Settings → Plugins before toggling for this Project."
                  : "Configure credentials in Settings → Plugins before enabling."
                : null;
            return (
              <View
                key={server.name}
                testID={`project-helper-mcp-row-${server.name}`}
                style={{
                  gap: SPACING[1],
                  paddingVertical: SPACING[2],
                  borderTopWidth: index > 0 ? 1 : 0,
                  borderTopColor: theme.colors.border,
                }}
              >
                <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: SPACING[1.5] }}>
                  <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: SPACING[1.5], flexShrink: 1, minWidth: 0 }}>
                    <View style={{ width: DOT, height: DOT, borderRadius: DOT / 2, backgroundColor: status.colour, flexShrink: 0 }} />
                    <Text style={{ ...text(theme, "code"), flexShrink: 1 }} numberOfLines={1}>
                      {server.name}
                    </Text>
                    <ToneBadge
                      theme={theme}
                      testID={`project-helper-mcp-origin-${server.name}`}
                      label={origin.label}
                      colour={origin.colour}
                      dot={false}
                      pill={false}
                    />
                    <ToneBadge
                      theme={theme}
                      testID={`project-helper-mcp-status-${server.name}`}
                      label={status.label}
                      colour={status.colour}
                      dot
                    />
                    <ToneBadge
                      theme={theme}
                      testID={`project-helper-mcp-mode-${server.name}`}
                      label={server.transportMode === "passthrough" ? "Passthrough" : "Code Mode"}
                      colour={server.transportMode === "passthrough" ? palette.idle : palette.peer}
                      dot={false}
                      pill={false}
                    />
                    {(() => {
                      const readOnlyAccess =
                        server.readOnlyAccess ?? (server.readOnlySafe ? "full" : "none");
                      if (readOnlyAccess === "full") {
                        return (
                          <ToneBadge
                            theme={theme}
                            testID={`project-helper-mcp-readonly-${server.name}`}
                            label="Read-only"
                            colour={palette.peer}
                            dot={false}
                            pill={false}
                          />
                        );
                      }
                      if (readOnlyAccess === "curated") {
                        return (
                          <ToneBadge
                            theme={theme}
                            testID={`project-helper-mcp-readonly-${server.name}`}
                            label="Read-only tools"
                            colour={palette.peer}
                            dot={false}
                            pill={false}
                          />
                        );
                      }
                      return null;
                    })()}
                  </View>
                  {mobile ? (
                    <ToneBadge
                      theme={theme}
                      label={server.enabled ? "On" : "Off"}
                      colour={server.enabled ? palette.ok : palette.idle}
                      dot={false}
                    />
                  ) : isRepo && server.trustState === "approval_required" ? (
                    <Btn
                      theme={theme}
                      small
                      variant="primary"
                      testID={`project-helper-mcp-approve-${server.name}`}
                      label="Approve Repo MCP"
                      disabled={busy || !validRepoSha || onApproveRepo === undefined}
                      onPress={() => {
                        if (validRepoSha) onApproveRepo?.(server.name, trimmedSha);
                      }}
                    />
                  ) : isRepo ? (
                    <ToneBadge
                      theme={theme}
                      label={server.enabled ? "On" : "Off"}
                      colour={server.enabled ? palette.ok : palette.idle}
                      dot={false}
                    />
                  ) : (
                    <Switch
                      theme={theme}
                      activeColour={palette.ok}
                      testID={`project-helper-mcp-toggle-${server.name}`}
                      label={`${server.enabled ? "Disable" : "Enable"} ${server.name}`}
                      checked={server.enabled}
                      disabled={busy || toggleBlocked || onToggle === undefined}
                      onToggle={() => {
                        if (!toggleBlocked) onToggle?.(server.name, !server.enabled);
                      }}
                    />
                  )}
                </View>
                {server.sourceFile || shortSha ? (
                  <Text style={text(theme, "meta")} numberOfLines={1}>
                    {server.sourceFile
                      ? shortSha
                        ? `${server.sourceFile} · ${shortSha}`
                        : server.sourceFile
                      : shortSha}
                  </Text>
                ) : null}
                {!mobile && machineHint !== null ? (
                  <Text style={{ ...text(theme, "meta"), flexShrink: 1 }} numberOfLines={2}>
                    {machineHint}
                  </Text>
                ) : null}
                {server.statusDetail ? (
                  <Text style={{ ...text(theme, "meta"), flexShrink: 1 }} numberOfLines={2}>
                    {server.statusDetail}
                  </Text>
                ) : null}
              </View>
            );
          })}
          {servers.some((server) => server.origin === "repo") ? (
            <Text
              testID="project-helper-mcps-repo-agy-note"
              style={{ ...text(theme, "meta"), marginTop: SPACING[1], flexShrink: 1 }}
            >
              Repo MCPs run via Code Mode across all Peer providers (Pi, Claude, Codex, OpenCode, and Antigravity).
            </Text>
          ) : null}
        </View>
      )}
    </Card>
  );
}

function parseProductCommaList(raw: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const part of raw.split(/[\n,]+/)) {
    const trimmed = part.trim();
    if (trimmed === "" || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function resolveCurrentProductMemberSlug(
  product: ProductPanelContext,
  projectSlug: string | undefined,
  panelName: string | null,
): string | null {
  if (projectSlug !== undefined && product.members.some((m) => m.slug === projectSlug)) {
    return projectSlug;
  }
  if (product.isPrimary) return product.primaryProject;
  if (panelName !== null) {
    const exact = product.members.filter(
      (m) => !m.isPrimary && (m.slug === panelName || m.name === panelName),
    );
    if (exact.length === 1) return exact[0]!.slug;
    const lowered = panelName.trim().toLowerCase();
    const ci = product.members.filter(
      (m) => !m.isPrimary && (m.slug.toLowerCase() === lowered || m.name.toLowerCase() === lowered),
    );
    if (ci.length === 1) return ci[0]!.slug;
  }
  const nonPrimary = product.members.filter((m) => !m.isPrimary);
  if (nonPrimary.length === 1) return nonPrimary[0]!.slug;
  return null;
}

/** Product sibling contract card on the Project tab (ADR 0085 Waves C & D: Desktop editable, Mobile read-only). */
function SiblingContractsCard({
  theme,
  product,
  mobile = false,
  busy = false,
  projectSlug,
  panelName = null,
  onSetMemberContract,
  onSetPrimary,
}: {
  theme: PluginTheme;
  product: ProductPanelContext;
  mobile?: boolean;
  busy?: boolean;
  projectSlug?: string;
  panelName?: string | null;
  onSetMemberContract?: (input: ProductContractUpdateInput) => Promise<ProductPanelMutationReply>;
  onSetPrimary?: (input: ProductPrimaryUpdateInput) => Promise<ProductPanelMutationReply>;
}) {
  const isMobile = mobile || Platform.OS === "ios" || Platform.OS === "android";
  const palette = factoryPalette(theme);
  const mountedRef = useRef(true);
  const inFlightRef = useRef(false);
  const [editingSlug, setEditingSlug] = useState<string | null>(null);
  const [draftRole, setDraftRole] = useState("");
  const [draftDependsOn, setDraftDependsOn] = useState("");
  const [draftContractPaths, setDraftContractPaths] = useState("");
  const [savingSlug, setSavingSlug] = useState<string | null>(null);
  const [settingPrimarySlug, setSettingPrimarySlug] = useState<string | null>(null);
  const [errorBanner, setErrorBanner] = useState<{ code: string; error: string } | null>(null);
  const [handoffNotice, setHandoffNotice] = useState(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, [mountedRef]);

  useEffect(() => {
    setEditingSlug(null);
    setErrorBanner(null);
    setHandoffNotice(false);
  }, [product.slug]);

  const anyBusy = busy || savingSlug !== null || settingPrimarySlug !== null;
  const currentMemberSlug = resolveCurrentProductMemberSlug(product, projectSlug, panelName);

  const inputWrapStyle = {
    minHeight: CONTROL_H,
    justifyContent: "center" as const,
    borderWidth: 1,
    borderColor: theme.colors.border,
    borderRadius: RADIUS.md,
    backgroundColor: theme.colors.surface0,
  };
  const inputStyle = {
    paddingHorizontal: SPACING[2.5],
    paddingVertical: 5,
    color: theme.colors.foreground,
    fontSize: 12,
  };
  const monoInputStyle = {
    ...inputStyle,
    fontFamily: MONO_FONT,
  };

  const beginEdit = (member: ProductPanelContext["members"][number]): void => {
    if (isMobile || anyBusy) return;
    setErrorBanner(null);
    setEditingSlug(member.slug);
    setDraftRole(member.role ?? "");
    setDraftDependsOn(member.dependsOn.join(", "));
    setDraftContractPaths(member.contractPaths.join(", "));
  };

  const submitContract = async (memberSlug: string): Promise<void> => {
    if (isMobile || inFlightRef.current || anyBusy || onSetMemberContract === undefined) return;
    inFlightRef.current = true;
    setSavingSlug(memberSlug);
    setErrorBanner(null);
    try {
      const reply = await onSetMemberContract({
        product: product.slug,
        project: memberSlug,
        role: draftRole.trim(),
        dependsOn: parseProductCommaList(draftDependsOn),
        contractPaths: parseProductCommaList(draftContractPaths),
        contractPolicy: "read-only",
      });
      if (!mountedRef.current) return;
      if (!reply.ok) {
        setErrorBanner({ code: reply.code, error: reply.error });
        return;
      }
      setEditingSlug(null);
      if (reply.supervisorNeedsHandoff === true) {
        setHandoffNotice(true);
      }
    } catch (err) {
      if (!mountedRef.current) return;
      setErrorBanner({ code: "request-failed", error: err instanceof Error ? err.message : String(err) });
    } finally {
      inFlightRef.current = false;
      if (mountedRef.current) setSavingSlug(null);
    }
  };

  const submitSetPrimary = async (memberSlug: string): Promise<void> => {
    if (isMobile || inFlightRef.current || anyBusy || onSetPrimary === undefined) return;
    inFlightRef.current = true;
    setSettingPrimarySlug(memberSlug);
    setErrorBanner(null);
    try {
      const reply = await onSetPrimary({
        product: product.slug,
        project: memberSlug,
      });
      if (!mountedRef.current) return;
      if (!reply.ok) {
        setErrorBanner({ code: reply.code, error: reply.error });
        return;
      }
      if (reply.supervisorNeedsHandoff === true) {
        setHandoffNotice(true);
      }
    } catch (err) {
      if (!mountedRef.current) return;
      setErrorBanner({ code: "request-failed", error: err instanceof Error ? err.message : String(err) });
    } finally {
      inFlightRef.current = false;
      if (mountedRef.current) setSettingPrimarySlug(null);
    }
  };

  return (
    <Card theme={theme} testID="factory-panel-product-contracts-card" gap={SPACING[2]}>
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: SPACING[2] }}>
        <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: SPACING[1.5] }}>
          <Icon name="Layers" size={14} color={palette.supervisor} />
          <SectionTitle theme={theme} label="Sibling Contracts" />
          <ToneBadge theme={theme} label={product.name} colour={palette.supervisor} dot={false} />
          <Pill theme={theme} label={`rev ${product.topologyRevision}`} mono />
        </View>
        <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: SPACING[1.5] }}>
          <ToneBadge theme={theme} label="Read-only" colour={palette.peer} dot={false} pill={false} />
          {!isMobile && !product.isPrimary && currentMemberSlug !== null ? (
            <Btn
              theme={theme}
              small
              variant="secondary"
              testID="factory-panel-product-set-primary-btn"
              label={settingPrimarySlug === currentMemberSlug ? "Setting primary..." : "Set as Primary"}
              disabled={anyBusy || onSetPrimary === undefined}
              onPress={() => {
                void submitSetPrimary(currentMemberSlug);
              }}
            />
          ) : null}
        </View>
      </View>

      {!isMobile && errorBanner !== null ? (
        <AlertRow
          theme={theme}
          testID="factory-panel-product-error"
          colour={palette.bad}
          title={errorBanner.code ? `Update failed (${errorBanner.code})` : "Update failed"}
          wide={false}
        >
          <Text style={{ ...text(theme, "label"), color: palette.bad }}>{errorBanner.error}</Text>
        </AlertRow>
      ) : null}

      {!isMobile && handoffNotice ? (
        <AlertRow
          theme={theme}
          testID="factory-panel-product-handoff-notice"
          colour={palette.wait}
          title="Product Supervisor handoff recommended"
          wide={false}
          actions={
            <Btn
              theme={theme}
              small
              variant="ghost"
              testID="factory-panel-product-handoff-dismiss"
              label="Dismiss"
              onPress={() => setHandoffNotice(false)}
            />
          }
        >
          <Text style={text(theme, "meta")}>
            The Product Supervisor provider uses a static tool schema. Hand off the Product Supervisor on the Team tab to activate updated contract tools.
          </Text>
        </AlertRow>
      ) : null}

      {product.members.length === 0 ? (
        <Text style={text(theme, "meta")}>No sibling members configured.</Text>
      ) : (
        <View>
          {product.members.map((member, index) => {
            const isEditing = !isMobile && editingSlug === member.slug;
            const siblingSlugs = product.members.filter((m) => m.slug !== member.slug).map((m) => m.slug);
            return (
              <View
                key={member.slug}
                testID={`factory-panel-product-contract-row-${member.slug}`}
                style={{
                  gap: SPACING[1.5],
                  paddingVertical: SPACING[2],
                  borderTopWidth: index > 0 ? 1 : 0,
                  borderTopColor: theme.colors.border,
                }}
              >
                <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: SPACING[1.5] }}>
                  <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: SPACING[1.5], flex: 1, minWidth: 160 }}>
                    <Text style={text(theme, "rowTitle")}>{member.name}</Text>
                    {member.slug !== member.name ? (
                      <Text style={text(theme, "meta")}>{member.slug}</Text>
                    ) : null}
                    {member.isPrimary ? (
                      <ToneBadge theme={theme} label="Primary" colour={palette.supervisor} dot={false} />
                    ) : null}
                    {member.role !== null && member.role.trim().length > 0 ? (
                      <ToneBadge theme={theme} label={member.role.trim()} colour={palette.lead} dot={false} pill={false} />
                    ) : null}
                    {member.dependsOn.length > 0 ? (
                      <ToneBadge theme={theme} label={`Depends: ${member.dependsOn.join(", ")}`} colour={palette.move} dot={false} pill={false} />
                    ) : null}
                  </View>
                  {!isMobile ? (
                    <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: SPACING[1] }}>
                      {!member.isPrimary && (product.isPrimary || member.slug !== currentMemberSlug) ? (
                        <Btn
                          theme={theme}
                          small
                          variant="ghost"
                          testID={`factory-panel-product-set-primary-${member.slug}`}
                          label={settingPrimarySlug === member.slug ? "Setting..." : "Set primary"}
                          disabled={anyBusy || onSetPrimary === undefined}
                          onPress={() => {
                            void submitSetPrimary(member.slug);
                          }}
                        />
                      ) : null}
                      <Btn
                        theme={theme}
                        small
                        variant="secondary"
                        testID={`factory-panel-product-edit-contract-${member.slug}`}
                        label={isEditing ? "Editing" : "Edit"}
                        disabled={anyBusy || isEditing || onSetMemberContract === undefined}
                        onPress={() => beginEdit(member)}
                      />
                    </View>
                  ) : null}
                </View>

                <View testID={`factory-panel-product-contract-paths-${member.slug}`}>
                  {member.contractPaths.length === 0 ? (
                    <Text style={text(theme, "meta")}>No contract paths</Text>
                  ) : (
                    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: SPACING[1] }}>
                      {member.contractPaths.map((contractPath) => (
                        <Pill key={contractPath} theme={theme} label={contractPath} mono />
                      ))}
                    </View>
                  )}
                </View>

                {isEditing ? (
                  <View
                    testID={`factory-panel-product-editor-${member.slug}`}
                    style={{
                      gap: SPACING[1.5],
                      padding: SPACING[2],
                      borderRadius: RADIUS.md,
                      borderWidth: 1,
                      borderColor: tint(palette.supervisor, "66"),
                      backgroundColor: theme.colors.surface0,
                    }}
                  >
                    <View style={{ gap: SPACING[1] }}>
                      <Text style={text(theme, "label")}>Role (optional)</Text>
                      <View style={inputWrapStyle}>
                        <TextInput
                          testID={`factory-panel-product-edit-role-${member.slug}`}
                          accessibilityLabel={`${member.name} role`}
                          value={draftRole}
                          editable={!anyBusy}
                          onChangeText={setDraftRole}
                          placeholder="e.g. backend, web, mobile"
                          placeholderTextColor={theme.colors.foregroundMuted}
                          style={inputStyle}
                        />
                      </View>
                    </View>
                    <View style={{ gap: SPACING[1] }}>
                      <Text style={text(theme, "label")}>
                        {siblingSlugs.length > 0
                          ? `Depends on (optional · siblings: ${siblingSlugs.join(", ")})`
                          : "Depends on (optional)"}
                      </Text>
                      <View style={inputWrapStyle}>
                        <TextInput
                          testID={`factory-panel-product-edit-depends-${member.slug}`}
                          accessibilityLabel={`${member.name} dependencies`}
                          value={draftDependsOn}
                          editable={!anyBusy}
                          onChangeText={setDraftDependsOn}
                          placeholder="Comma-separated member slugs"
                          placeholderTextColor={theme.colors.foregroundMuted}
                          style={monoInputStyle}
                        />
                      </View>
                    </View>
                    <View style={{ gap: SPACING[1] }}>
                      <Text style={text(theme, "label")}>Contract paths (read-only, comma-separated)</Text>
                      <View style={inputWrapStyle}>
                        <TextInput
                          testID={`factory-panel-product-edit-paths-${member.slug}`}
                          accessibilityLabel={`${member.name} contract paths`}
                          value={draftContractPaths}
                          editable={!anyBusy}
                          onChangeText={setDraftContractPaths}
                          placeholder="e.g. openapi.yaml, packages/dto/"
                          placeholderTextColor={theme.colors.foregroundMuted}
                          style={monoInputStyle}
                        />
                      </View>
                    </View>
                    <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: SPACING[1.5] }}>
                      <Btn
                        theme={theme}
                        small
                        variant="primary"
                        accentColour={palette.supervisor}
                        testID={`factory-panel-product-save-contract-${member.slug}`}
                        label={savingSlug === member.slug ? "Saving..." : "Save"}
                        disabled={anyBusy}
                        onPress={() => {
                          void submitContract(member.slug);
                        }}
                      />
                      <Btn
                        theme={theme}
                        small
                        variant="ghost"
                        testID={`factory-panel-product-cancel-contract-${member.slug}`}
                        label="Cancel"
                        disabled={anyBusy}
                        onPress={() => {
                          setErrorBanner(null);
                          setEditingSlug(null);
                        }}
                      />
                    </View>
                  </View>
                ) : null}
              </View>
            );
          })}
        </View>
      )}
    </Card>
  );
}

/** One Models-tab row: role name, the seat's chip (opens the modal), and where the value comes from. */
function ModelRow({ theme, testID, role, name, scope, sharedByProduct = false, divider, children }: { theme: PluginTheme; testID?: string; role: "supervisor" | "lead" | "peer"; name: string; scope: ScopedLaneRef["scope"]; sharedByProduct?: boolean; divider: boolean; children: ReactNode }) {
  return (
    <View testID={testID} style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: SPACING[3], paddingVertical: SPACING[2.5], borderTopWidth: divider ? 1 : 0, borderTopColor: theme.colors.border }}>
      <View style={{ width: COL.name, flexShrink: 0 }}>
        <RoleName theme={theme} role={role} label={name} />
      </View>
      {children}
      <Text style={text(theme, "meta")}>{scope === "project" ? "Project override" : "Machine default"}</Text>
      {sharedByProduct ? (
        <ToneBadge
          theme={theme}
          testID="factory-models-supervisor-shared-badge"
          label="Shared across Product"
          colour={factoryPalette(theme).supervisor}
          dot={false}
        />
      ) : null}
    </View>
  );
}

/** Compact lifetime Project token count; the server owns totals and breakdown shares. */
function formatTokenCount(value: number): string {
  if (value >= 1_000_000_000) return `${(value / 1_000_000_000).toFixed(1)}B`;
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (value >= 1_000) return `${Math.round(value / 1_000)}k`;
  return String(value);
}

type UsageWindowKey = "all" | "7d" | "24h";
type UsageBreakdownMode = "seat" | "model";
type UsageView = NonNullable<PanelView["usage"]>;
type UsageSeatRow = UsageView["seats"][number];
type UsageModelRow = UsageView["models"][number];
type UsageRowMetrics = {
  newTokens: number;
  cachedTokens: number;
  sessionCount: number;
  sharePercent: number;
  cacheHitPercent?: number | null | undefined;
};

const USAGE_WINDOW_OPTIONS: readonly { value: UsageWindowKey; label: string }[] = [
  { value: "all", label: "All" },
  { value: "7d", label: "7d" },
  { value: "24h", label: "24h" },
];

const USAGE_MODE_OPTIONS: readonly { value: UsageBreakdownMode; label: string }[] = [
  { value: "seat", label: "By Seat" },
  { value: "model", label: "By Model" },
];

const USAGE_COL = { new: 72, cache: 72, hit: 56, ses: 44 } as const;

function cacheHitColour(theme: PluginTheme, hit: number | null | undefined): string {
  const palette = factoryPalette(theme);
  if (hit == null || !Number.isFinite(hit)) return palette.idle;
  if (hit >= 90) return palette.ok;
  if (hit >= 70) return palette.wait;
  return palette.bad;
}

function formatCacheHit(hit: number | null | undefined): string {
  return hit == null || !Number.isFinite(hit) ? "–" : `${Math.round(hit)}%`;
}

function splitUsageModelLabel(model: string): { base: string; thinking: string | null } {
  const match = model.match(/^(.+?)(?:-|:)(low|medium|high|max|xhigh)$/i);
  if (match === null) return { base: model, thinking: null };
  return { base: match[1]!, thinking: match[2]!.toLowerCase() };
}

function seatColourOf(theme: PluginTheme, seat: string): string {
  const palette = factoryPalette(theme);
  if (seat === "supervisor") return palette.supervisor;
  if (seat === "lead") return palette.lead;
  if (seat === "agent") return palette.peer;
  return palette.idle;
}

function UsageShareBar({
  trackColour,
  fillColour,
  sharePercent,
  width = 56,
}: {
  trackColour: string;
  fillColour: string;
  sharePercent: number;
  width?: number;
}) {
  const pct = Math.max(2, Math.min(100, Math.round(Number.isFinite(sharePercent) ? sharePercent : 0)));
  return (
    <View style={{ width, height: 3, borderRadius: 2, backgroundColor: trackColour, overflow: "hidden", flexShrink: 0 }}>
      <View style={{ width: `${pct}%`, height: 3, backgroundColor: fillColour }} />
    </View>
  );
}

function UsageTableHeader({ theme, wide }: { theme: PluginTheme; wide: boolean }) {
  if (!wide) return null;
  const colStyle = (w: number): TextStyle => ({
    ...text(theme, "badge"),
    width: w,
    flexShrink: 0,
    textAlign: "right",
    fontVariant: ["tabular-nums"],
  });
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: SPACING[2], paddingHorizontal: SPACING[1], paddingBottom: SPACING[1], borderBottomWidth: 1, borderBottomColor: theme.colors.border }}>
      <View style={{ flex: 1, minWidth: 0 }} />
      <Text style={colStyle(USAGE_COL.new)}>New</Text>
      <Text style={colStyle(USAGE_COL.cache)}>Cache</Text>
      <Text style={colStyle(USAGE_COL.hit)}>Hit</Text>
      <Text style={colStyle(USAGE_COL.ses)}>Ses</Text>
    </View>
  );
}

function UsageRowContent({
  theme,
  wide,
  row,
  trackColour,
  fillColour,
  identity,
}: {
  theme: PluginTheme;
  wide: boolean;
  row: UsageRowMetrics;
  trackColour: string;
  fillColour: string;
  identity: ReactNode;
}) {
  const hit = row.cacheHitPercent ?? null;
  const hitText = formatCacheHit(hit);
  const hitColour = cacheHitColour(theme, hit);
  if (wide) {
    const numStyle = (w: number, muted = false): TextStyle => ({
      ...text(theme, "code", muted ? "foregroundMuted" : undefined),
      width: w,
      flexShrink: 0,
      textAlign: "right",
      fontVariant: ["tabular-nums"],
    });
    return (
      <View style={{ flexDirection: "row", alignItems: "center", gap: SPACING[2] }}>
        <View style={{ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: SPACING[2] }}>
          {identity}
          <UsageShareBar trackColour={trackColour} fillColour={fillColour} sharePercent={row.sharePercent} />
        </View>
        <Text style={numStyle(USAGE_COL.new)} numberOfLines={1}>{formatTokenCount(row.newTokens)}</Text>
        <Text style={numStyle(USAGE_COL.cache, true)} numberOfLines={1}>{formatTokenCount(row.cachedTokens)}</Text>
        <Text style={{ ...numStyle(USAGE_COL.hit), color: hitColour, fontWeight: "600" }} numberOfLines={1}>{hitText}</Text>
        <Text style={numStyle(USAGE_COL.ses, true)} numberOfLines={1}>{String(row.sessionCount)}</Text>
      </View>
    );
  }
  return (
    <View style={{ gap: SPACING[1] }}>
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: SPACING[2] }}>
        {identity}
        <UsageShareBar trackColour={trackColour} fillColour={fillColour} sharePercent={row.sharePercent} />
      </View>
      <Text style={{ ...text(theme, "code", "foregroundMuted"), fontVariant: ["tabular-nums"] }}>
        {`${formatTokenCount(row.newTokens)} new · ${formatTokenCount(row.cachedTokens)} cache · `}
        <Text style={{ color: hitColour, fontWeight: "600", fontVariant: ["tabular-nums"] }}>{`${hitText} hit`}</Text>
        {` · ${row.sessionCount} ses`}
      </Text>
    </View>
  );
}

function UsageModelIdentity({ theme, provider, model }: { theme: PluginTheme; provider: string; model: string }) {
  const { base, thinking } = splitUsageModelLabel(model);
  return (
    <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: SPACING[1.5], flex: 1, minWidth: 0 }}>
      <Text style={{ ...text(theme, "code"), flexShrink: 1 }} numberOfLines={1}>
        {provider ? <Text style={text(theme, "code", "foregroundMuted")}>{`${provider}/`}</Text> : null}
        {base}
      </Text>
      {thinking !== null ? (
        <ToneBadge theme={theme} label={thinking} colour={thinkingColour(theme, thinking)} dot={false} />
      ) : null}
    </View>
  );
}

function UsageSeatIdentity({
  theme,
  row,
  hasModels,
  expanded,
}: {
  theme: PluginTheme;
  row: UsageSeatRow;
  hasModels: boolean;
  expanded: boolean;
}) {
  const palette = factoryPalette(theme);
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: SPACING[1.5], flex: 1, minWidth: 0 }}>
      <View style={{ width: 12, alignItems: "center", flexShrink: 0 }}>
        {hasModels ? <Text style={text(theme, "label")}>{expanded ? "▾" : "▸"}</Text> : null}
      </View>
      {row.seat === "supervisor" || row.seat === "lead" || row.seat === "agent" ? (
        <RoleName theme={theme} role={row.seat === "agent" ? "peer" : row.seat} label={row.label} />
      ) : (
        <View style={{ flexDirection: "row", alignItems: "center", gap: SPACING[1.5], flexShrink: 1 }}>
          <View style={{ width: 7, height: 7, borderRadius: 4, backgroundColor: palette.idle, flexShrink: 0 }} />
          <Text style={{ ...text(theme, "rowTitle", "foregroundMuted"), flexShrink: 1 }} numberOfLines={1}>
            {row.label}
          </Text>
        </View>
      )}
    </View>
  );
}

function ProjectUsageSeatsView({
  theme,
  seats,
  wide,
  expandedSeats,
  onToggleSeat,
}: {
  theme: PluginTheme;
  seats: readonly UsageSeatRow[];
  wide: boolean;
  expandedSeats: readonly string[];
  onToggleSeat: (seat: string) => void;
}) {
  if (seats.length === 0) {
    return (
      <View testID="project-usage-seats">
        <Text style={text(theme, "meta")}>No seat usage in this window.</Text>
      </View>
    );
  }
  return (
    <View testID="project-usage-seats" style={{ gap: SPACING[1] }}>
      <UsageTableHeader theme={theme} wide={wide} />
      {seats.map((row, index) => {
        const seatColour = seatColourOf(theme, row.seat);
        const seatModels = row.models ?? [];
        const hasModels = seatModels.length > 0;
        const isSeatExpanded = hasModels && expandedSeats.includes(row.seat);
        const content = (
          <UsageRowContent
            theme={theme}
            wide={wide}
            row={row}
            trackColour={tint(seatColour, "22")}
            fillColour={tint(seatColour, "aa")}
            identity={<UsageSeatIdentity theme={theme} row={row} hasModels={hasModels} expanded={isSeatExpanded} />}
          />
        );
        return (
          <View
            key={row.seat}
            style={{
              borderTopWidth: index > 0 ? 1 : 0,
              borderTopColor: theme.colors.border,
              paddingTop: index > 0 ? SPACING[1] : 0,
              gap: SPACING[1],
            }}
          >
            <View testID="project-usage-seat-row">
              {hasModels ? (
                <Pressable
                  testID={`project-usage-seat-toggle-${row.seat}`}
                  accessibilityRole="button"
                  accessibilityLabel={`${isSeatExpanded ? "Collapse" : "Expand"} ${row.label} models`}
                  accessibilityState={{ expanded: isSeatExpanded }}
                  onPress={() => onToggleSeat(row.seat)}
                  style={(state) => ({
                    borderRadius: RADIUS.sm,
                    paddingVertical: SPACING[1],
                    paddingHorizontal: SPACING[1],
                    backgroundColor: hoveredOf(state) || state.pressed ? theme.colors.surface2 : "transparent",
                  })}
                >
                  {content}
                </Pressable>
              ) : (
                <View style={{ paddingVertical: SPACING[1], paddingHorizontal: SPACING[1] }}>{content}</View>
              )}
            </View>
            {isSeatExpanded ? (
              <View testID={`project-usage-seat-models-${row.seat}`} style={{ paddingLeft: SPACING[4], gap: SPACING[1] }}>
                {seatModels.map((modelRow) => (
                  <View
                    key={`${modelRow.provider}/${modelRow.model}`}
                    testID="project-usage-model-row"
                    style={{ paddingVertical: 2, paddingHorizontal: SPACING[1] }}
                  >
                    <UsageRowContent
                      theme={theme}
                      wide={wide}
                      row={modelRow}
                      trackColour={tint(seatColour, "1a")}
                      fillColour={tint(seatColour, "88")}
                      identity={<UsageModelIdentity theme={theme} provider={modelRow.provider} model={modelRow.model} />}
                    />
                  </View>
                ))}
              </View>
            ) : null}
          </View>
        );
      })}
    </View>
  );
}

function ProjectUsageModelsView({
  theme,
  models,
  wide,
}: {
  theme: PluginTheme;
  models: readonly UsageModelRow[];
  wide: boolean;
}) {
  const palette = factoryPalette(theme);
  if (models.length === 0) {
    return (
      <View testID="project-usage-models">
        <Text style={text(theme, "meta")}>No model usage in this window.</Text>
      </View>
    );
  }
  return (
    <View testID="project-usage-models" style={{ gap: SPACING[1] }}>
      <UsageTableHeader theme={theme} wide={wide} />
      {models.map((row, index) => (
        <View
          key={`${row.provider}/${row.model}`}
          testID="project-usage-model-row"
          style={{
            borderTopWidth: index > 0 ? 1 : 0,
            borderTopColor: theme.colors.border,
            paddingTop: index > 0 ? SPACING[1.5] : SPACING[0.5],
            paddingBottom: SPACING[0.5],
            paddingHorizontal: SPACING[1],
          }}
        >
          <UsageRowContent
            theme={theme}
            wide={wide}
            row={row}
            trackColour={tint(palette.lead, "22")}
            fillColour={tint(palette.lead, "aa")}
            identity={<UsageModelIdentity theme={theme} provider={row.provider} model={row.model} />}
          />
        </View>
      ))}
    </View>
  );
}

function ProjectUsage({
  theme,
  usage,
  mobile,
  wide,
}: {
  theme: PluginTheme;
  usage: UsageView;
  mobile: boolean;
  wide: boolean;
}) {
  const palette = factoryPalette(theme);
  const [windowKey, setWindowKey] = useState<UsageWindowKey>("all");
  const [expanded, setExpanded] = useState(false);
  const [mode, setMode] = useState<UsageBreakdownMode>("seat");
  const [expandedSeats, setExpandedSeats] = useState<string[]>(["agent"]);

  if (usage.state === "empty") {
    return (
      <Card theme={theme} testID="project-usage-card">
        <SectionTitle theme={theme} label="Project usage" />
        <Text testID="project-usage-empty" style={text(theme, "meta")}>
          No usage recorded yet
        </Text>
      </Card>
    );
  }

  const active = usage.windows?.[windowKey] ?? usage;
  const toggleSeat = (seat: string) => {
    setExpandedSeats((current) =>
      current.includes(seat) ? current.filter((item) => item !== seat) : [...current, seat],
    );
  };
  const kpiTiles = [
    {
      label: "New tokens",
      value: formatTokenCount(active.newTokens),
      sub: `${formatTokenCount(active.inputUncachedTokens)} in · ${formatTokenCount(active.outputTokens)} out`,
    },
    {
      label: "Cache hit",
      value: formatCacheHit(active.cacheHitPercent),
      valueColour: cacheHitColour(theme, active.cacheHitPercent),
      sub: `${formatTokenCount(active.cachedTokens)} cached`,
    },
    {
      label: "Total",
      value: formatTokenCount(active.totalTokens),
      sub: "tokens",
    },
    {
      label: "Sessions",
      value: String(active.sessionCount),
      sub: active.sessionCount === 1 ? "session" : "sessions",
    },
  ];

  return (
    <Card theme={theme} testID="project-usage-card">
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: SPACING[2] }}>
        <SectionTitle theme={theme} label="Project usage" />
        {usage.windows !== undefined || (!mobile && active.state !== "empty") ? (
          <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: SPACING[2] }}>
            {usage.windows !== undefined ? (
              <SegmentedControl
                theme={theme}
                size="sm"
                accentColour={palette.lead}
                testID="project-usage-window"
                value={windowKey}
                onChange={setWindowKey}
                options={USAGE_WINDOW_OPTIONS}
              />
            ) : null}
            {!mobile && active.state !== "empty" ? (
              <Btn
                theme={theme}
                small
                variant="ghost"
                testID="project-usage-toggle"
                label={`${expanded ? "▾" : "▸"} Breakdown`}
                onPress={() => setExpanded(!expanded)}
              />
            ) : null}
          </View>
        ) : null}
      </View>
      {active.state === "empty" ? (
        <Text testID="project-usage-window-empty" style={text(theme, "meta")}>
          {`No active sessions in the last ${windowKey}`}
        </Text>
      ) : (
        <>
          <View testID="project-usage-summary" style={{ flexDirection: "row", flexWrap: wide ? "nowrap" : "wrap", gap: SPACING[2] }}>
            {kpiTiles.map((tile) => (
              <View
                key={tile.label}
                style={{
                  ...(wide ? { flex: 1, minWidth: 0 } : { flexBasis: "47%" as const, flexGrow: 1, minWidth: 0 }),
                  backgroundColor: theme.colors.surface0,
                  borderRadius: RADIUS.md,
                  borderWidth: 1,
                  borderColor: theme.colors.border,
                  padding: SPACING[2],
                  gap: SPACING[0.5],
                }}
              >
                <Text style={text(theme, "badge")}>{tile.label}</Text>
                <Text
                  style={{
                    ...text(theme, "stat"),
                    fontVariant: ["tabular-nums"],
                    ...(tile.valueColour === undefined ? {} : { color: tile.valueColour }),
                  }}
                  numberOfLines={1}
                >
                  {tile.value}
                </Text>
                <Text style={{ ...text(theme, "meta"), fontVariant: ["tabular-nums"] }}>{tile.sub}</Text>
              </View>
            ))}
          </View>
          {windowKey !== "all" ? (
            <Text testID="project-usage-window-note" style={text(theme, "meta")}>
              {`Sessions active in last ${windowKey} — multi-day seats show full session totals`}
            </Text>
          ) : null}
          {!mobile && expanded ? (
            <View testID="project-usage-breakdown" style={{ gap: SPACING[2.5] }}>
              <SegmentedControl
                theme={theme}
                size="sm"
                accentColour={palette.lead}
                testID="project-usage-mode"
                value={mode}
                onChange={setMode}
                options={USAGE_MODE_OPTIONS}
              />
              {mode === "seat" ? (
                <ProjectUsageSeatsView
                  theme={theme}
                  seats={active.seats}
                  wide={wide}
                  expandedSeats={expandedSeats}
                  onToggleSeat={toggleSeat}
                />
              ) : (
                <ProjectUsageModelsView theme={theme} models={active.models} wide={wide} />
              )}
            </View>
          ) : null}
        </>
      )}
    </Card>
  );
}

/** Seat models (Supervisor, Lead, Default worker), then the Lane profile. Every chip opens the same modal as the Team tab. */
function ModelsTab({ theme, panel, projectSlug, mobile, actions, modelView, machineLanes, hasProjectLaneOverride, codexAccounts = [] }: { theme: PluginTheme; panel: PanelView; projectSlug?: string; mobile: boolean; actions: ProjectPanelActions; modelView?: LanePickerView; machineLanes?: Lanes; hasProjectLaneOverride: boolean; codexAccounts?: readonly CodexAccountView[] }) {
  const [naming, setNaming] = useState(false);
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [confirmingReset, setConfirmingReset] = useState(false);
  const resetChanges = (["supervisor", "lead"] as const).filter(seat => panel.seats !== null && !(seat === "supervisor" && panel.seats.supervisor.lane.sharedByProduct === true) && seatIsLive(panel.seats[seat]) && modelView !== undefined && machineLanes !== undefined && modelView.lanes[seat] !== machineLanes[seat]);
  const reset = () => resetChanges.length > 0 ? setConfirmingReset(true) : actions.resetProjectLanes?.();
  const save = async () => {
    const ok = await actions.saveProfile?.({ name: name.trim(), ...(description.trim() ? { description: description.trim() } : {}) });
    if (ok !== false) setNaming(false);
  };
  const { seats, defaultWorker, profile } = panel;
  const standing = seats === null ? [] : ([["supervisor", "Supervisor", seats.supervisor], ["lead", "Lead", seats.lead]] as const);
  const canApply = !mobile && actions.applyProfile !== undefined;
  return <>
    {standing.length > 0 || defaultWorker !== null ? (
      <Section theme={theme} testID="factory-models-seats" divider={false}>
        <SectionTitle theme={theme} label="Seat models" />
        <View>
          {standing.map(([role, name, row], index) => (
            <ModelRow key={role} theme={theme} testID={`factory-models-row-${role}`} role={role} name={name} scope={row.lane.scope} sharedByProduct={role === "supervisor" && row.lane.sharedByProduct === true} divider={index > 0}>
              {/* seat `models-<role>` keeps this chip's hook unique beside the Team tab's; the edit target is still the seat. */}
              <SeatModelChip theme={theme} seat={`models-${role}`} target={role} lane={row.lane} pendingLane={row.pendingLane} live={seatIsLive(row)} viewHandover={row.allowedActions.includes("view-handover")} editable={seatChipEditable(row)} />
            </ModelRow>
          ))}
          {defaultWorker === null ? null : (
            <ModelRow theme={theme} testID="factory-default-worker" role="peer" name="Default worker" scope={defaultWorker.lane.scope} divider={standing.length > 0}>
              <SeatModelChip theme={theme} seat="worker" lane={defaultWorker.lane} pendingLane={null} />
            </ModelRow>
          )}
        </View>
        <Text style={text(theme, "meta")}>Default worker applies to new Peers. Running Peers keep their model.</Text>
        <DispositionLanesSection
          theme={theme}
          dispositionLanes={panel.dispositionLanes ?? {}}
          fallbackToWorker={panel.dispositionFallbackToWorker ?? true}
          defaultWorkerLane={modelView?.lanes.worker ?? (defaultWorker?.lane.model ? `${defaultWorker.lane.provider}/${defaultWorker.lane.model}` : "")}
          modelView={modelView}
          readOnly={mobile}
          busy={actions.busy}
          onSetLane={actions.setDispositionLane}
          onSetFallback={actions.setDispositionFallback}
        />
        <QuotaFallbackSection
          theme={theme}
          projectSlug={projectSlug}
          quotaFallback={panel.quotaFallback}
          codexAccounts={codexAccounts}
          modelView={modelView}
          mobile={mobile}
          busy={actions.busy}
          onSave={actions.setQuotaFallback}
          onRefresh={actions.refreshQuotaFallback}
        />
      </Section>
    ) : null}
    <Section theme={theme} testID="factory-lane-profile" divider={standing.length > 0 || defaultWorker !== null}>
      <SectionTitle theme={theme} label="Lane profile" />
      <Text style={text(theme, "rowTitle", profile.active === null ? "foregroundMuted" : undefined)}>
        {profile.active?.name ?? "No Lane profile"}
        {profile.modified ? <Text style={{ ...text(theme, "label"), color: factoryPalette(theme).wait }}> modified</Text> : null}
      </Text>
      {canApply ? (
        profile.list.length === 0 ? <Text style={text(theme, "meta")}>Save a Lane profile to reuse this Project’s models.</Text> : (
          <View>
            {profile.list.map((item, index) => (
              <View key={item.id} style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: SPACING[3], paddingVertical: SPACING[2], borderTopWidth: index === 0 ? 0 : 1, borderTopColor: theme.colors.border }}>
                <Text style={text(theme, "label")} numberOfLines={1}>
                  {item.name}
                  {item.dispositionLanes !== undefined && Object.keys(item.dispositionLanes).length > 0 ? <Text style={text(theme, "meta")}>{" · includes role overrides"}</Text> : null}
                  {item.hasQuotaFallback ? <Text style={text(theme, "meta")}>{" · includes fallback"}</Text> : null}
                </Text>
                {item.id === profile.active?.id ? <Text style={text(theme, "meta")}>Active</Text> : <Btn theme={theme} small variant="secondary" testID={`factory-profile-apply-${item.id}`} label="Apply" disabled={actions.busy} onPress={() => actions.applyProfile?.(item.id)} />}
              </View>
            ))}
          </View>
        )
      ) : null}
      {!mobile ? <View style={{ flexDirection: "row", flexWrap: "wrap", gap: SPACING[2] }}>
        {actions.saveProfile ? <Btn theme={theme} small testID="factory-profile-save" label="+ Save as Profile…" disabled={actions.busy} onPress={() => { setName(""); setDescription(""); setNaming(true); }} /> : null}
        {actions.saveProfile && profile.active !== null && profile.modified ? <Btn theme={theme} small testID="factory-profile-update" label={`Update "${profile.active.name}"`} disabled={actions.busy} onPress={() => { const active = profile.active!; void actions.saveProfile?.({ id: active.id, name: active.name, ...(active.description == null ? {} : { description: active.description }) }); }} /> : null}
        {hasProjectLaneOverride && actions.resetProjectLanes ? <Btn theme={theme} small testID="factory-lanes-reset-project" label="Reset to Machine Default" disabled={actions.busy || modelView === undefined || machineLanes === undefined} onPress={reset} /> : null}
      </View> : null}
    </Section>
    {!mobile && actions.saveProfile ? <Modal open={naming} onOpenChange={setNaming} title="Save Lane profile">
      <Modal.Content><View testID="factory-profile-save-modal" style={{ gap: SPACING[3] }}>
        <Text style={text(theme, "label")}>Profile name</Text>
        <TextInput testID="factory-profile-name" value={name} onChangeText={setName} placeholder="e.g. Fast & Cheap" style={{ color: theme.colors.foreground }} />
        <Text style={text(theme, "label")}>Description (optional)</Text>
        <TextInput testID="factory-profile-description" value={description} onChangeText={setDescription} placeholder="What this setup is for" style={{ color: theme.colors.foreground }} />
        <Text style={text(theme, "meta")}>Saves this Project’s effective models, disposition overrides, and quota fallback. Running seats keep their models.</Text>
        <View style={{ flexDirection: "row", gap: SPACING[2] }}>
          <Btn theme={theme} label="Cancel" disabled={actions.busy} onPress={() => setNaming(false)} />
          <Btn theme={theme} testID="factory-profile-save-confirm" label="Save Profile" disabled={actions.busy || !name.trim()} onPress={() => { void save(); }} />
        </View>
      </View></Modal.Content>
    </Modal> : null}
    {!mobile ? <Modal open={confirmingReset} onOpenChange={setConfirmingReset} title="Reset to Machine Default">
      <Modal.Content><View testID="factory-lanes-reset-confirmation" style={{ gap: SPACING[3] }}>
        <Text style={text(theme, "label")}>Resetting changes these live seats:</Text>
        {resetChanges.map(seat => <Text key={seat} style={text(theme, "meta")}>{seat === "lead" ? "Lead" : "Supervisor"} · {splitLaneParts(modelView!.lanes[seat]).provider === splitLaneParts(machineLanes![seat]).provider ? "Model switch in place" : "Handoff to a new provider"} · {modelView!.lanes[seat]} → {machineLanes![seat]}</Text>)}
        <View style={{ flexDirection: "row", gap: SPACING[2] }}>
          <Btn theme={theme} testID="factory-lanes-reset-cancel" label="Cancel" disabled={actions.busy} onPress={() => setConfirmingReset(false)} />
          <Btn theme={theme} testID="factory-lanes-reset-confirm" label="Confirm & Apply" disabled={actions.busy} onPress={() => { setConfirmingReset(false); actions.resetProjectLanes?.(); }} />
        </View>
      </View></Modal.Content>
    </Modal> : null}
  </>;
}

export function ProjectPanel({
  theme,
  panel,
  projectSlug,
  mobile,
  now,
  daemonError,
  actions,
  openDesignActions = null,
  menu = null,
  onboarding = null,
  holdOnboarding = false,
  initialUi,
  editorRequest,
  onEditorRequestHandled,
  width = 0,
  skillPacks = [],
  skillPacksExplicit = false,
  projectHelperMcps = [],
  projectHelperMcpsExplicit = false,
  osSandbox,
  hasProjectLaneOverride = false,
  machineLanes,
  modelView,
  codexAccounts = [],
  selfUpdate,
  release = null,
  publishPreflight = null,
  releaseBusy = false,
  releaseFeedback = null,
  releaseCopiedLogin = false,
  releaseActions,
  storeRelease = null,
  storeReleaseBusy = false,
  storeReleaseFeedback = null,
  storeReleaseActions,
  docsAlignmentActions,
  cancellingGateQueueIds = [],
  gateQueueCancelError = null,
  onOpenAssetStudio,
  onOpenReleaseLab,
  onOpenSettings,
  onOpenUrl,
  onTabChange,
}: {
  /** The header's version + update control (ticket 11), mounted by the Shell; omitted, no control. */
  selfUpdate?: SelfUpdateView;
  release?: ReleaseSettingsView | null;
  publishPreflight?: GitHubPublishPreflightView | null;
  releaseBusy?: boolean;
  releaseFeedback?: ReleaseCardFeedback | null;
  releaseCopiedLogin?: boolean;
  releaseActions?: GitHubReleaseActions;
  storeRelease?: StoreReleaseView | null;
  storeReleaseBusy?: boolean;
  storeReleaseFeedback?: StoreReleaseCardFeedback | null;
  storeReleaseActions?: StoreReleaseActions;
  docsAlignmentActions?: DocsAlignmentActions;
  cancellingGateQueueIds?: readonly string[];
  gateQueueCancelError?: GateQueueCancelError | null;
  onOpenAssetStudio?: (runId?: string, tab?: "brand" | "screenshots") => void | Promise<void>;
  onOpenReleaseLab?: () => void;
  onOpenSettings?: (target?: SettingsOpenInput) => void;
  onOpenUrl?: (url: string) => void;
  onTabChange?: (tab: ProjectPanelTab) => void;
  modelView?: LanePickerView;
  editorRequest?: SeatEditorRequest;
  onEditorRequestHandled?: () => void;
  width?: number;
  skillPacks?: readonly MenuSkillPack[];
  skillPacksExplicit?: boolean;
  projectHelperMcps?: readonly ProjectHelperMcpView[];
  projectHelperMcpsExplicit?: boolean;
  osSandbox?: OsSandboxStatus;
  hasProjectLaneOverride?: boolean;
  machineLanes?: Lanes;
  codexAccounts?: readonly CodexAccountView[];
  theme: PluginTheme;
  panel: PanelView;
  projectSlug?: string;
  /** True on Paseo mobile (iOS/Android) — hides desktop-only affordances. */
  mobile: boolean;
  now: number;
  daemonError: string | null;
  actions: ProjectPanelActions;
  /** Desktop's Open Design actions (Sync / Studio), mounted by the Shell; omitted on mobile. */
  openDesignActions?: ReactNode;
  /** The header `⋯` menu's content (project-menu.tsx), supplied by the Shell for a Project; no menu, no `⋯`. */
  menu?: ReactNode;
  /** The onboarding wizard (onboarding-wizard.tsx) for a workspace that is not a Project — supplied by the Shell on desktop only; mobile never mounts it. */
  onboarding?: ReactNode;
  /** Desktop-only: keeps the onboarding wizard mounted while an async onboarding run finishes after registration flips `panel.isProject`. */
  holdOnboarding?: boolean;
  /** Seeds UI-only state (open menus, active tab) — hosts and tests; never data. */
  initialUi?: ProjectPanelInitialUi;
}) {
  const [menuOpen, setMenuOpen] = useState(initialUi?.menuOpen === true);
  const [editingSeat, edit] = useState<string | null>(initialUi?.editingSeat ?? null);
  const [tab, setTab] = useState<ProjectPanelTab>(initialUi?.tab ?? "team");
  useEffect(() => {
    if (!editorRequest) return;
    // The editor opens from its chip, which only exists on its own tab: the Default worker's on Models, every seat's on Team.
    setTab(editorRequest.target === "worker" ? "models" : "team");
    edit(editorRequest.target);
    onEditorRequestHandled?.();
  }, [editorRequest, onEditorRequestHandled]);
  const showProject = panel.isProject && (mobile || !holdOnboarding);
  const hasMenu = showProject && menu !== null;
  const wide = width >= WIDE;
  const boundary = (section: string, children: ReactNode) => <FactoryTabErrorBoundary theme={theme} section={section}>{children}</FactoryTabErrorBoundary>;
  const needsYouItems = withoutShownHandoffFailures(panel.needsYou, panel.handoffs);
  const needsYou = <NeedsYou theme={theme} items={needsYouItems} mobile={mobile} wide={wide} actions={actions} onOpenAssetStudio={onOpenAssetStudio} onOpenReleaseLab={onOpenReleaseLab} />;
  const handoff = <HandoffBlock theme={theme} handoffs={panel.handoffs} mobile={mobile} wide={wide} actions={actions} />;
  const nowRunning = (
    <NowRunningSection
      theme={theme}
      activity={panel.activity}
      now={now}
      mobile={mobile}
      onOpenReleaseLab={onOpenReleaseLab}
      onOpenUrl={onOpenUrl}
    />
  );
  const seats =
    panel.seats === null ? null : (
      <Seats
        theme={theme}
        seats={panel.seats}
        isProduct={panel.product != null}
        {...(panel.gateQueue === undefined ? {} : { gateQueue: panel.gateQueue })}
        cancellingGateQueueIds={cancellingGateQueueIds}
        gateQueueCancelError={gateQueueCancelError}
        mobile={mobile}
        wide={wide}
        actions={actions}
      />
    );
  const models = <ModelsTab theme={theme} panel={panel} projectSlug={projectSlug} mobile={mobile} actions={actions} modelView={modelView} machineLanes={machineLanes} hasProjectLaneOverride={hasProjectLaneOverride} codexAccounts={codexAccounts} />;
  const packs = <SkillPacks theme={theme} packs={skillPacks} explicit={skillPacksExplicit} {...(!mobile ? { onReset: actions.resetSkillPacks, onManage: actions.manageSkillPacks } : {})} initiallyExpanded={initialUi?.expandedSkillPacks ?? []} busy={actions.busy} {...(!mobile && actions.toggleSkillPack !== undefined ? { onToggle: actions.toggleSkillPack } : {})} />;
  const helperMcpsCard = (
    <ProjectHelperMcps
      theme={theme}
      servers={projectHelperMcps}
      explicit={projectHelperMcpsExplicit}
      osSandbox={osSandbox}
      mobile={mobile}
      busy={actions.busy}
      {...(!mobile
        ? {
            onToggle: actions.setProjectHelperMcp,
            onReset: actions.resetProjectHelperMcps,
            onApproveRepo: actions.approveRepoHelperMcp,
          }
        : {})}
    />
  );
  const design = panel.openDesign === null ? null : <OpenDesign theme={theme} openDesign={panel.openDesign} now={now} desktopActions={mobile ? null : openDesignActions} />;
  // The header chip names the active profile and jumps to the Models tab, where profiles are applied.
  const profileLabel = `${panel.profile.active?.name ?? "No Lane profile"}${panel.profile.modified ? " (modified)" : ""}`;
  return (
    <ChipEditorContext.Provider value={{ modelView, mobile, actions, editingSeat, edit }}>
    <View testID="factory-panel" style={{ gap: SPACING[3], width: "100%", maxWidth: 1040, alignSelf: "center" }}>
      <View style={{ flexDirection: "row", alignItems: "flex-start", justifyContent: "space-between", gap: SPACING[2] }}>
        <View style={{ flex: 1, minWidth: 0, gap: SPACING[1] }}>
          <Text accessibilityRole="header" style={text(theme, "detailTitle")}>
            {panel.name ?? "Factory"}
          </Text>
          {showProject && panel.product != null ? (
            <View
              testID="factory-panel-product-badge"
              style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: SPACING[1] }}
            >
              <ToneBadge
                theme={theme}
                label={`Product · ${panel.product.name}`}
                colour={factoryPalette(theme).supervisor}
                dot={false}
              />
              <ToneBadge
                theme={theme}
                label={panel.product.isPrimary ? "Primary" : "Member"}
                colour={panel.product.isPrimary ? factoryPalette(theme).supervisor : factoryPalette(theme).idle}
                dot={false}
                pill={false}
              />
              {panel.product.role !== null && panel.product.role.trim().length > 0 ? (
                <ToneBadge
                  theme={theme}
                  label={panel.product.role.trim()}
                  colour={factoryPalette(theme).lead}
                  dot={false}
                  pill={false}
                />
              ) : null}
            </View>
          ) : null}
          <Text style={text(theme, "meta")}>{panel.summary}</Text>
          {daemonError !== null ? <Text style={text(theme, "label", "statusWarning")}>{daemonError}</Text> : null}
        </View>
        <View style={{ flexShrink: 1, alignItems: "flex-end", gap: SPACING[1] }}>
          <View style={{ flexDirection: "row", flexWrap: "wrap", justifyContent: "flex-end", alignItems: "center", gap: SPACING[1.5] }}>
            {selfUpdate === undefined ? null : <SelfUpdateControls theme={theme} view={selfUpdate} mobile={mobile} />}
            {showProject ? (!mobile && actions.applyProfile !== undefined ? <Btn theme={theme} small variant="secondary" testID="factory-profile-chip" label={`${profileLabel} ▾`} onPress={() => setTab("models")} /> : <View testID="factory-profile-chip"><Text style={text(theme, "label")}>{profileLabel}</Text></View>) : null}
            {!mobile && onOpenSettings !== undefined ? <Btn theme={theme} small variant="ghost" icon="Settings" testID="factory-panel-header-settings" label="Settings" onPress={() => onOpenSettings()} /> : null}
            {hasMenu ? <Btn theme={theme} small variant="ghost" testID="factory-panel-menu-toggle" label="⋯" onPress={() => setMenuOpen(!menuOpen)} /> : null}
          </View>
          {selfUpdate === undefined ? null : <SelfUpdateNote theme={theme} view={selfUpdate} />}
        </View>
      </View>
      {hasMenu && menuOpen ? <Block theme={theme} testID="factory-panel-menu">{menu}</Block> : null}
      {showProject ? (
        <>
          {/* One alert stack, full width above the tabs: what needs the Owner, then handoff progress. */}
          {needsYouItems.length > 0 || panel.handoffs.length > 0 ? <View testID="factory-alert-stack" style={{ gap: SPACING[1.5] }}>{boundary("Needs you", needsYou)}{boundary("Handoff", handoff)}</View> : null}
          <Tabs
            theme={theme}
            tabs={PANEL_TABS}
            value={tab}
            onChange={(next) => {
              setTab(next);
              onTabChange?.(next);
            }}
            testID="factory-tab"
          />
          <View testID={`factory-tab-body-${tab}`} style={tab === "project" ? { gap: SPACING[3] } : tab === "team" ? { gap: SPACING[2] } : undefined}>
            {tab === "team" ? (
              <>
                {boundary("Now running", nowRunning)}
                {boundary("Seats", seats)}
              </>
            ) : tab === "models" ? (
              boundary("Models", models)
            ) : (
              <>
                {panel.usage == null ? null : boundary("Project usage", <ProjectUsage theme={theme} usage={panel.usage} mobile={mobile} wide={wide} />)}
                {panel.docsAlignment == null ? null : boundary("Docs alignment", <DocsAlignmentCard theme={theme} docsAlignment={panel.docsAlignment} mobile={mobile} busy={actions.busy} {...(mobile || docsAlignmentActions === undefined ? {} : { actions: docsAlignmentActions })} />)}
                {design === null ? (
                  boundary("Skill packs", packs)
                ) : wide && !mobile ? (
                  <View testID="factory-project-tier2" style={{ flexDirection: "row", alignItems: "flex-start", gap: SPACING[3] }}>
                    <View style={{ flex: 3, minWidth: 0 }}>{boundary("Skill packs", packs)}</View>
                    <View style={{ flex: 2, minWidth: 0 }}>{boundary("Open Design", design)}</View>
                  </View>
                ) : (
                  <>
                    {boundary("Skill packs", packs)}
                    {boundary("Open Design", design)}
                  </>
                )}
                {boundary("Project Helper MCPs", helperMcpsCard)}
                {panel.product == null ? null : boundary("Sibling Contracts", <SiblingContractsCard theme={theme} product={panel.product} mobile={mobile} busy={actions.busy} projectSlug={projectSlug} panelName={panel.name} {...(!mobile && actions.onSetProductMemberContract !== undefined ? { onSetMemberContract: actions.onSetProductMemberContract } : {})} {...(!mobile && actions.onSetProductPrimary !== undefined ? { onSetPrimary: actions.onSetProductPrimary } : {})} />)}
                {release === null ? null : boundary("GitHub & Release", <GitHubReleaseCard theme={theme} release={release} publishPreflight={publishPreflight} mobile={mobile} wide={wide} now={now} busy={releaseBusy} feedback={releaseFeedback} copiedLogin={releaseCopiedLogin} {...(releaseActions === undefined ? {} : { actions: releaseActions })} />)}
                {storeRelease === null ? null : boundary("Store Release", <StoreReleaseCard theme={theme} storeRelease={storeRelease} mobile={mobile} wide={wide} now={now} busy={storeReleaseBusy} feedback={storeReleaseFeedback} {...(storeReleaseActions === undefined ? {} : { actions: storeReleaseActions })} {...(mobile || onOpenAssetStudio === undefined ? {} : { onOpenAssetStudio })} {...(onOpenReleaseLab === undefined ? {} : { onOpenReleaseLab })} {...(onOpenUrl === undefined ? {} : { onOpenUrl })} {...(onOpenSettings === undefined ? {} : { onOpenSettings: () => onOpenSettings({ section: "vault", ...(storeRelease.vault.appKey !== undefined ? { appKey: storeRelease.vault.appKey } : {}), projectRoot: storeRelease.projectRoot, openImport: true }) })} />)}
              </>
            )}
          </View>
        </>
      ) : (
        <NotAProject theme={theme} mobile={mobile} wizard={onboarding} />
      )}
    </View>
    </ChipEditorContext.Provider>
  );
}
