/**
 * Dedicated Private Vault tab and sync bar (v0.0.22, ADR 0014 §1–§5; moved to
 * its own fifth tab in v0.0.35, ADR 0025):
 * Renders inside the `Vault` tab (`tab === "vault"`) and on the Settings screen
 * with a 3-state guided flow:
 * 1. `!vault.configured && !vault.ghAuthenticated`: guided 2-step `gh auth login --web -p https` banner.
 * 2. `!vault.configured && vault.ghAuthenticated`: `@<ghUser>` greeting + `<ghUser>/factory-vault` + 1-click `Enable & Sync Vault`.
 * 3. `vault.configured`: `Vault: <repo>` + readiness pills + `Sync Vault` + `+ Import Key` & `⚙` drawers.
 */
import type { PluginTheme } from "@getpaseo/plugin";
import { Icon, TextInput } from "@getpaseo/plugin/client/ui";
import { useEffect, useState } from "react";
import { Text, View } from "react-native";

import type { VaultAppSummaryView, VaultProjectInspectView, VaultStatusView } from "../../shared/view.ts";
import { Btn, Card, Pill } from "../kit/pill.tsx";
import { CONTROL_SM, MONO_FONT, RADIUS, SPACING, text, tint } from "../kit/theme.ts";
import { historyFeedback } from "./vault-feedback.ts";

export type VaultActName = "Vault Sync" | "Vault Import" | "Vault Configure" | "Vault Hydrate" | "Vault Save";

const VAULT_ACT_NAMES: ReadonlySet<string> = new Set<VaultActName>([
  "Vault Sync",
  "Vault Import",
  "Vault Configure",
  "Vault Hydrate",
  "Vault Save",
]);

export function isVaultActName(name: string): name is VaultActName {
  return VAULT_ACT_NAMES.has(name);
}

export interface VaultNote {
  text: string;
  tone: "statusSuccess" | "statusWarning" | "statusDanger";
}

export interface VaultSyncInput {
  repo?: string;
  branch?: string;
  passphrase?: string;
}

export interface VaultImportInput {
  ascKeyPath?: string;
  ascKeyId?: string;
  ascIssuer?: string;
  teamId?: string;
  gplayKeyPath?: string;
  eyeConfigPath?: string;
  appKey?: string;
  keystorePath?: string;
  storePass?: string;
  googleServicesJsonPath?: string;
  googleServiceInfoPlistPath?: string;
  envLocalPath?: string;
  storeDefaultsPath?: string;
  syncAfterImport?: boolean;
}

export interface VaultFocusRequest {
  sequence: number;
  appKey?: string;
  projectRoot?: string;
  openImport?: boolean;
}

export function readAgo(seconds: number): string {
  if (seconds < 5) return "now";
  if (seconds < 60) return `${seconds}s ago`;
  if (seconds < 3600) return `${Math.round(seconds / 60)}m ago`;
  return `${Math.round(seconds / 3600)}h ago`;
}

function VaultField({
  theme,
  label,
  value,
  onChange,
  placeholder,
  secure = false,
}: {
  theme: PluginTheme;
  label: string;
  value: string;
  onChange: (value: string) => void;
  placeholder: string;
  secure?: boolean;
}) {
  return (
    <View style={{ flexBasis: 200, flexGrow: 1, gap: SPACING[0.5] }}>
      <Text style={text(theme, "label")}>{label}</Text>
      <View
        style={{
          minHeight: CONTROL_SM,
          justifyContent: "center",
          borderWidth: 1,
          borderColor: theme.colors.border,
          borderRadius: RADIUS.md,
          backgroundColor: theme.colors.surface0,
        }}
      >
        <TextInput
          value={value}
          onChangeText={onChange}
          placeholder={placeholder}
          placeholderTextColor={theme.colors.foregroundMuted}
          secureTextEntry={secure}
          style={{ paddingHorizontal: SPACING[2], paddingVertical: 4, color: theme.colors.foreground, fontSize: 12, fontFamily: MONO_FONT }}
        />
      </View>
    </View>
  );
}

export interface VaultSyncBarProps {
  theme: PluginTheme;
  vault: VaultStatusView;
  busy: boolean;
  busyAct: string | null;
  vaultNote: VaultNote | null;
  focusRequest?: VaultFocusRequest | null;
  onInspectProjects?: () => Promise<VaultProjectInspectView[]>;
  onVaultSync: (input?: VaultSyncInput) => void;
  onVaultImport: (input: VaultImportInput) => void;
  onVaultConfigure: (input: { repo: string; branch: string; passphrase?: string }) => void;
  onVaultHydrate: (repo?: string, ref?: string) => void;
  onRefresh: () => void;
}

function VaultAppsInventory({ theme, apps }: { theme: PluginTheme; apps: readonly VaultAppSummaryView[] }) {
  if (apps.length === 0) return null;
  return (
    <View
      testID="vault-apps-list"
      style={{
        borderTopWidth: 1,
        borderTopColor: theme.colors.border,
        paddingTop: SPACING[2],
        gap: SPACING[1.5],
      }}
    >
      <Text style={text(theme, "label")}>Apps in Vault</Text>
      <View style={{ gap: SPACING[1] }}>
        {apps.map((app) => {
          const items: ReadonlyArray<{ label: string; present: boolean }> = [
            { label: "Keystore", present: app.keystore },
            { label: "Signing", present: app.signing },
            { label: "Firebase Android", present: app.googleServices },
            { label: "Firebase iOS", present: app.googleServiceInfoPlist },
            { label: ".env.local", present: app.envLocal },
          ];
          const identity = [app.packageName, app.bundleId].filter((v): v is string => typeof v === "string" && v !== "").join(" · ");
          return (
            <View
              key={app.appKey}
              testID={`vault-app-row-${app.appKey}`}
              style={{
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "space-between",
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
              <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: SPACING[1.5] }}>
                <Text style={text(theme, "code")}>{app.appKey}</Text>
                {identity !== "" ? <Text style={text(theme, "meta")}>{identity}</Text> : null}
              </View>
              <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: SPACING[1] }}>
                {items.map((item) => (
                  <Pill
                    key={item.label}
                    theme={theme}
                    label={`${item.label} ${item.present ? "✓" : "—"}`}
                    tone={item.present ? "statusSuccess" : "foregroundMuted"}
                    lit={item.present}
                  />
                ))}
              </View>
            </View>
          );
        })}
      </View>
    </View>
  );
}

export function VaultSyncBar({
  theme,
  vault,
  busy,
  busyAct,
  vaultNote,
  focusRequest = null,
  onInspectProjects,
  onVaultSync,
  onVaultImport,
  onVaultConfigure,
  onVaultHydrate,
  onRefresh,
}: VaultSyncBarProps) {
  const [importOpen, setImportOpen] = useState(focusRequest?.openImport === true);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [copied, setCopied] = useState(false);

  const [ascKeyPath, setAscKeyPath] = useState("");
  const [ascKeyId, setAscKeyId] = useState("");
  const [ascIssuer, setAscIssuer] = useState("");
  const [teamId, setTeamId] = useState("");
  const [gplayKeyPath, setGplayKeyPath] = useState("");
  const [eyeConfigPath, setEyeConfigPath] = useState("");
  const [appKey, setAppKey] = useState(focusRequest?.appKey ?? "");
  const [keystorePath, setKeystorePath] = useState("");
  const [storePass, setStorePass] = useState("");
  const [googleServicesJsonPath, setGoogleServicesJsonPath] = useState("");
  const [googleServiceInfoPlistPath, setGoogleServiceInfoPlistPath] = useState("");
  const [envLocalPath, setEnvLocalPath] = useState("");
  const [storeDefaultsPath, setStoreDefaultsPath] = useState("");

  const [inspectedProjects, setInspectedProjects] = useState<VaultProjectInspectView[]>([]);
  const [projectsLoading, setProjectsLoading] = useState(false);
  const [projectsLoaded, setProjectsLoaded] = useState(false);
  const [projectsError, setProjectsError] = useState<string | null>(null);
  const [selectedProjectSlug, setSelectedProjectSlug] = useState<string | null>(null);

  const [repo, setRepo] = useState(vault.repo ?? vault.suggestedRepo ?? "");
  const [branch, setBranch] = useState(vault.branch || "main");
  const [passphrase, setPassphrase] = useState("");

  const pickDefaultProjectSlug = (list: readonly VaultProjectInspectView[]): string | null => {
    if (list.length === 0) return null;
    if (focusRequest?.projectRoot !== undefined) {
      const byRoot = list.find((p) => p.projectRoot === focusRequest.projectRoot);
      if (byRoot !== undefined) return byRoot.projectSlug;
    }
    if (focusRequest?.appKey !== undefined) {
      const byApp = list.find((p) => p.appKey === focusRequest.appKey);
      if (byApp !== undefined) return byApp.projectSlug;
    }
    const withFiles = list.find(
      (p) =>
        p.keystorePath !== null ||
        p.googleServicesJsonPath !== null ||
        p.googleServiceInfoPlistPath !== null ||
        p.envLocalPath !== null,
    );
    return (withFiles ?? list[0]!).projectSlug;
  };

  const loadProjects = (): void => {
    if (onInspectProjects === undefined) return;
    setProjectsLoading(true);
    setProjectsError(null);
    void onInspectProjects()
      .then((list) => {
        setInspectedProjects(list);
        setProjectsLoaded(true);
        setSelectedProjectSlug((prev) =>
          prev !== null && list.some((p) => p.projectSlug === prev) ? prev : pickDefaultProjectSlug(list),
        );
      })
      .catch((err) => {
        setProjectsError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        setProjectsLoading(false);
      });
  };

  useEffect(() => {
    if (!focusRequest) return;
    if (focusRequest.appKey !== undefined && focusRequest.appKey.trim() !== "") {
      setAppKey(focusRequest.appKey.trim());
    }
    if (focusRequest.openImport === true) {
      setImportOpen(true);
      setSettingsOpen(false);
    }
    if (inspectedProjects.length > 0) {
      const preferred = pickDefaultProjectSlug(inspectedProjects);
      if (preferred !== null) setSelectedProjectSlug(preferred);
    }
  }, [focusRequest?.sequence]);

  useEffect(() => {
    if (importOpen && onInspectProjects !== undefined && !projectsLoaded && !projectsLoading) {
      loadProjects();
    }
  }, [importOpen, onInspectProjects, projectsLoaded, projectsLoading]);

  const loginCmd = "gh auth login --web -p https";
  const copyLoginCommand = (): void => {
    const clip = (globalThis as { navigator?: { clipboard?: { writeText?: (text: string) => Promise<void> } } }).navigator?.clipboard;
    if (clip?.writeText !== undefined) {
      void clip.writeText(loginCmd);
    }
    setCopied(true);
  };

  const syncing = busyAct === "Vault Sync";
  const importing = busyAct === "Vault Import";
  const suggestedRepo = vault.suggestedRepo ?? (vault.ghUser !== null ? `${vault.ghUser}/factory-vault` : "owner/factory-vault");
  const history = historyFeedback(vault.historyImports);
  const lastSyncStamp = vault.lastPushedAt ?? vault.lastHydratedAt;
  const syncAgeSeconds =
    lastSyncStamp !== null && !Number.isNaN(Date.parse(lastSyncStamp))
      ? Math.max(0, Math.round((Date.now() - Date.parse(lastSyncStamp)) / 1000))
      : null;
  const trimmedRepo = repo.trim();
  const trimmedBranch = branch.trim();
  const trimmedPassphrase = passphrase.trim();

  const pills: ReadonlyArray<{ label: string; lit: boolean }> = [
    { label: "ASC .p8", lit: vault.sharedSecrets.ascKey },
    { label: "GPlay JSON", lit: vault.sharedSecrets.gplayServiceAccount },
    { label: "Eye", lit: vault.sharedSecrets.eyeConfig },
    { label: "Lanes", lit: vault.configured },
    { label: `Apps: ${vault.hydratedApps.length}`, lit: vault.hydratedApps.length > 0 },
  ];

  return (
    <Card theme={theme} gap={SPACING[2]}>
      {!vault.configured && !vault.ghAuthenticated ? (
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: SPACING[2] }}>
          <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: SPACING[1.5], flexShrink: 1 }}>
            <Icon name="Shield" size={14} color={theme.colors.statusWarning} />
            <Text style={text(theme, "badge")}>PRIVATE VAULT</Text>
            <Pill theme={theme} label={vault.ghInstalled ? "GitHub Login Required" : "Install GitHub CLI (gh)"} tone="statusWarning" lit />
            <Text style={text(theme, "meta")}>Step 1: Run</Text>
            <Pill theme={theme} label={loginCmd} mono />
          </View>
          <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: SPACING[1.5] }}>
            <Btn theme={theme} small icon="Copy" label={copied ? "Copied!" : "Copy Command"} tone="foregroundMuted" onPress={copyLoginCommand} />
            <Btn theme={theme} small solid icon="RefreshCw" label="Check GitHub Login" tone="accent" disabled={busy} onPress={onRefresh} />
            <Btn
              theme={theme}
              small
              label="⚙"
              tone="foregroundMuted"
              onPress={() => {
                setSettingsOpen((v) => !v);
                setImportOpen(false);
              }}
            />
          </View>
        </View>
      ) : null}

      {!vault.configured && vault.ghAuthenticated ? (
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: SPACING[2] }}>
          <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: SPACING[1.5], flexShrink: 1 }}>
            <Icon name="Shield" size={14} color={theme.colors.accent} />
            <Text style={text(theme, "badge")}>PRIVATE VAULT</Text>
            <Pill theme={theme} label={`@${vault.ghUser ?? "github"}`} tone="statusSuccess" lit mono />
            <Text style={text(theme, "meta")}>Ready to provision private vault</Text>
            <Pill theme={theme} label={suggestedRepo} mono />
          </View>
          <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: SPACING[1.5] }}>
            <Btn
              theme={theme}
              small
              solid
              icon="RefreshCw"
              label={syncing ? "Setting up & Syncing…" : "Enable & Sync Vault"}
              tone="accent"
              disabled={busy}
              onPress={() => onVaultSync({ repo: suggestedRepo })}
            />
            <Btn
              theme={theme}
              small
              label="+ Import Key"
              tone="foregroundMuted"
              disabled={busy}
              onPress={() => {
                setImportOpen((v) => !v);
                setSettingsOpen(false);
              }}
            />
            <Btn
              theme={theme}
              small
              label="⚙"
              tone="foregroundMuted"
              onPress={() => {
                setSettingsOpen((v) => !v);
                setImportOpen(false);
              }}
            />
          </View>
        </View>
      ) : null}

      {vault.configured ? (
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: SPACING[2] }}>
          <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: SPACING[1.5], flexShrink: 1 }}>
            <Icon name="Shield" size={14} color={theme.colors.statusSuccess} />
            <Text style={text(theme, "badge")}>{`Vault: ${vault.repo ?? "—"}`}</Text>
            {pills.map((pill) => (
              <Pill key={pill.label} theme={theme} label={pill.label} tone={pill.lit ? "statusSuccess" : "foregroundMuted"} lit={pill.lit} />
            ))}
            {vault.hasPassphrase ? <Pill theme={theme} label="Passphrase" tone="accent" lit /> : null}
            <Text style={text(theme, "meta")}>
              {syncAgeSeconds !== null
                ? `transported ${readAgo(syncAgeSeconds)}`
                : lastSyncStamp !== null
                  ? `transported ${lastSyncStamp.slice(0, 19).replace("T", " ")}`
                  : "no transport yet"}
            </Text>
          </View>
          <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: SPACING[1.5] }}>
            <Btn
              theme={theme}
              small
              solid
              icon="RefreshCw"
              label={syncing ? "Syncing Vault…" : "Sync Vault"}
              tone="accent"
              disabled={busy}
              onPress={() => onVaultSync({})}
            />
            <Btn
              theme={theme}
              small
              label="+ Import Key"
              tone="foregroundMuted"
              disabled={busy}
              onPress={() => {
                setImportOpen((v) => !v);
                setSettingsOpen(false);
              }}
            />
            <Btn
              theme={theme}
              small
              label="⚙"
              tone="foregroundMuted"
              onPress={() => {
                setSettingsOpen((v) => !v);
                setImportOpen(false);
              }}
            />
          </View>
        </View>
      ) : null}

      {history !== null ? <Text style={text(theme, "label", history.tone)}>{history.text}</Text> : null}

      {vaultNote !== null ? (
        <View
          style={{
            borderWidth: 1,
            borderColor: tint(theme.colors[vaultNote.tone], "66"),
            borderRadius: RADIUS.md,
            backgroundColor: tint(theme.colors[vaultNote.tone], "12"),
            paddingHorizontal: SPACING[2.5],
            paddingVertical: SPACING[1.5],
          }}
        >
          <Text style={text(theme, "label", vaultNote.tone)}>{vaultNote.text}</Text>
        </View>
      ) : null}

      {vault.error !== null ? (
        <View
          style={{
            borderWidth: 1,
            borderColor: tint(theme.colors.statusDanger, "66"),
            borderRadius: RADIUS.md,
            backgroundColor: tint(theme.colors.statusDanger, "12"),
            paddingHorizontal: SPACING[2.5],
            paddingVertical: SPACING[1.5],
          }}
        >
          <Text style={text(theme, "label", "statusDanger")}>{vault.error}</Text>
        </View>
      ) : null}

      {(vault.apps ?? []).length > 0 ? <VaultAppsInventory theme={theme} apps={vault.apps ?? []} /> : null}

      {importOpen ? (() => {
        const selectedProject =
          inspectedProjects.find((p) => p.projectSlug === selectedProjectSlug) ?? inspectedProjects[0] ?? null;
        const hasDetectedProjectFiles =
          selectedProject !== null &&
          (selectedProject.keystorePath !== null ||
            selectedProject.googleServicesJsonPath !== null ||
            selectedProject.googleServiceInfoPlistPath !== null ||
            selectedProject.envLocalPath !== null);
        return (
        <View
          style={{
            borderTopWidth: 1,
            borderTopColor: theme.colors.border,
            paddingTop: SPACING[2],
            gap: SPACING[2.5],
          }}
        >
          {onInspectProjects !== undefined ? (
            <View
              testID="vault-import-from-project"
              style={{
                borderWidth: 1,
                borderColor: theme.colors.border,
                borderRadius: RADIUS.md,
                backgroundColor: theme.colors.surface0,
                padding: SPACING[2.5],
                gap: SPACING[2],
              }}
            >
              <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: SPACING[1.5] }}>
                <Text style={text(theme, "label")}>Import from Registered Project (auto-detect)</Text>
                <Btn
                  theme={theme}
                  small
                  icon="RefreshCw"
                  label={projectsLoading ? "Scanning…" : "Rescan Projects"}
                  tone="foregroundMuted"
                  disabled={busy || projectsLoading}
                  onPress={loadProjects}
                />
              </View>
              {projectsError !== null ? <Text style={text(theme, "meta", "statusDanger")}>{projectsError}</Text> : null}
              {inspectedProjects.length === 0 ? (
                <Text style={text(theme, "meta")}>
                  {projectsLoading ? "Scanning registered Projects…" : "No registered Projects found on this machine."}
                </Text>
              ) : (
                <>
                  <View style={{ flexDirection: "row", flexWrap: "wrap", gap: SPACING[1.5] }}>
                    {inspectedProjects.map((proj) => {
                      const active = selectedProject?.projectSlug === proj.projectSlug;
                      return (
                        <Btn
                          key={proj.projectSlug}
                          theme={theme}
                          small
                          solid={active}
                          tone={active ? "accent" : "foregroundMuted"}
                          testID={`vault-project-pick-${proj.projectSlug}`}
                          label={proj.appKey}
                          onPress={() => {
                            setSelectedProjectSlug(proj.projectSlug);
                            setAppKey(proj.appKey);
                          }}
                        />
                      );
                    })}
                  </View>
                  {selectedProject !== null ? (
                    <View testID="vault-project-preview" style={{ gap: SPACING[1.5] }}>
                      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: SPACING[1] }}>
                        <Pill
                          theme={theme}
                          label={
                            selectedProject.keystorePath !== null
                              ? `release.keystore${selectedProject.hasKeystorePassword ? " + password" : ""}${selectedProject.inVault.keystore ? " (in Vault)" : " (new)"}`
                              : "release.keystore · not found"
                          }
                          tone={selectedProject.keystorePath !== null ? "statusSuccess" : "foregroundMuted"}
                          lit={selectedProject.keystorePath !== null}
                        />
                        <Pill
                          theme={theme}
                          label={
                            selectedProject.googleServicesJsonPath !== null
                              ? `google-services.json${selectedProject.inVault.googleServices ? " (in Vault)" : " (new)"}`
                              : "google-services.json · —"
                          }
                          tone={selectedProject.googleServicesJsonPath !== null ? "statusSuccess" : "foregroundMuted"}
                          lit={selectedProject.googleServicesJsonPath !== null}
                        />
                        <Pill
                          theme={theme}
                          label={
                            selectedProject.googleServiceInfoPlistPath !== null
                              ? `GoogleService-Info.plist${selectedProject.inVault.googleServiceInfoPlist ? " (in Vault)" : " (new)"}`
                              : "GoogleService-Info.plist · —"
                          }
                          tone={selectedProject.googleServiceInfoPlistPath !== null ? "statusSuccess" : "foregroundMuted"}
                          lit={selectedProject.googleServiceInfoPlistPath !== null}
                        />
                        <Pill
                          theme={theme}
                          label={
                            selectedProject.envLocalPath !== null
                              ? `.env.local${selectedProject.inVault.envLocal ? " (in Vault)" : " (new)"}`
                              : ".env.local · —"
                          }
                          tone={selectedProject.envLocalPath !== null ? "statusSuccess" : "foregroundMuted"}
                          lit={selectedProject.envLocalPath !== null}
                        />
                      </View>
                      <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: SPACING[1.5] }}>
                        <Btn
                          theme={theme}
                          small
                          solid
                          tone="accent"
                          testID="vault-import-project-submit"
                          label={importing ? "Importing & Syncing…" : `Import & Sync ${selectedProject.appKey}`}
                          disabled={busy || !hasDetectedProjectFiles}
                          onPress={() =>
                            onVaultImport({
                              appKey: selectedProject.appKey,
                              ...(selectedProject.keystorePath !== null ? { keystorePath: selectedProject.keystorePath } : {}),
                              ...(selectedProject.googleServicesJsonPath !== null ? { googleServicesJsonPath: selectedProject.googleServicesJsonPath } : {}),
                              ...(selectedProject.googleServiceInfoPlistPath !== null ? { googleServiceInfoPlistPath: selectedProject.googleServiceInfoPlistPath } : {}),
                              ...(selectedProject.envLocalPath !== null ? { envLocalPath: selectedProject.envLocalPath } : {}),
                              syncAfterImport: true,
                            })
                          }
                        />
                        {!hasDetectedProjectFiles ? (
                          <Text style={text(theme, "meta")}>No secret files found in this checkout yet (Day-0 creates keystores automatically).</Text>
                        ) : null}
                      </View>
                    </View>
                  ) : null}
                </>
              )}
            </View>
          ) : null}

          <Text style={text(theme, "label")}>Manual path import (`0o600` under `vault-runtime/secrets/`)</Text>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: SPACING[2] }}>
            <VaultField theme={theme} label="ASC .p8 Key Path (ascKeyPath)" value={ascKeyPath} onChange={setAscKeyPath} placeholder="~/Downloads/AuthKey_ABC123.p8" />
            <VaultField theme={theme} label="ASC Key ID (ascKeyId)" value={ascKeyId} onChange={setAscKeyId} placeholder="ABC123DEFG" />
            <VaultField theme={theme} label="ASC Issuer ID (ascIssuer)" value={ascIssuer} onChange={setAscIssuer} placeholder="00000000-0000-0000-0000-000000000000" />
            <VaultField theme={theme} label="Apple Team ID (teamId)" value={teamId} onChange={setTeamId} placeholder="TEAM123456" />
            <VaultField theme={theme} label="Google Play JSON Path (gplayKeyPath)" value={gplayKeyPath} onChange={setGplayKeyPath} placeholder="~/Downloads/service-account.json" />
            <VaultField theme={theme} label="Eye Config Path (eyeConfigPath)" value={eyeConfigPath} onChange={setEyeConfigPath} placeholder="~/.paseo-factory/plugin-state/paseo-factory/eye.json" />
            <VaultField theme={theme} label="App Key (appKey)" value={appKey} onChange={setAppKey} placeholder="patigame" />
            <VaultField theme={theme} label="Android Keystore Path (keystorePath)" value={keystorePath} onChange={setKeystorePath} placeholder="~/keys/release.keystore" />
            <VaultField theme={theme} label="Keystore Password (storePass)" value={storePass} onChange={setStorePass} placeholder="optional — auto-read from keystore.properties" secure />
            <VaultField theme={theme} label="Google Services JSON Path (googleServicesJsonPath)" value={googleServicesJsonPath} onChange={setGoogleServicesJsonPath} placeholder="~/app/android/app/google-services.json" />
            <VaultField theme={theme} label="GoogleService-Info.plist Path" value={googleServiceInfoPlistPath} onChange={setGoogleServiceInfoPlistPath} placeholder="~/app/ios/GoogleService-Info.plist" />
            <VaultField theme={theme} label=".env.local Path (envLocalPath)" value={envLocalPath} onChange={setEnvLocalPath} placeholder="~/app/.env.local" />
            <VaultField theme={theme} label="Store Defaults JSON Path (storeDefaultsPath)" value={storeDefaultsPath} onChange={setStoreDefaultsPath} placeholder="~/store-defaults.json" />
          </View>
          <View style={{ flexDirection: "row", alignItems: "center", gap: SPACING[1.5] }}>
            <Btn
              theme={theme}
              small
              solid
              label={importing ? "Importing & Syncing…" : "Import & Sync"}
              tone="accent"
              disabled={busy}
              onPress={() =>
                onVaultImport({
                  ...(ascKeyPath.trim() === "" ? {} : { ascKeyPath: ascKeyPath.trim() }),
                  ...(ascKeyId.trim() === "" ? {} : { ascKeyId: ascKeyId.trim() }),
                  ...(ascIssuer.trim() === "" ? {} : { ascIssuer: ascIssuer.trim() }),
                  ...(teamId.trim() === "" ? {} : { teamId: teamId.trim() }),
                  ...(gplayKeyPath.trim() === "" ? {} : { gplayKeyPath: gplayKeyPath.trim() }),
                  ...(eyeConfigPath.trim() === "" ? {} : { eyeConfigPath: eyeConfigPath.trim() }),
                  ...(appKey.trim() === "" ? {} : { appKey: appKey.trim() }),
                  ...(keystorePath.trim() === "" ? {} : { keystorePath: keystorePath.trim() }),
                  ...(storePass.trim() === "" ? {} : { storePass: storePass.trim() }),
                  ...(googleServicesJsonPath.trim() === "" ? {} : { googleServicesJsonPath: googleServicesJsonPath.trim() }),
                  ...(googleServiceInfoPlistPath.trim() === "" ? {} : { googleServiceInfoPlistPath: googleServiceInfoPlistPath.trim() }),
                  ...(envLocalPath.trim() === "" ? {} : { envLocalPath: envLocalPath.trim() }),
                  ...(storeDefaultsPath.trim() === "" ? {} : { storeDefaultsPath: storeDefaultsPath.trim() }),
                  syncAfterImport: true,
                })
              }
            />
            <Btn theme={theme} small label="Close" tone="foregroundMuted" onPress={() => setImportOpen(false)} />
          </View>
        </View>
        );
      })() : null}

      {settingsOpen ? (
        <View
          style={{
            borderTopWidth: 1,
            borderTopColor: theme.colors.border,
            paddingTop: SPACING[2],
            gap: SPACING[2],
          }}
        >
          <Text style={text(theme, "label")}>
            Advanced Vault Settings (`node: {vault.nodeId}` · `checkout: {vault.cloneExists ? "cached" : "none"}`)
          </Text>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: SPACING[2] }}>
            <VaultField theme={theme} label="Repository" value={repo} onChange={setRepo} placeholder={suggestedRepo} />
            <VaultField theme={theme} label="Branch" value={branch} onChange={setBranch} placeholder="main" />
            <VaultField
              theme={theme}
              label="Passphrase (optional)"
              value={passphrase}
              onChange={setPassphrase}
              placeholder={vault.hasPassphrase ? "set — leave blank to keep" : "optional — zero-passphrase default"}
              secure
            />
          </View>
          <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: SPACING[1.5] }}>
            <Btn
              theme={theme}
              small
              solid
              label="Save Config"
              disabled={busy || trimmedRepo === ""}
              onPress={() =>
                onVaultConfigure({
                  repo: trimmedRepo,
                  branch: trimmedBranch === "" ? "main" : trimmedBranch,
                  ...(trimmedPassphrase === "" ? {} : { passphrase: trimmedPassphrase }),
                })
              }
            />
            <Btn
              theme={theme}
              small
              label="Direct Hydrate (gh api)"
              disabled={busy}
              onPress={() => onVaultHydrate(trimmedRepo === "" ? undefined : trimmedRepo, trimmedBranch === "" ? undefined : trimmedBranch)}
            />
            <Btn theme={theme} small label="Close" tone="foregroundMuted" onPress={() => setSettingsOpen(false)} />
          </View>
        </View>
      ) : null}
    </Card>
  );
}

/** Dedicated fifth tab view (`Vault`) on the Factory surface and Settings screen (v0.0.35, ADR 0025). */
export function VaultPane(props: VaultSyncBarProps) {
  return (
    <View style={{ gap: SPACING[3] }}>
      <VaultSyncBar {...props} />
    </View>
  );
}
