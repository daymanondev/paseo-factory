/**
 * Optional per-disposition worker lane overrides & 429 fallback toggle
 * (Item #5A + #5B). Renders with React Native primitives for both the
 * Project panel's Models tab and the Settings/Seats pane.
 */
import type { PluginTheme } from "@getpaseo/plugin";
import { Modal } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { Text, View } from "react-native";
import type { DispositionLanesView, PeerDispositionView } from "../../shared/view.ts";
import { Btn, Pill } from "../kit/pill.tsx";
import { SPACING, text } from "../kit/theme.ts";
import { LaneModalBody } from "./lane-editor.tsx";
import type { LaneCard, LanePickerView } from "./lane-editor.tsx";

interface DispositionMeta {
  key: PeerDispositionView;
  title: string;
  hint: string;
  icon: string;
  tier: string;
}

const DISPOSITION_ROWS: readonly DispositionMeta[] = [
  {
    key: "scout",
    title: "Scout",
    hint: "Read-only discovery · thinking capped at low/medium",
    icon: "Search",
    tier: "Fast / Read-Only",
  },
  {
    key: "designer",
    title: "Designer",
    hint: "UI, design tokens, and store visual assets",
    icon: "Palette",
    tier: "Visual / Creative",
  },
  {
    key: "reviewer",
    title: "Reviewer",
    hint: "Read-only diff and full-res visual critique",
    icon: "CheckCircle",
    tier: "Read-Only Audit",
  },
  {
    key: "architect",
    title: "Architect",
    hint: "Read-only boundary analysis and tradeoffs",
    icon: "GitBranch",
    tier: "Deep Analysis",
  },
  {
    key: "engineer",
    title: "Engineer",
    hint: "Writable code implementation & Gate runs",
    icon: "Wrench",
    tier: "Coding Workhorse",
  },
];

function laneCardFor(meta: DispositionMeta, current: string): LaneCard {
  return {
    id: `disposition-${meta.key}`,
    title: `${meta.title} Peer`,
    icon: meta.icon,
    tier: meta.tier,
    hint: meta.hint,
    lanes: ["worker"],
    value: () => current,
  };
}

export function DispositionLanesSection({
  theme,
  dispositionLanes = {},
  fallbackToWorker = true,
  defaultWorkerLane,
  modelView,
  readOnly = false,
  busy = false,
  onSetLane,
  onSetFallback,
}: {
  theme: PluginTheme;
  dispositionLanes?: DispositionLanesView;
  fallbackToWorker?: boolean;
  defaultWorkerLane: string;
  modelView?: LanePickerView;
  readOnly?: boolean;
  busy?: boolean;
  onSetLane?: (disposition: PeerDispositionView, value: string | null) => Promise<boolean> | boolean | void;
  onSetFallback?: (fallbackToWorker: boolean) => Promise<boolean> | boolean | void;
}) {
  const [editing, setEditing] = useState<DispositionMeta | null>(null);
  const canEdit = !readOnly && modelView !== undefined && onSetLane !== undefined;

  return (
    <View testID="factory-disposition-lanes" style={{ gap: SPACING[2], paddingTop: SPACING[2] }}>
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: SPACING[2] }}>
        <View style={{ gap: 2, flex: 1 }}>
          <Text style={text(theme, "label")}>Disposition lane overrides (optional)</Text>
          <Text style={text(theme, "meta")}>
            Pin a model per Peer role to save quota or match strengths. Unset roles inherit Default worker.
          </Text>
        </View>
      </View>

      <View style={{ gap: SPACING[1] }}>
        {DISPOSITION_ROWS.map((meta, index) => {
          const override = dispositionLanes[meta.key];
          const isOverridden = typeof override === "string" && override !== "";
          return (
            <View
              key={meta.key}
              testID={`factory-disposition-row-${meta.key}`}
              style={{
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "space-between",
                flexWrap: "wrap",
                gap: SPACING[2],
                paddingVertical: SPACING[1.5],
                borderTopWidth: index === 0 ? 0 : 1,
                borderTopColor: theme.colors.border,
              }}
            >
              <View style={{ flex: 1, minWidth: 160, gap: 2 }}>
                <View style={{ flexDirection: "row", alignItems: "center", gap: SPACING[1.5], flexWrap: "wrap" }}>
                  <Text style={text(theme, "rowTitle")}>{meta.title}</Text>
                  {isOverridden ? (
                    <Pill theme={theme} label="override" tone="accent" lit />
                  ) : null}
                </View>
                <Text style={text(theme, "meta")}>{meta.hint}</Text>
              </View>
              <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: SPACING[1.5] }}>
                <Text
                  style={{ ...text(theme, "code"), color: isOverridden ? theme.colors.foreground : theme.colors.foregroundMuted }}
                  numberOfLines={1}
                >
                  {isOverridden ? override : "Inherits Default worker"}
                </Text>
                {canEdit ? (
                  <>
                    <Btn
                      theme={theme}
                      small
                      testID={`factory-disposition-change-${meta.key}`}
                      label="Change"
                      tone="foregroundMuted"
                      disabled={busy}
                      onPress={() => setEditing(meta)}
                    />
                    {isOverridden ? (
                      <Btn
                        theme={theme}
                        small
                        testID={`factory-disposition-clear-${meta.key}`}
                        label="Inherit"
                        tone="foregroundMuted"
                        disabled={busy}
                        onPress={() => {
                          void onSetLane?.(meta.key, null);
                        }}
                      />
                    ) : null}
                  </>
                ) : null}
              </View>
            </View>
          );
        })}
      </View>

      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          flexWrap: "wrap",
          gap: SPACING[2],
          paddingTop: SPACING[1.5],
          borderTopWidth: 1,
          borderTopColor: theme.colors.border,
        }}
      >
        <View style={{ flex: 1, minWidth: 180, gap: 2 }}>
          <Text style={text(theme, "label")}>On 429 rate limit</Text>
          <Text style={text(theme, "meta")}>
            {fallbackToWorker
              ? "Borrow Default worker while an override lane is cooling down."
              : "Strict isolation: keep overridden roles pinned even on 429."}
          </Text>
        </View>
        {!readOnly && onSetFallback !== undefined ? (
          <Btn
            theme={theme}
            small
            testID="factory-disposition-fallback-toggle"
            label={fallbackToWorker ? "Fallback: On" : "Strict isolation"}
            tone={fallbackToWorker ? "accent" : "statusWarning"}
            disabled={busy}
            onPress={() => {
              void onSetFallback(!fallbackToWorker);
            }}
          />
        ) : (
          <Pill
            theme={theme}
            label={fallbackToWorker ? "Fallback: On" : "Strict isolation"}
            tone={fallbackToWorker ? "accent" : "statusWarning"}
          />
        )}
      </View>

      {canEdit && editing !== null && modelView !== undefined ? (
        <Modal
          open={true}
          onOpenChange={(open) => (open ? undefined : setEditing(null))}
          title={`Configure ${editing.title} Peer Lane`}
          icon={undefined}
        >
          <Modal.Content>
            <LaneModalBody
              theme={theme}
              view={{ ...modelView, lanes: { ...modelView.lanes, worker: dispositionLanes[editing.key] ?? defaultWorkerLane } } as any}
              card={laneCardFor(editing, dispositionLanes[editing.key] ?? defaultWorkerLane)}
              busy={busy}
              onSave={(value) => {
                void onSetLane?.(editing.key, value);
                setEditing(null);
              }}
              onClose={() => setEditing(null)}
            />
          </Modal.Content>
        </Modal>
      ) : null}
    </View>
  );
}
