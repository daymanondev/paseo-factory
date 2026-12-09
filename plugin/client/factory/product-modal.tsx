/**
 * Desktop-only `Create Product` / `Manage Product` modal (ADR 0085, UI Wave B).
 *
 * Uses React Native primitives only (`@getpaseo/plugin/client/ui`, `react-native`)
 * and function components only — zero DOM tags, zero `class` syntax (Hermes).
 * Mobile (`ios` / `android`) returns `null` so Overview stays strictly read-only.
 */
import type { PluginTheme } from "@getpaseo/plugin";
import { Modal, TextInput } from "@getpaseo/plugin/client/ui";
import { useEffect, useMemo, useRef, useState } from "react";
import { Platform, Pressable, Text, View } from "react-native";
import type { OverviewProjectEntry, ProductSummaryView } from "../../shared/view.ts";
import { AlertRow, Btn, ChoiceChip, Pill, ToneBadge } from "../kit/pill.tsx";
import { CONTROL_H, MONO_FONT, RADIUS, SPACING, factoryPalette, hoveredOf, text, tint } from "../kit/theme.ts";

export interface ProductCreateMemberInput {
  project: string;
  role?: string;
  dependsOn?: string[];
  contractPaths?: string[];
}

export interface ProductCreateInput {
  slug?: string;
  name: string;
  primaryProject: string;
  members: ProductCreateMemberInput[];
}

export interface ProductAddMemberInput {
  product: string;
  project: string;
  role?: string;
  dependsOn?: string[];
  contractPaths?: string[];
}

export interface ProductRemoveMemberInput {
  product: string;
  project: string;
}

export interface ProductSetMemberContractInput {
  product: string;
  project: string;
  role?: string;
  dependsOn?: string[];
  contractPaths?: string[];
  contractPolicy?: "read-only";
}

export interface ProductSetPrimaryInput {
  product: string;
  project: string;
}

export interface ProductDeleteInput {
  product: string;
}

export type ProductMutationReply =
  | {
      ok: true;
      product: ProductSummaryView;
      summary: string;
      supervisorNeedsHandoff?: boolean;
      refreshedSeats?: string[];
      dissolved?: boolean;
    }
  | { ok: false; code: string; error: string };

export type ProductDeleteReply =
  | { ok: true; summary: string }
  | { ok: false; code: string; error: string };

export interface ProductModalSuccessInfo {
  summary: string;
  supervisorNeedsHandoff?: boolean;
  product?: ProductSummaryView;
  dissolved?: boolean;
}

export interface ProductModalProps {
  theme: PluginTheme;
  open: boolean;
  mode: "create" | "manage";
  product: ProductSummaryView | null;
  projects: readonly OverviewProjectEntry[];
  onClose: () => void;
  onMutated?: (info: ProductModalSuccessInfo) => void;
  onCreateProduct: (input: ProductCreateInput) => Promise<ProductMutationReply>;
  onAddMember: (input: ProductAddMemberInput) => Promise<ProductMutationReply>;
  onRemoveMember: (input: ProductRemoveMemberInput) => Promise<ProductMutationReply>;
  onSetMemberContract: (input: ProductSetMemberContractInput) => Promise<ProductMutationReply>;
  onSetPrimary: (input: ProductSetPrimaryInput) => Promise<ProductMutationReply>;
  onDeleteProduct: (input: ProductDeleteInput) => Promise<ProductDeleteReply>;
}

interface MemberDraft {
  role: string;
  dependsOnText: string;
  contractPathsText: string;
}

interface CandidateProjectItem {
  slug: string;
  name: string;
  root: string;
  otherProductName: string | null;
}

export function deriveProductSlug(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^[-_]+|[-_]+$/g, "")
    .slice(0, 64);
}

export function parseCommaList(raw: string): string[] {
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

export function parseContractPathsInput(raw: string): string[] {
  return parseCommaList(raw);
}

function sameStringArray(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function orderAddedMembers(
  addedSlugs: readonly string[],
  drafts: Record<string, MemberDraft>,
): string[] {
  const addedSet = new Set(addedSlugs);
  const visited = new Set<string>();
  const visiting = new Set<string>();
  const ordered: string[] = [];

  const visit = (slug: string): void => {
    if (visited.has(slug) || visiting.has(slug)) return;
    visiting.add(slug);
    const deps = parseCommaList(drafts[slug]?.dependsOnText ?? "");
    for (const dep of deps) {
      if (addedSet.has(dep) && !visited.has(dep)) visit(dep);
    }
    visiting.delete(slug);
    visited.add(slug);
    ordered.push(slug);
  };

  for (const slug of addedSlugs) visit(slug);
  return ordered;
}

function errorMessageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function buildInitialMemberDrafts(product: ProductSummaryView | null): Record<string, MemberDraft> {
  const next: Record<string, MemberDraft> = {};
  if (product !== null) {
    for (const member of product.members) {
      next[member.slug] = {
        role: member.role ?? "",
        dependsOnText: member.dependsOn.join(", "),
        contractPathsText: member.contractPaths.join(", "),
      };
    }
  }
  return next;
}

export function ProductModal({
  theme,
  open,
  mode,
  product,
  projects,
  onClose,
  onMutated,
  onCreateProduct,
  onAddMember,
  onRemoveMember,
  onSetMemberContract,
  onSetPrimary,
  onDeleteProduct,
}: ProductModalProps) {
  const isMobile = Platform.OS === "ios" || Platform.OS === "android";
  const palette = factoryPalette(theme);
  const mountedRef = useRef(true);
  const inFlightRef = useRef(false);

  const [createdProduct, setCreatedProduct] = useState<ProductSummaryView | null>(null);
  const effectiveProduct = createdProduct ?? product;
  const effectiveMode: "create" | "manage" = effectiveProduct !== null && mode === "manage"
    ? "manage"
    : createdProduct !== null
      ? "manage"
      : mode;

  const [name, setName] = useState(effectiveProduct?.name ?? "");
  const [slug, setSlug] = useState(effectiveProduct?.slug ?? "");
  const [selectedSlugs, setSelectedSlugs] = useState<string[]>(
    effectiveProduct ? effectiveProduct.members.map((m) => m.slug) : [],
  );
  const [primaryProject, setPrimaryProject] = useState<string>(effectiveProduct?.primaryProject ?? "");
  const [memberDrafts, setMemberDrafts] = useState<Record<string, MemberDraft>>(() =>
    buildInitialMemberDrafts(effectiveProduct),
  );
  const [busyAction, setBusyAction] = useState<"submit" | "delete" | null>(null);
  const [errorBanner, setErrorBanner] = useState<{ code: string; error: string } | null>(null);
  const [handoffNotice, setHandoffNotice] = useState(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const prevKeyRef = useRef<string>("");
  const sessionKey = open ? `${mode}:${product?.slug ?? "__new__"}` : "__closed__";
  useEffect(() => {
    if (prevKeyRef.current === sessionKey) return;
    prevKeyRef.current = sessionKey;
    if (!open) return;
    setCreatedProduct(null);
    setName(product?.name ?? "");
    setSlug(product?.slug ?? "");
    setSelectedSlugs(product ? product.members.map((m) => m.slug) : []);
    setPrimaryProject(product?.primaryProject ?? "");
    setMemberDrafts(buildInitialMemberDrafts(product));
    setBusyAction(null);
    setErrorBanner(null);
    setHandoffNotice(false);
  }, [open, sessionKey, product]);

  const candidates = useMemo<CandidateProjectItem[]>(() => {
    const bySlug = new Map<string, CandidateProjectItem>();
    for (const p of projects) {
      const otherProductName =
        p.productSlug && p.productSlug !== effectiveProduct?.slug
          ? (p.productName ?? p.productSlug)
          : null;
      bySlug.set(p.slug, {
        slug: p.slug,
        name: p.name,
        root: p.root,
        otherProductName,
      });
    }
    if (effectiveProduct !== null) {
      for (const m of effectiveProduct.members) {
        if (!bySlug.has(m.slug)) {
          bySlug.set(m.slug, {
            slug: m.slug,
            name: m.name,
            root: m.root,
            otherProductName: null,
          });
        }
      }
    }
    return [...bySlug.values()];
  }, [projects, effectiveProduct]);

  const candidateMap = useMemo(
    () => new Map(candidates.map((c) => [c.slug, c])),
    [candidates],
  );

  if (isMobile || !open) return null;

  const busy = busyAction !== null;
  const derivedSlug = deriveProductSlug(name);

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

  const getDraft = (memberSlug: string): MemberDraft =>
    memberDrafts[memberSlug] ?? { role: "", dependsOnText: "", contractPathsText: "" };

  const updateDraft = (memberSlug: string, patch: Partial<MemberDraft>): void => {
    setMemberDrafts((prev) => ({
      ...prev,
      [memberSlug]: {
        ...(prev[memberSlug] ?? { role: "", dependsOnText: "", contractPathsText: "" }),
        ...patch,
      },
    }));
  };

  const toggleMember = (memberSlug: string): void => {
    if (busy) return;
    setErrorBanner(null);
    if (selectedSlugs.includes(memberSlug)) {
      const remaining = selectedSlugs.filter((s) => s !== memberSlug);
      setSelectedSlugs(remaining);
      if (primaryProject === memberSlug) {
        setPrimaryProject(remaining[0] ?? "");
      }
      setMemberDrafts((prev) => {
        const next: Record<string, MemberDraft> = { ...prev };
        for (const otherSlug of remaining) {
          const d = next[otherSlug];
          if (!d) continue;
          const filtered = parseCommaList(d.dependsOnText).filter((dep) => dep !== memberSlug);
          next[otherSlug] = { ...d, dependsOnText: filtered.join(", ") };
        }
        return next;
      });
    } else {
      const nextSelected = [...selectedSlugs, memberSlug];
      setSelectedSlugs(nextSelected);
      if (!primaryProject || !nextSelected.includes(primaryProject)) {
        setPrimaryProject(memberSlug);
      }
      setMemberDrafts((prev) => {
        if (prev[memberSlug]) return prev;
        const existingMember = effectiveProduct?.members.find((m) => m.slug === memberSlug);
        return {
          ...prev,
          [memberSlug]: {
            role: existingMember?.role ?? "",
            dependsOnText: existingMember ? existingMember.dependsOn.join(", ") : "",
            contractPathsText: existingMember ? existingMember.contractPaths.join(", ") : "",
          },
        };
      });
    }
  };

  const selectPrimary = (memberSlug: string): void => {
    if (busy) return;
    setErrorBanner(null);
    if (!selectedSlugs.includes(memberSlug)) {
      setSelectedSlugs((prev) => [...prev, memberSlug]);
    }
    setPrimaryProject(memberSlug);
  };

  const handleCreateSubmit = async (): Promise<void> => {
    const trimmedName = name.trim();
    if (trimmedName === "") {
      setErrorBanner({ code: "invalid-product", error: "Product name is required." });
      return;
    }
    if (selectedSlugs.length === 0) {
      setErrorBanner({ code: "invalid-product", error: "Select at least one member Project." });
      return;
    }
    if (!primaryProject || !selectedSlugs.includes(primaryProject)) {
      setErrorBanner({ code: "invalid-primary-project", error: "Choose a Primary Project from the selected members." });
      return;
    }

    const trimmedSlug = slug.trim();
    const members: ProductCreateMemberInput[] = selectedSlugs.map((memberSlug) => {
      const draft = getDraft(memberSlug);
      const role = draft.role.trim();
      const dependsOn = parseCommaList(draft.dependsOnText);
      const contractPaths = parseContractPathsInput(draft.contractPathsText);
      return {
        project: memberSlug,
        ...(role !== "" ? { role } : {}),
        ...(dependsOn.length > 0 ? { dependsOn } : {}),
        ...(contractPaths.length > 0 ? { contractPaths } : {}),
      };
    });

    inFlightRef.current = true;
    setBusyAction("submit");
    setErrorBanner(null);
    try {
      const reply = await onCreateProduct({
        ...(trimmedSlug !== "" ? { slug: trimmedSlug } : {}),
        name: trimmedName,
        primaryProject,
        members,
      });
      if (!mountedRef.current) return;
      if (!reply.ok) {
        setErrorBanner({ code: reply.code, error: reply.error });
        return;
      }
      onMutated?.({
        summary: reply.summary,
        ...(reply.supervisorNeedsHandoff !== undefined ? { supervisorNeedsHandoff: reply.supervisorNeedsHandoff } : {}),
        product: reply.product,
      });
      if (reply.supervisorNeedsHandoff === true) {
        setCreatedProduct(reply.product);
        setName(reply.product.name);
        setSlug(reply.product.slug);
        setSelectedSlugs(reply.product.members.map((m) => m.slug));
        setPrimaryProject(reply.product.primaryProject);
        setMemberDrafts(buildInitialMemberDrafts(reply.product));
        setHandoffNotice(true);
      } else {
        onClose();
      }
    } catch (err) {
      if (!mountedRef.current) return;
      setErrorBanner({ code: "request-failed", error: errorMessageOf(err) });
    } finally {
      inFlightRef.current = false;
      if (mountedRef.current) setBusyAction(null);
    }
  };

  const handleManageSubmit = async (): Promise<void> => {
    if (effectiveProduct === null) return;
    if (selectedSlugs.length === 0) {
      setErrorBanner({
        code: "invalid-product",
        error: "Select at least one member Project (or click Delete Product to remove this Product).",
      });
      return;
    }
    if (!primaryProject || !selectedSlugs.includes(primaryProject)) {
      setErrorBanner({
        code: "invalid-primary-project",
        error: "Choose a Primary Project from the selected members.",
      });
      return;
    }

    const origMap = new Map(effectiveProduct.members.map((m) => [m.slug, m]));
    const addedSlugs = orderAddedMembers(
      selectedSlugs.filter((s) => !origMap.has(s)),
      memberDrafts,
    );
    const removedSlugs = effectiveProduct.members
      .map((m) => m.slug)
      .filter((s) => !selectedSlugs.includes(s));
    const survivingSlugs = selectedSlugs.filter((s) => origMap.has(s));

    inFlightRef.current = true;
    setBusyAction("submit");
    setErrorBanner(null);

    let latestProduct = effectiveProduct;
    let lastSummary = "";
    let anyNeedsHandoff = false;
    let anyDissolved = false;
    let didMutate = false;

    const failStep = (code: string, error: string): void => {
      if (!mountedRef.current) return;
      if (didMutate) {
        setCreatedProduct(latestProduct);
        onMutated?.({
          summary: lastSummary,
          ...(anyNeedsHandoff ? { supervisorNeedsHandoff: true } : {}),
          product: latestProduct,
        });
      }
      setErrorBanner({ code, error });
    };

    try {
      // 1. Add new members first so primary / contract updates can reference them.
      for (const memberSlug of addedSlugs) {
        const draft = getDraft(memberSlug);
        const role = draft.role.trim();
        const dependsOn = parseCommaList(draft.dependsOnText);
        const contractPaths = parseContractPathsInput(draft.contractPathsText);
        const reply = await onAddMember({
          product: latestProduct.slug,
          project: memberSlug,
          ...(role !== "" ? { role } : {}),
          ...(dependsOn.length > 0 ? { dependsOn } : {}),
          ...(contractPaths.length > 0 ? { contractPaths } : {}),
        });
        if (!mountedRef.current) return;
        if (!reply.ok) {
          failStep(reply.code, reply.error);
          return;
        }
        didMutate = true;
        latestProduct = reply.product;
        lastSummary = reply.summary;
        if (reply.supervisorNeedsHandoff === true) anyNeedsHandoff = true;
      }

      // 2. Reassign Primary Project BEFORE removing any old primary member.
      if (primaryProject !== latestProduct.primaryProject) {
        const reply = await onSetPrimary({
          product: latestProduct.slug,
          project: primaryProject,
        });
        if (!mountedRef.current) return;
        if (!reply.ok) {
          failStep(reply.code, reply.error);
          return;
        }
        didMutate = true;
        latestProduct = reply.product;
        lastSummary = reply.summary;
        if (reply.supervisorNeedsHandoff === true) anyNeedsHandoff = true;
      }

      // 3. Remove deselected members.
      for (const memberSlug of removedSlugs) {
        const reply = await onRemoveMember({
          product: latestProduct.slug,
          project: memberSlug,
        });
        if (!mountedRef.current) return;
        if (!reply.ok) {
          failStep(reply.code, reply.error);
          return;
        }
        didMutate = true;
        latestProduct = reply.product;
        lastSummary = reply.summary;
        if (reply.supervisorNeedsHandoff === true) anyNeedsHandoff = true;
        if (reply.dissolved === true) anyDissolved = true;
      }

      // 4. Update contract/role/dependsOn for surviving existing members that changed.
      for (const memberSlug of survivingSlugs) {
        const orig = origMap.get(memberSlug);
        if (!orig) continue;
        const draft = getDraft(memberSlug);
        const nextRole = draft.role.trim();
        const origRole = (orig.role ?? "").trim();
        const nextDeps = parseCommaList(draft.dependsOnText);
        const nextPaths = parseContractPathsInput(draft.contractPathsText);

        const roleChanged = nextRole !== origRole;
        const depsChanged = !sameStringArray(nextDeps, orig.dependsOn);
        const pathsChanged = !sameStringArray(nextPaths, orig.contractPaths);
        if (!roleChanged && !depsChanged && !pathsChanged) continue;

        const reply = await onSetMemberContract({
          product: latestProduct.slug,
          project: memberSlug,
          ...(roleChanged ? { role: nextRole } : {}),
          ...(depsChanged ? { dependsOn: nextDeps } : {}),
          ...(pathsChanged ? { contractPaths: nextPaths } : {}),
          contractPolicy: "read-only",
        });
        if (!mountedRef.current) return;
        if (!reply.ok) {
          failStep(reply.code, reply.error);
          return;
        }
        didMutate = true;
        latestProduct = reply.product;
        lastSummary = reply.summary;
        if (reply.supervisorNeedsHandoff === true) anyNeedsHandoff = true;
      }

      if (!didMutate) {
        onClose();
        return;
      }

      onMutated?.({
        summary: lastSummary,
        ...(anyNeedsHandoff ? { supervisorNeedsHandoff: true } : {}),
        product: latestProduct,
        ...(anyDissolved ? { dissolved: true } : {}),
      });

      if (anyDissolved) {
        onClose();
      } else if (anyNeedsHandoff) {
        setCreatedProduct(latestProduct);
        setSelectedSlugs(latestProduct.members.map((m) => m.slug));
        setPrimaryProject(latestProduct.primaryProject);
        setMemberDrafts(buildInitialMemberDrafts(latestProduct));
        setHandoffNotice(true);
      } else {
        onClose();
      }
    } catch (err) {
      if (!mountedRef.current) return;
      failStep("request-failed", errorMessageOf(err));
    } finally {
      inFlightRef.current = false;
      if (mountedRef.current) setBusyAction(null);
    }
  };

  const handleSubmit = (): void => {
    if (inFlightRef.current || busy) return;
    if (effectiveMode === "create") {
      void handleCreateSubmit();
    } else {
      void handleManageSubmit();
    }
  };

  const handleDelete = async (): Promise<void> => {
    if (inFlightRef.current || busy || effectiveProduct === null) return;
    inFlightRef.current = true;
    setBusyAction("delete");
    setErrorBanner(null);
    try {
      const reply = await onDeleteProduct({ product: effectiveProduct.slug });
      if (!mountedRef.current) return;
      if (!reply.ok) {
        setErrorBanner({ code: reply.code, error: reply.error });
        return;
      }
      onMutated?.({ summary: reply.summary, dissolved: true });
      onClose();
    } catch (err) {
      if (!mountedRef.current) return;
      setErrorBanner({ code: "request-failed", error: errorMessageOf(err) });
    } finally {
      inFlightRef.current = false;
      if (mountedRef.current) setBusyAction(null);
    }
  };

  const modalTitle =
    effectiveMode === "manage" && effectiveProduct !== null
      ? `Manage Product · ${effectiveProduct.name}`
      : "Create Product";

  return (
    <Modal
      open={open}
      onOpenChange={(next) => {
        if (!next && !busy) onClose();
      }}
      title={modalTitle}
    >
      <Modal.Content>
        <View testID="factory-product-modal" style={{ gap: SPACING[3] }}>
          {errorBanner !== null ? (
            <AlertRow
              theme={theme}
              testID="factory-product-modal-error"
              colour={palette.bad}
              title={errorBanner.code ? `Action failed (${errorBanner.code})` : "Action failed"}
              wide={false}
            >
              <Text style={{ ...text(theme, "label"), color: palette.bad }}>
                {errorBanner.error}
              </Text>
            </AlertRow>
          ) : null}

          {handoffNotice ? (
            <AlertRow
              theme={theme}
              testID="factory-product-modal-handoff-notice"
              colour={palette.wait}
              title="Product Supervisor handoff recommended"
              wide={false}
            >
              <Text style={text(theme, "meta")}>
                This Product Supervisor provider uses a static tool schema. Hand off the Product Supervisor in its Project panel to unlock updated multi-repo contract and Store release tools.
              </Text>
            </AlertRow>
          ) : null}

          <View style={{ gap: SPACING[2] }}>
            <View style={{ gap: SPACING[1] }}>
              <Text style={text(theme, "label")}>Product name</Text>
              <View style={inputWrapStyle}>
                <TextInput
                  testID="factory-product-name-input"
                  accessibilityLabel="Product name"
                  value={name}
                  editable={effectiveMode === "create" && !busy}
                  onChangeText={setName}
                  placeholder="e.g. POS Tax"
                  placeholderTextColor={theme.colors.foregroundMuted}
                  style={inputStyle}
                />
              </View>
            </View>

            <View style={{ gap: SPACING[1] }}>
              <Text style={text(theme, "label")}>Product slug (optional)</Text>
              <View style={inputWrapStyle}>
                <TextInput
                  testID="factory-product-slug-input"
                  accessibilityLabel="Product slug"
                  value={slug}
                  editable={effectiveMode === "create" && !busy}
                  onChangeText={setSlug}
                  placeholder={derivedSlug || "e.g. pos-tax"}
                  placeholderTextColor={theme.colors.foregroundMuted}
                  style={monoInputStyle}
                />
              </View>
            </View>
          </View>

          <View style={{ gap: SPACING[1.5] }}>
            <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: SPACING[1] }}>
              <Text style={text(theme, "section")}>Member Projects</Text>
              <Pill theme={theme} label={`${selectedSlugs.length} selected`} mono />
            </View>
            <Text style={text(theme, "meta")}>
              Select Projects to group under a single Product Supervisor and configure optional read-only contract paths.
            </Text>

            {candidates.length === 0 ? (
              <Text style={text(theme, "meta")}>
                No registered Projects available yet. Onboard Projects first.
              </Text>
            ) : (
              <View style={{ gap: SPACING[1.5] }}>
                {candidates.map((candidate) => {
                  const selected = selectedSlugs.includes(candidate.slug);
                  const draft = getDraft(candidate.slug);
                  const isPrimary = primaryProject === candidate.slug;
                  const siblingSlugs = selectedSlugs.filter((s) => s !== candidate.slug);
                  return (
                    <View
                      key={candidate.slug}
                      style={{
                        padding: SPACING[2],
                        borderRadius: RADIUS.md,
                        borderWidth: 1,
                        borderColor: selected ? tint(palette.supervisor, "77") : theme.colors.border,
                        backgroundColor: selected ? tint(palette.supervisor, "0c") : theme.colors.surface0,
                        gap: SPACING[2],
                      }}
                    >
                      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: SPACING[1.5] }}>
                        <Pressable
                          testID={`factory-product-member-toggle-${candidate.slug}`}
                          accessibilityRole="checkbox"
                          accessibilityState={{ checked: selected, disabled: busy }}
                          disabled={busy}
                          onPress={() => toggleMember(candidate.slug)}
                          style={(state) => ({
                            flex: 1,
                            minWidth: 180,
                            flexDirection: "row",
                            alignItems: "center",
                            flexWrap: "wrap",
                            gap: SPACING[1.5],
                            opacity: busy ? 0.55 : state.pressed || hoveredOf(state) ? 0.85 : 1,
                          })}
                        >
                          <ToneBadge
                            theme={theme}
                            label={selected ? "Included" : "Add"}
                            colour={selected ? palette.supervisor : palette.idle}
                            dot={selected}
                          />
                          <Text style={text(theme, "rowTitle")} numberOfLines={1}>
                            {candidate.name}
                          </Text>
                          {candidate.slug !== candidate.name ? (
                            <Text style={text(theme, "meta")} numberOfLines={1}>
                              {candidate.slug}
                            </Text>
                          ) : null}
                          {isPrimary && selected ? (
                            <ToneBadge
                              theme={theme}
                              label="Primary"
                              colour={palette.supervisor}
                              dot={false}
                            />
                          ) : null}
                          {candidate.otherProductName !== null ? (
                            <ToneBadge
                              theme={theme}
                              label={`In ${candidate.otherProductName}`}
                              colour={palette.wait}
                              dot={false}
                              pill={false}
                            />
                          ) : null}
                        </Pressable>
                      </View>

                      {selected ? (
                        <View style={{ gap: SPACING[1.5], paddingTop: SPACING[1], borderTopWidth: 1, borderTopColor: theme.colors.border }}>
                          <View style={{ gap: SPACING[1] }}>
                            <Text style={text(theme, "label")}>Role (optional)</Text>
                            <View style={inputWrapStyle}>
                              <TextInput
                                testID={`factory-product-member-role-${candidate.slug}`}
                                accessibilityLabel={`${candidate.name} role`}
                                value={draft.role}
                                editable={!busy}
                                onChangeText={(role) => updateDraft(candidate.slug, { role })}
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
                                testID={`factory-product-member-depends-${candidate.slug}`}
                                accessibilityLabel={`${candidate.name} dependencies`}
                                value={draft.dependsOnText}
                                editable={!busy}
                                onChangeText={(dependsOnText) => updateDraft(candidate.slug, { dependsOnText })}
                                placeholder="Comma-separated member slugs (e.g. backend)"
                                placeholderTextColor={theme.colors.foregroundMuted}
                                style={monoInputStyle}
                              />
                            </View>
                          </View>

                          <View style={{ gap: SPACING[1] }}>
                            <Text style={text(theme, "label")}>Contract paths (read-only, comma-separated)</Text>
                            <View style={inputWrapStyle}>
                              <TextInput
                                testID={`factory-product-member-contracts-${candidate.slug}`}
                                accessibilityLabel={`${candidate.name} contract paths`}
                                value={draft.contractPathsText}
                                editable={!busy}
                                onChangeText={(contractPathsText) => updateDraft(candidate.slug, { contractPathsText })}
                                placeholder="e.g. openapi.yaml, prisma/schema.prisma"
                                placeholderTextColor={theme.colors.foregroundMuted}
                                style={monoInputStyle}
                              />
                            </View>
                          </View>
                        </View>
                      ) : null}
                    </View>
                  );
                })}
              </View>
            )}
          </View>

          <View style={{ gap: SPACING[1.5] }}>
            <Text style={text(theme, "section")}>Primary Project</Text>
            <Text style={text(theme, "meta")}>
              Anchors the single shared Product Supervisor tab across all members.
            </Text>
            {selectedSlugs.length === 0 ? (
              <Text style={text(theme, "meta")}>Select at least one member Project above to choose a Primary Project.</Text>
            ) : (
              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: SPACING[1.5] }}>
                {selectedSlugs.map((memberSlug) => {
                  const candidate = candidateMap.get(memberSlug);
                  const label = candidate ? candidate.name : memberSlug;
                  return (
                    <ChoiceChip
                      key={memberSlug}
                      theme={theme}
                      testID={`factory-product-primary-option-${memberSlug}`}
                      label={label}
                      selected={primaryProject === memberSlug}
                      disabled={busy}
                      accentColour={palette.supervisor}
                      onPress={() => selectPrimary(memberSlug)}
                    />
                  );
                })}
              </View>
            )}
          </View>

          <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: SPACING[2], paddingTop: SPACING[1] }}>
            <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: SPACING[1.5] }}>
              <Btn
                theme={theme}
                small
                variant="primary"
                testID="factory-product-modal-submit"
                label={
                  effectiveMode === "create"
                    ? busyAction === "submit"
                      ? "Creating..."
                      : "Create Product"
                    : busyAction === "submit"
                      ? "Saving..."
                      : "Save Changes"
                }
                disabled={busy}
                onPress={handleSubmit}
              />
              <Btn
                theme={theme}
                small
                variant="ghost"
                testID="factory-product-modal-cancel"
                label={handoffNotice ? "Done" : "Cancel"}
                disabled={busy}
                onPress={() => {
                  if (!busy) onClose();
                }}
              />
            </View>

            {effectiveMode === "manage" && effectiveProduct !== null ? (
              <Btn
                theme={theme}
                small
                variant="danger"
                icon="Trash2"
                testID="factory-product-modal-delete"
                label={busyAction === "delete" ? "Deleting..." : "Delete Product"}
                disabled={busy}
                onPress={() => {
                  void handleDelete();
                }}
              />
            ) : null}
          </View>
        </View>
      </Modal.Content>
    </Modal>
  );
}
