/**
 * Settings → Accounts section (machine-wide Codex account pool).
 *
 * Lets the Owner manage isolated `CODEX_HOME` slots shared across all Projects:
 * import from current `~/.codex`, start `codex login` in a fresh slot, test
 * live quota (`5h` / `wk`), and remove slots (two-step confirm).
 * Strictly pure React Native primitives — zero Node/server imports.
 */
import type { PluginTheme } from "@getpaseo/plugin";
import { TextInput } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { Text, View } from "react-native";
import type { AgentSwitchView, CodexAccountView } from "../../shared/view.ts";
import { Btn, Pill } from "../kit/pill.tsx";
import { CONTROL_SM, MONO_FONT, RADIUS, SPACING, text } from "../kit/theme.ts";

export interface CodexAccountsActions {
  busy: boolean;
  agentSwitch?(input: { action: "sync" } | { action: "disconnect" } | { action: "bind"; slug: string; profileId: string | null }): Promise<{ ok: boolean; message?: string }>;
  importCodex(input: { id: string; label?: string }): Promise<{ ok: boolean; message?: string }> | void;
  loginCodex(input: { id: string; label?: string }): Promise<{ ok: boolean; message?: string }> | void;
  testCodex(id: string): Promise<{ ok: boolean; message?: string }> | void;
  removeCodex(id: string): Promise<{ ok: boolean; message?: string }> | void;
}

export function formatResetCountdown(iso: string | null | undefined, nowMs = Date.now()): string | null {
  if (!iso) return null;
  const target = Date.parse(iso);
  if (!Number.isFinite(target)) return null;
  const diffMin = Math.max(0, Math.round((target - nowMs) / 60_000));
  if (diffMin <= 0) return "now";
  const days = Math.floor(diffMin / (24 * 60));
  const hours = Math.floor((diffMin % (24 * 60)) / 60);
  const mins = diffMin % 60;
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${mins}m`;
  return `${mins}m`;
}

export function AccountsSettingsBody({
  theme,
  accounts,
  agentSwitch,
  actions,
}: {
  theme: PluginTheme;
  accounts: readonly CodexAccountView[];
  agentSwitch?: AgentSwitchView;
  actions: CodexAccountsActions;
}) {
  const [mode, setMode] = useState<null | "import" | "login">(null);
  const [slotId, setSlotId] = useState("");
  const [slotLabel, setSlotLabel] = useState("");
  const [confirmRemoveId, setConfirmRemoveId] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ tone: "statusSuccess" | "statusDanger" | "foregroundMuted"; text: string } | null>(null);

  const [pending, setPending] = useState(false);
  const [editingProject, setEditingProject] = useState<string | null>(null);
  const locked = pending || actions.busy;
  const updateLink = async (command: Parameters<NonNullable<CodexAccountsActions["agentSwitch"]>>[0]) => {
    if (!actions.agentSwitch || locked) return;
    setPending(true);
    try {
      const result = await actions.agentSwitch(command);
      if (!result.ok) {
        setNotice({ tone: "statusDanger", text: result.message ?? "Could not update Agent Switch." });
        return;
      }
      setEditingProject(null);
      setNotice({ tone: "foregroundMuted", text: command.action === "sync" ? "Checked local profiles." :
        command.action === "disconnect" ? "Disconnected Agent Switch." : "Saved for new Codex seats." });
    } catch {
      setNotice({ tone: "statusDanger", text: "Could not reach Factory. Try again." });
    } finally { setPending(false); }
  };

  const normalizedId = slotId
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-_]+/g, "-")
    .replace(/^-+|-+$/g, "");
  const canSubmit = normalizedId.length > 0 && !actions.busy;

  const submitForm = async () => {
    if (!canSubmit || !mode) return;
    const payload = { id: normalizedId, ...(slotLabel.trim() ? { label: slotLabel.trim() } : {}) };
    const result =
      mode === "import" ? await actions.importCodex(payload) : await actions.loginCodex(payload);
    if (result && !result.ok) {
      setNotice({ tone: "statusDanger", text: result.message ?? "Action failed." });
      return;
    }
    setNotice({
      tone: "statusSuccess",
      text:
        result?.message ??
        (mode === "import" ? `Imported Codex account "${normalizedId}".` : `Started login for "${normalizedId}".`),
    });
    setMode(null);
    setSlotId("");
    setSlotLabel("");
  };

  return (
    <View testID="settings-accounts-body" style={{ gap: SPACING[2.5] }}>
      <Text style={text(theme, "meta")}>
        Isolated Codex homes (CODEX_HOME) shared across Projects so multiple accounts can run concurrently without restarting Paseo.
      </Text>

      {notice ? <Text testID="factory-account-notice" style={text(theme, "meta", notice.tone)}>{notice.text}</Text> : null}
      <View testID="factory-agent-switch" style={{ gap: SPACING[2], padding: SPACING[2.5], borderWidth: 1, borderColor: theme.colors.border, borderRadius: RADIUS.md }}>
        <Text style={text(theme, "rowTitle")}>Agent Switch</Text>
        <Text style={text(theme, "meta")}>
          Link an existing ChatGPT login to a project’s default Codex seats. Agent Switch handles refresh. New seats use a private Codex home. Running seats keep their current login.
        </Text>
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: SPACING[1.5] }}>
          <Btn theme={theme} small testID="factory-agent-switch-sync" label="Sync from Agent Switch" disabled={locked} onPress={() => void updateLink({ action: "sync" })} />
          {agentSwitch && !agentSwitch.projects.some(p => p.profileId) ? (
            <Btn theme={theme} small variant="ghost" testID="factory-agent-switch-disconnect" label="Disconnect" disabled={locked} onPress={() => void updateLink({ action: "disconnect" })} />
          ) : null}
        </View>
        {agentSwitch ? (
          <>
            {agentSwitch.unavailable || agentSwitch.profiles.length === 0 ? (
              <Text testID="factory-agent-switch-empty" style={text(theme, "meta", "statusWarning")}>
                {agentSwitch.unavailable ? "Cannot read Agent Switch on this Paseo host." : "No saved ChatGPT logins found on this Paseo host."}
              </Text>
            ) : null}
            {agentSwitch.skipped > 0 ? (
              <Text style={text(theme, "meta", "statusWarning")}>{agentSwitch.skipped} unsupported, unreadable or insecure profile(s) skipped.</Text>
            ) : null}
            {agentSwitch.profiles.map(profile => {
              const expired = profile.expiresAt <= Date.now() + 60_000;
              return (
                <View key={profile.id} testID={`factory-agent-switch-profile-${profile.id}`} style={{ gap: SPACING[1] }}>
                  <View style={{ flexDirection: "row", alignItems: "center", gap: SPACING[1.5], flexWrap: "wrap" }}>
                    <Text style={text(theme, "rowTitle")}>{profile.alias}</Text>
                    {profile.plan ? <Pill theme={theme} label={profile.plan} tone="foregroundMuted" /> : null}
                    <Pill theme={theme} label={expired ? "Refresh in Agent Switch" : "Saved login"} tone={expired ? "statusWarning" : "foregroundMuted"} />
                  </View>
                  {profile.email ? <Text style={text(theme, "meta")}>{profile.email}</Text> : null}
                </View>
              );
            })}
            {agentSwitch.projects.map(project => {
              const linked = agentSwitch.profiles.find(p => p.id === project.profileId);
              return (
                <View key={project.slug} testID={`factory-agent-switch-project-${project.slug}`} style={{ gap: SPACING[1] }}>
                  <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: SPACING[1] }}>
                    <Text style={text(theme, "rowTitle")}>{project.name}</Text>
                    <Btn theme={theme} small variant="ghost" testID={`factory-agent-switch-bind-${project.slug}`}
                      label={editingProject === project.slug ? "Cancel" : project.profileId ? "Change" : "Link account"}
                      disabled={locked} onPress={() => setEditingProject(editingProject === project.slug ? null : project.slug)} />
                  </View>
                  <Text style={text(theme, "meta", project.profileId && !linked ? "statusWarning" : "foregroundMuted")}>
                    {linked?.alias ?? (project.profileId ? "Linked login missing" : "Default Codex home")}
                  </Text>
                  {editingProject === project.slug ? (
                    <>
                      <Text style={text(theme, "meta")}>Choose a login for new default Codex seats. An access token and identity token are stored locally on launch. Explicit account slots keep their own login.</Text>
                      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: SPACING[1.5] }}>
                        {agentSwitch.profiles.map(p => (
                          <Btn key={p.id} theme={theme} small label={p.alias}
                            testID={`factory-agent-switch-select-${project.slug}-${p.id}`}
                            disabled={locked || project.profileId === p.id || p.expiresAt <= Date.now() + 60_000}
                            onPress={() => void updateLink({ action: "bind", slug: project.slug, profileId: p.id })} />
                        ))}
                        {project.profileId ? (
                          <Btn theme={theme} small variant="ghost" label="Unlink" testID={`factory-agent-switch-unlink-${project.slug}`}
                            disabled={locked} onPress={() => void updateLink({ action: "bind", slug: project.slug, profileId: null })} />
                        ) : null}
                      </View>
                    </>
                  ) : null}
                </View>
              );
            })}
          </>
        ) : null}
      </View>

      {accounts.length === 0 ? (
        <Text testID="settings-accounts-empty" style={text(theme, "meta")}>
          {agentSwitch ? "No separate Codex slots. Linked projects already use Agent Switch." : "No Codex account slots yet. Sync Agent Switch above or add a separate slot below."}
        </Text>
      ) : (
        <View style={{ gap: SPACING[2] }}>
          {accounts.map((acc) => {
            const q = acc.quota;
            const fivePct = q?.fiveHourRemainingPct;
            const weekPct = q?.weeklyRemainingPct;
            const fiveReset = formatResetCountdown(q?.fiveHourResetsAt);
            const weekReset = formatResetCountdown(q?.weeklyResetsAt);
            const low =
              (typeof fivePct === "number" && fivePct < 15) ||
              (typeof weekPct === "number" && weekPct < 15);
            const broken = !acc.hasAuth || q?.status === "unavailable";
            const tone = broken ? "statusDanger" : low ? "statusWarning" : q?.status === "available" ? "statusSuccess" : "foregroundMuted";
            const confirming = confirmRemoveId === acc.id;

            return (
              <View
                key={acc.id}
                testID={`factory-account-row-${acc.id}`}
                style={{
                  borderWidth: 1,
                  borderColor: theme.colors.border,
                  borderRadius: RADIUS.md,
                  backgroundColor: theme.colors.surface0,
                  padding: SPACING[2.5],
                  gap: SPACING[1.5],
                }}
              >
                <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: SPACING[2] }}>
                  <View style={{ flexDirection: "row", alignItems: "center", gap: SPACING[1.5], flexWrap: "wrap", flexShrink: 1 }}>
                    <Text style={text(theme, "rowTitle")}>{acc.label}</Text>
                    <Text style={text(theme, "code")}>{acc.id}</Text>
                    {acc.plan ? <Pill theme={theme} label={acc.plan} tone="foregroundMuted" /> : null}
                    {broken ? (
                      <Pill theme={theme} label={!acc.hasAuth ? "No auth" : "Error"} tone="statusDanger" lit />
                    ) : low ? (
                      <Pill theme={theme} label="Low" tone="statusWarning" lit />
                    ) : q?.status === "available" ? (
                      <Pill theme={theme} label="Ready" tone="statusSuccess" />
                    ) : null}
                  </View>
                  <View style={{ flexDirection: "row", alignItems: "center", gap: SPACING[1.5] }}>
                    <Btn
                      testID={`factory-account-test-${acc.id}`}
                      theme={theme}
                      small
                      label="Test"
                      disabled={actions.busy}
                      onPress={async () => {
                        const res = await actions.testCodex(acc.id);
                        if (res && !res.ok) setNotice({ tone: "statusDanger", text: res.message ?? "Test failed." });
                        else setNotice({ tone: "statusSuccess", text: `Checked quota for "${acc.id}".` });
                      }}
                    />
                    {confirming ? (
                      <>
                        <Btn
                          testID={`factory-account-remove-confirm-${acc.id}`}
                          theme={theme}
                          small
                          variant="danger"
                          label="Confirm"
                          disabled={actions.busy}
                          onPress={async () => {
                            const res = await actions.removeCodex(acc.id);
                            setConfirmRemoveId(null);
                            if (res && !res.ok) setNotice({ tone: "statusDanger", text: res.message ?? "Remove failed." });
                            else setNotice({ tone: "foregroundMuted", text: `Removed slot "${acc.id}".` });
                          }}
                        />
                        <Btn
                          testID={`factory-account-remove-cancel-${acc.id}`}
                          theme={theme}
                          small
                          variant="ghost"
                          label="Cancel"
                          disabled={actions.busy}
                          onPress={() => setConfirmRemoveId(null)}
                        />
                      </>
                    ) : (
                      <Btn
                        testID={`factory-account-remove-${acc.id}`}
                        theme={theme}
                        small
                        variant="ghost"
                        label="Remove"
                        disabled={actions.busy}
                        onPress={() => setConfirmRemoveId(acc.id)}
                      />
                    )}
                  </View>
                </View>

                <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: SPACING[2] }}>
                  {acc.email ? <Text style={text(theme, "meta")}>{acc.email}</Text> : null}
                  <Text style={text(theme, "meta", tone)}>
                    {q?.status === "available"
                      ? `5h: ${fivePct == null ? "–" : `${Math.round(fivePct)}%`}${fiveReset ? ` (${fiveReset})` : ""} · wk: ${weekPct == null ? "–" : `${Math.round(weekPct)}%`}${weekReset ? ` (${weekReset})` : ""}`
                      : q?.error
                        ? q.error
                        : acc.hasAuth
                          ? "Quota not checked yet — press Test."
                          : "Run login or import auth.json into this slot."}
                  </Text>
                </View>
              </View>
            );
          })}
        </View>
      )}

      {mode ? (
        <View
          testID={`factory-account-form-${mode}`}
          style={{
            borderWidth: 1,
            borderColor: theme.colors.border,
            borderRadius: RADIUS.md,
            backgroundColor: theme.colors.surface0,
            padding: SPACING[2.5],
            gap: SPACING[2],
          }}
        >
          <Text style={text(theme, "label")}>
            {mode === "import" ? "Import from current ~/.codex" : "Login new Codex account"}
          </Text>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: SPACING[2] }}>
            <View
              style={{
                flex: 1,
                minWidth: 140,
                minHeight: CONTROL_SM,
                justifyContent: "center",
                borderWidth: 1,
                borderColor: theme.colors.border,
                borderRadius: RADIUS.md,
                backgroundColor: theme.colors.surface1,
              }}
            >
              <TextInput
                testID={`factory-account-${mode}-id`}
                placeholder="Slot id (e.g. anh, tuan1)"
                placeholderTextColor={theme.colors.foregroundMuted}
                value={slotId}
                onChangeText={setSlotId}
                autoCapitalize="none"
                style={{ paddingHorizontal: SPACING[2], paddingVertical: 4, color: theme.colors.foreground, fontSize: 12, fontFamily: MONO_FONT }}
              />
            </View>
            <View
              style={{
                flex: 1,
                minWidth: 140,
                minHeight: CONTROL_SM,
                justifyContent: "center",
                borderWidth: 1,
                borderColor: theme.colors.border,
                borderRadius: RADIUS.md,
                backgroundColor: theme.colors.surface1,
              }}
            >
              <TextInput
                testID={`factory-account-${mode}-label`}
                placeholder="Display label (optional)"
                placeholderTextColor={theme.colors.foregroundMuted}
                value={slotLabel}
                onChangeText={setSlotLabel}
                style={{ paddingHorizontal: SPACING[2], paddingVertical: 4, color: theme.colors.foreground, fontSize: 12 }}
              />
            </View>
          </View>
          <View style={{ flexDirection: "row", gap: SPACING[1.5], flexWrap: "wrap" }}>
            <Btn
              testID={`factory-account-${mode}-submit`}
              theme={theme}
              small
              solid
              label={mode === "import" ? "Import" : "Start login"}
              disabled={!canSubmit}
              onPress={() => { void submitForm(); }}
            />
            <Btn
              testID={`factory-account-${mode}-cancel`}
              theme={theme}
              small
              variant="ghost"
              label="Cancel"
              disabled={actions.busy}
              onPress={() => {
                setMode(null);
                setSlotId("");
                setSlotLabel("");
              }}
            />
          </View>
        </View>
      ) : (
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: SPACING[2] }}>
          <Btn
            testID="factory-account-import-open"
            theme={theme}
            small
            label="+ Import from current ~/.codex"
            disabled={actions.busy}
            onPress={() => {
              setNotice(null);
              setMode("import");
            }}
          />
          <Btn
            testID="factory-account-login-open"
            theme={theme}
            small
            label="+ Login new Codex account"
            disabled={actions.busy}
            onPress={() => {
              setNotice(null);
              setMode("login");
            }}
          />
        </View>
      )}
    </View>
  );
}
