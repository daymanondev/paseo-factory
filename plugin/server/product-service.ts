/**
 * Server-side Multi-Repo Product Service (ADR 0085).
 *
 * Enforces the lock hierarchy (`withProductIngressLock` strictly outside
 * `withProjectIngressLock` sorted by `slug.localeCompare`), coordinates
 * Extract & Absorb (`product-handoff.ts`), manages `waitFor` / `Contract Handoff
 * Digest` transitions (`dispatch-deps.json`), emits `[Product Updated]` /
 * `[WaitFor Blocked]` / `[WaitFor Canceled]` Supervisor wakeups, and handles
 * capability refresh (`DYNAMIC_TOOLS_LIST_CHANGED_PROVIDERS` vs
 * `supervisorNeedsHandoff` / quiet-point `handoff`).
 */
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import type { HandoffReply, HandoffRequest } from "../shared/handoff.ts";
import type {
  OverviewProjectSeatSummary,
  ProductMemberSummary,
  ProductPanelContext,
  ProductSummaryView,
} from "../shared/view.ts";
import { FactoryError } from "./core/errors.ts";
import { saveLanes } from "./core/lanes.ts";
import {
  enqueueLeadMail as appendLeadMail,
  type LeadMailFrom,
  type LeadMailKind,
} from "./core/mailbox.ts";
import {
  isExcludedSecretPath,
  normalizeContractPaths,
  resolveHeadShaFast,
} from "./core/product-contracts.ts";
import {
  attachDispatchMailId,
  buildContractHandoffDigest,
  cascadeUpstreamFailure,
  queueOrReadyProductDispatch,
  readDispatchDeps,
  settleProductDispatches,
  type ContractHandoffDigest,
  type ProductDispatchNode,
  type SpoolReleaseIntent,
  type SpoolStoreReleaseIntent,
} from "./core/product-dispatch-deps.ts";
import { withProductIngressLock } from "./core/product-ingress-lock.ts";
import {
  assertProjectsAvailableForProduct,
  assertValidProductSlug,
  deleteProductRegistration,
  findProductByProject,
  listProductRegistrations,
  productHandoffPath,
  productLanesPath,
  productMailboxPath,
  productSlugFromName,
  readProductRegistration,
  resolveProductMember,
  resolveProductRegistration,
  validateProductMemberDependencies,
  writeProductRegistration,
  type ProductMember,
  type ProductRegistration,
} from "./core/products.ts";
import {
  readRevivableSeat,
  writeRevivableSeat,
  type RevivableSeatRecord,
} from "./core/revivable-seats.ts";
import {
  listProjectRegistrations,
  projectStateDir,
  readProjectRegistration,
} from "./core/project.ts";
import { clearProductMemberSupervisors, writeNormalizedProjectRegistration } from "./seat-binding.ts";
import { withProjectIngressLock } from "./core/project-ingress-lock.ts";
import {
  readReleaseSettings,
  readStoreReleaseSettings,
  setReleaseRequest,
  setStoreReleaseRequest,
} from "./core/project-settings.ts";
import { resolveStoreReleaseCapability } from "./core/store-release-capability.ts";
import { scopeCoversFile } from "./core/scope-policy.ts";
import type { DaemonReply } from "./daemon-cli.ts";
import {
  extractAndAbsorbSupervisors,
  withSortedProjectIngressLocks,
} from "./product-handoff.ts";
import { resolveEffectiveProviderFamily } from "./roles.ts";
import { seatCandidates } from "./seats.ts";
import type { SurfaceAgentSnapshot, SurfaceDaemonApi } from "./surface-rpc.ts";

export const DYNAMIC_TOOLS_LIST_CHANGED_PROVIDERS: ReadonlySet<string> = new Set(["opencode", "pi"]);

export interface ProductServiceDeps {
  stateDir: string;
  home?: string;
  daemon?: SurfaceDaemonApi | (() => SurfaceDaemonApi | undefined);
  stopAgent?: (agentId: string, home?: string) => Promise<DaemonReply>;
  markPluginArchive?: (agentId: string) => void;
  clearPluginArchive?: (agentId: string) => void;
  isSeatStarted?: (agent: { id: string; lastUserMessageAt?: string | null }) => boolean;
  retireSeat?: (
    seat: "supervisor" | "lead",
    slug: string,
    root: string,
  ) => Promise<{ ok: true; agentIds: string[] } | { ok: false; code: string; error: string }>;
  handoff?: (input: HandoffRequest) => Promise<HandoffReply>;
  pumpProductSupervisor?: (productSlug: string) => Promise<void>;
  pumpProjectLead?: (projectSlug: string) => Promise<void>;
  onStateChange?: (event: { handler: string; productSlug?: string; projectSlug?: string }) => void;
  onLog?: (message: string) => void;
  extractHandover?: (agent: SurfaceAgentSnapshot, memberSlug: string) => Promise<string | null | undefined>;
  extractionTimeoutMs?: number;
  now?: () => string;
}

export interface CreateProductInput {
  slug?: string;
  name: string;
  primaryProject: string;
  members: Array<{
    project: string;
    role?: string;
    dependsOn?: string[];
    contractPaths?: string[];
  }>;
}

export interface AddProductMemberInput {
  product: string;
  project: string;
  role?: string;
  dependsOn?: string[];
  contractPaths?: string[];
}

export interface RemoveProductMemberInput {
  product: string;
  project: string;
}

export interface SetProductMemberContractInput {
  product: string;
  project: string;
  role?: string;
  dependsOn?: string[];
  contractPaths?: string[];
  contractPolicy?: "read-only";
}

export interface SetProductPrimaryInput {
  product: string;
  project: string;
}

export interface DeleteProductInput {
  product: string;
}

export interface CancelProductDispatchInput {
  product: string;
  dispatchId: string;
  reason?: string;
}

export interface ProductMutationResult {
  product: ProductSummaryView;
  summary: string;
  supervisorNeedsHandoff?: boolean;
  refreshedSeats?: string[];
  dissolved?: boolean;
}

export interface HandleSupervisorReportInput {
  productSlug: string;
  projectSlug: string;
  projectRoot: string;
  message: string;
  dispatchId?: string;
  outcome?: "progress" | "complete" | "blocked" | "needs_human";
  verifyCompletion?: () => void;
  contractDigest?: Partial<Omit<ContractHandoffDigest, "fromProject" | "recordedAt">>;
  hasUnresolvedNeedsHuman?: boolean;
}

export interface HandleSupervisorReportResult {
  blocked: boolean;
  settledIds: string[];
  releasedDispatchIds: string[];
  affectedBlockedIds: string[];
}

export interface ProductService {
  listProducts(): Promise<ProductSummaryView[]>;
  getProductSummary(slugOrName: string): Promise<ProductSummaryView | undefined>;
  createProduct(input: CreateProductInput): Promise<ProductMutationResult>;
  addProductMember(input: AddProductMemberInput): Promise<ProductMutationResult>;
  removeProductMember(input: RemoveProductMemberInput): Promise<ProductMutationResult>;
  setProductMemberContract(input: SetProductMemberContractInput): Promise<ProductMutationResult>;
  setProductPrimary(input: SetProductPrimaryInput): Promise<ProductMutationResult>;
  deleteProduct(input: DeleteProductInput): Promise<{ summary: string }>;
  cancelDispatch(input: CancelProductDispatchInput): Promise<{ dispatchId: string; canceledIds: string[]; summary: string }>;
  onUpstreamBlocked(productSlug: string, projectSlug: string, reason: string, dispatchId?: string): Promise<string[]>;
  onUpstreamCanceled(productSlug: string, projectSlugOrDispatchId: string, reason: string): Promise<string[]>;
  handleSupervisorReport(input: HandleSupervisorReportInput): Promise<HandleSupervisorReportResult>;
  queueOrReadyLeadDispatch(input: {
    productSlug: string;
    targetProject: string;
    targetRoot: string;
    message: string;
    dispatchId?: string;
    waitFor?: string[];
    release?: SpoolReleaseIntent;
    storeRelease?: SpoolStoreReleaseIntent;
  }): Promise<
    | { status: "ready"; node: ProductDispatchNode; digestHeader: string; idempotent: boolean }
    | { status: "waiting"; node: ProductDispatchNode; blockedOn: string[]; idempotent: boolean }
  >;
  notifyStoreReleaseCapabilityChange(projectSlug: string): Promise<{ supervisorNeedsHandoff: boolean; refreshedSeats: string[] }>;
}

function emptyDaemonStub(): SurfaceDaemonApi {
  return {
    agents: {
      list: async () => ({ entries: [] }),
      create: async () => {
        throw new FactoryError("daemon-unavailable", "Daemon API unavailable");
      },
      ref: () => ({
        send: async () => {},
        archive: async () => ({ archivedAt: new Date().toISOString() }),
        timeline: { refetch: async () => ({ entries: [] }) },
      }),
    },
    providers: {
      listAvailable: async () => ({ providers: [] }),
      listModels: async () => ({ models: [] }),
    },
  };
}

function summarizeSeat(
  agent: SurfaceAgentSnapshot | undefined,
  vacantHint: string,
  revivable?: RevivableSeatRecord | null,
): OverviewProjectSeatSummary {
  if (agent === undefined) {
    if (revivable != null) {
      return { statusLabel: "Closed · Revivable", tone: "waiting", vacant: true, agentId: null, revivable: true };
    }
    return { statusLabel: vacantHint, tone: "normal", vacant: true, agentId: null };
  }
  if (agent.status === "error") {
    return { statusLabel: "error", tone: "error", vacant: false, agentId: agent.id };
  }
  if (agent.attentionReason === "permission") {
    return { statusLabel: "waiting for permission", tone: "waiting", vacant: false, agentId: agent.id };
  }
  if (agent.status === "running") {
    return { statusLabel: "working", tone: "normal", vacant: false, agentId: agent.id };
  }
  if (agent.status === "initializing") {
    return { statusLabel: "starting", tone: "normal", vacant: false, agentId: agent.id };
  }
  return { statusLabel: agent.status || "idle", tone: "normal", vacant: false, agentId: agent.id };
}

function liveProductSupervisorSnapshot(
  stateDir: string,
  product: ProductRegistration,
  liveAgents: readonly SurfaceAgentSnapshot[],
): SurfaceAgentSnapshot | undefined {
  if (product.supervisor) {
    const byId = liveAgents.find((a) => a.id === product.supervisor && a.archivedAt === null);
    if (byId !== undefined) return byId;
  }
  return seatCandidates([...liveAgents], stateDir, "supervisor", product.primaryProject)[0];
}

export function buildProductSummaryView(
  stateDir: string,
  product: ProductRegistration,
  liveAgents: readonly SurfaceAgentSnapshot[] = [],
): ProductSummaryView {
  const supervisorAgent = liveProductSupervisorSnapshot(stateDir, product, liveAgents);
  const revivableSupervisor =
    supervisorAgent === undefined
      ? readRevivableSeat(stateDir, { seatKind: "product-supervisor", productSlug: product.slug })
      : undefined;
  const primaryReg = readProjectRegistration(stateDir, product.primaryProject);
  const members: ProductMemberSummary[] = product.members.map((member) => {
    const reg = readProjectRegistration(stateDir, member.slug);
    const name = reg?.name ?? (reg?.root ? basename(reg.root) : member.slug);
    const root = reg?.root ?? "";
    const leadAgent = seatCandidates([...liveAgents], stateDir, "lead", member.slug)[0];
    const revivableLead =
      leadAgent === undefined
        ? readRevivableSeat(stateDir, { seatKind: "lead", projectSlug: member.slug })
        : undefined;
    const peerCount = liveAgents.filter(
      (a) =>
        a.archivedAt === null &&
        a.labels?.project === member.slug &&
        a.labels?.seat !== "supervisor" &&
        a.labels?.seat !== "lead" &&
        a.id !== leadAgent?.id &&
        a.id !== supervisorAgent?.id,
    ).length;
    return {
      slug: member.slug,
      name,
      root,
      workspaceId: reg?.workspaceId ?? leadAgent?.workspaceId ?? null,
      role: member.role ?? null,
      dependsOn: [...member.dependsOn],
      contractPaths: [...member.contractPaths],
      contractPolicy: member.contractPolicy,
      isPrimary: member.slug === product.primaryProject,
      lead: summarizeSeat(leadAgent, "vacant", revivableLead),
      peerCount,
    };
  });

  return {
    slug: product.slug,
    name: product.name,
    primaryProject: product.primaryProject,
    topologyRevision: product.topologyRevision,
    supervisor: summarizeSeat(supervisorAgent, "vacant", revivableSupervisor),
    supervisorWorkspaceId:
      product.workspaceId ?? supervisorAgent?.workspaceId ?? primaryReg?.workspaceId ?? null,
    members,
  };
}

export function buildProductPanelContext(
  stateDir: string,
  projectSlug: string,
): ProductPanelContext | null {
  const product = findProductByProject(stateDir, projectSlug);
  if (product === undefined) return null;
  const self = product.members.find((m) => m.slug === projectSlug);
  return {
    slug: product.slug,
    name: product.name,
    primaryProject: product.primaryProject,
    isPrimary: product.primaryProject === projectSlug,
    role: self?.role ?? null,
    dependsOn: self ? [...self.dependsOn] : [],
    topologyRevision: product.topologyRevision,
    members: product.members.map((m) => {
      const reg = readProjectRegistration(stateDir, m.slug);
      return {
        slug: m.slug,
        name: reg?.name ?? (reg?.root ? basename(reg.root) : m.slug),
        role: m.role ?? null,
        dependsOn: [...m.dependsOn],
        isPrimary: m.slug === product.primaryProject,
        contractPaths: [...m.contractPaths],
        contractPolicy: m.contractPolicy,
      };
    }),
  };
}

function canonicalizeDirPath(target: string): string {
  const abs = resolve(target);
  try {
    return realpathSync(abs);
  } catch {
    return abs;
  }
}

function resolveRegisteredMemberSlug(stateDir: string, query: string): string {
  const trimmed = query.trim();
  if (trimmed === "") {
    throw new FactoryError("unknown-project", "Project identifier cannot be empty");
  }
  const direct = readProjectRegistration(stateDir, trimmed);
  if (direct !== undefined) return direct.slug;
  const all = listProjectRegistrations(stateDir);
  const canonicalQuery = canonicalizeDirPath(trimmed);
  const byRoot = all.filter(
    (r) => r.root === trimmed || canonicalizeDirPath(r.root) === canonicalQuery,
  );
  if (byRoot.length === 1) return byRoot[0]!.slug;
  const byName = all.filter((r) => r.name === trimmed || basename(r.root) === trimmed);
  if (byName.length === 1) return byName[0]!.slug;
  throw new FactoryError(
    "unknown-project",
    `Project "${query}" is not registered (or is ambiguous); register it first`,
  );
}

function resolveExistingProductMember(
  stateDir: string,
  product: ProductRegistration,
  query: string,
): ProductMember | undefined {
  const direct = resolveProductMember(stateDir, product, query);
  if (direct !== undefined) return direct;
  try {
    const resolvedSlug = resolveRegisteredMemberSlug(stateDir, query);
    return product.members.find((m) => m.slug === resolvedSlug);
  } catch {
    return undefined;
  }
}

function computeChangedContractFiles(
  projectRoot: string,
  baseHeadSha: string | undefined,
  contractPaths: readonly string[],
  fallbackFiles: readonly string[] | undefined,
): string[] {
  if (contractPaths.length > 0 && baseHeadSha && existsSync(projectRoot)) {
    try {
      const out = execFileSync(
        "git",
        ["-C", projectRoot, "diff", "--name-only", `${baseHeadSha}..HEAD`],
        { encoding: "utf8", timeout: 5_000, stdio: ["ignore", "pipe", "pipe"] },
      );
      const changed = out
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(
          (relPath) =>
            relPath !== "" &&
            !isExcludedSecretPath(relPath) &&
            scopeCoversFile(contractPaths, relPath),
        );
      if (changed.length > 0) {
        return [...new Set(changed)].sort((a, b) => a.localeCompare(b));
      }
    } catch {
      // fall through to fallbackFiles
    }
  }
  if (Array.isArray(fallbackFiles)) {
    return fallbackFiles.filter((f) => typeof f === "string" && f.trim() !== "" && !isExcludedSecretPath(f));
  }
  return [];
}

function formatTopologySummaryLine(product: ProductRegistration): string {
  const parts = product.members.map((m) => {
    const tag = m.slug === product.primaryProject ? `${m.slug}[primary]` : m.slug;
    const role = m.role ? `:${m.role}` : "";
    const deps = m.dependsOn.length > 0 ? `(${m.dependsOn.join(",")})` : "";
    return `${tag}${role}${deps}`;
  });
  return `Product ${product.name} (${product.slug}) · rev ${product.topologyRevision} · members: ${parts.join(", ")}`;
}

export function createProductService(deps: ProductServiceDeps): ProductService {
  const resolveDaemon = (): SurfaceDaemonApi => {
    const resolved = typeof deps.daemon === "function" ? deps.daemon() : deps.daemon;
    return resolved ?? emptyDaemonStub();
  };

  const nowIso = () => deps.now?.() ?? new Date().toISOString();

  const listLiveAgentsBestEffort = async (): Promise<SurfaceAgentSnapshot[]> => {
    try {
      const page = await resolveDaemon().agents.list({
        filter: { includeArchived: false, includeBackground: true },
      });
      return page.entries.map((entry) => entry.agent).filter((a) => a.archivedAt === null);
    } catch {
      return [];
    }
  };

  const isStarted = (agent: SurfaceAgentSnapshot): boolean =>
    deps.isSeatStarted?.(agent) ??
    (typeof agent.lastUserMessageAt === "string" && agent.lastUserMessageAt.trim() !== "");

  const isSeatIdleOrClosed = (agent: SurfaceAgentSnapshot): boolean =>
    (agent.status === "idle" || agent.status === "closed") &&
    !(agent.requiresAttention === true && agent.attentionReason === "permission");

  const enqueueSupervisorEvent = (
    productSlug: string,
    input: {
      requestId?: string;
      fromProject?: string;
      dispatchId?: string;
      topologyRevision?: number;
      text: string;
    },
  ): void => {
    appendLeadMail(productMailboxPath(deps.stateDir, productSlug), {
      ...(input.requestId !== undefined ? { requestId: input.requestId } : {}),
      to: "supervisor",
      from: "system",
      kind: "report",
      ...(input.fromProject !== undefined ? { fromProject: input.fromProject } : {}),
      ...(input.dispatchId !== undefined ? { dispatchId: input.dispatchId } : {}),
      ...(input.topologyRevision !== undefined ? { topologyRevision: input.topologyRevision } : {}),
      text: input.text,
    });
  };

  const refreshCapabilitiesForProduct = async (
    product: ProductRegistration,
    options: { refreshLeads?: boolean } = {},
  ): Promise<{ supervisorNeedsHandoff: boolean; refreshedSeats: string[] }> => {
    const liveAgents = await listLiveAgentsBestEffort();
    const refreshedSeats: string[] = [];
    let supervisorNeedsHandoff = false;

    const sup = liveProductSupervisorSnapshot(deps.stateDir, product, liveAgents);
    if (sup !== undefined) {
      const family = resolveEffectiveProviderFamily(
        sup.provider,
        "supervisor",
        deps.stateDir,
        product.primaryProject,
      );
      if (!DYNAMIC_TOOLS_LIST_CHANGED_PROVIDERS.has(family)) {
        const primaryReg = readProjectRegistration(deps.stateDir, product.primaryProject);
        if (!isStarted(sup) && isSeatIdleOrClosed(sup) && deps.retireSeat && primaryReg) {
          const retired = await deps.retireSeat("supervisor", primaryReg.slug, primaryReg.root);
          if (retired.ok) {
            refreshedSeats.push("supervisor");
          } else {
            supervisorNeedsHandoff = true;
          }
        } else {
          supervisorNeedsHandoff = true;
        }
      }
    }

    if (options.refreshLeads === true) {
      for (const member of product.members) {
        const lead = seatCandidates(liveAgents, deps.stateDir, "lead", member.slug)[0];
        if (lead === undefined) continue;
        const family = resolveEffectiveProviderFamily(lead.provider, "lead", deps.stateDir, member.slug);
        if (DYNAMIC_TOOLS_LIST_CHANGED_PROVIDERS.has(family)) continue;
        const reg = readProjectRegistration(deps.stateDir, member.slug);
        if (!isStarted(lead) && isSeatIdleOrClosed(lead) && deps.retireSeat && reg) {
          const retired = await deps.retireSeat("lead", reg.slug, reg.root);
          if (retired.ok) refreshedSeats.push(`lead:${member.slug}`);
        } else if (deps.handoff) {
          const reply = await deps.handoff({
            slug: member.slug,
            seat: "lead",
            action: "start",
            reason: "owner",
            quietPoint: true,
          });
          if (reply.ok) refreshedSeats.push(`lead:${member.slug}`);
        }
      }
    }

    return { supervisorNeedsHandoff, refreshedSeats };
  };

  const emitChange = (handler: string, productSlug?: string, projectSlug?: string) => {
    deps.onStateChange?.({
      handler,
      ...(productSlug !== undefined ? { productSlug } : {}),
      ...(projectSlug !== undefined ? { projectSlug } : {}),
    });
  };

  return {
    async listProducts(): Promise<ProductSummaryView[]> {
      const products = listProductRegistrations(deps.stateDir);
      for (const p of products) {
        clearProductMemberSupervisors(deps.stateDir, p, { onLog: deps.onLog });
      }
      const live = await listLiveAgentsBestEffort();
      return products.map((p) =>
        buildProductSummaryView(deps.stateDir, p, live),
      );
    },

    async getProductSummary(slugOrName: string): Promise<ProductSummaryView | undefined> {
      const reg = resolveProductRegistration(deps.stateDir, slugOrName);
      if (reg === undefined) return undefined;
      clearProductMemberSupervisors(deps.stateDir, reg, { onLog: deps.onLog });
      const live = await listLiveAgentsBestEffort();
      return buildProductSummaryView(deps.stateDir, reg, live);
    },

    async createProduct(input: CreateProductInput): Promise<ProductMutationResult> {
      const name = typeof input.name === "string" ? input.name.trim() : "";
      if (name === "") {
        throw new FactoryError("invalid-product", "Product name must be non-empty");
      }
      const slug = input.slug !== undefined && input.slug.trim() !== ""
        ? assertValidProductSlug(input.slug.trim())
        : productSlugFromName(name);
      if (readProductRegistration(deps.stateDir, slug) !== undefined) {
        throw new FactoryError("product-already-exists", `Product "${slug}" already exists`);
      }
      if (!Array.isArray(input.members) || input.members.length === 0) {
        throw new FactoryError("invalid-product", "Product must contain at least 1 member Project");
      }

      const memberEntries: ProductMember[] = input.members.map((m) => ({
        slug: resolveRegisteredMemberSlug(deps.stateDir, m.project),
        ...(typeof m.role === "string" && m.role.trim() !== "" ? { role: m.role.trim() } : {}),
        dependsOn: Array.isArray(m.dependsOn)
          ? m.dependsOn.map((d) => resolveRegisteredMemberSlug(deps.stateDir, d))
          : [],
        contractPaths: m.contractPaths !== undefined ? normalizeContractPaths(m.contractPaths) : [],
        contractPolicy: "read-only",
      }));
      const primarySlug = resolveRegisteredMemberSlug(deps.stateDir, input.primaryProject);
      if (!memberEntries.some((m) => m.slug === primarySlug)) {
        throw new FactoryError(
          "invalid-primary-project",
          `Primary project "${primarySlug}" must be included in Product members`,
        );
      }
      validateProductMemberDependencies(memberEntries);

      const createdAt = nowIso();
      const memberSlugs = memberEntries.map((m) => m.slug);

      const saved = await withProductIngressLock(deps.stateDir, slug, async () => {
        return withSortedProjectIngressLocks(deps.stateDir, memberSlugs, async () => {
          if (readProductRegistration(deps.stateDir, slug) !== undefined) {
            throw new FactoryError("product-already-exists", `Product "${slug}" already exists`);
          }
          assertProjectsAvailableForProduct(deps.stateDir, memberSlugs);

          const absorbedMembers = memberSlugs.filter((s) => s !== primarySlug);
          const absorbed = await extractAndAbsorbSupervisors({
            stateDir: deps.stateDir,
            home: deps.home,
            productSlug: slug,
            primaryProject: primarySlug,
            absorbedMembers,
            includePrimaryMigration: true,
            daemon: resolveDaemon(),
            stopAgent: deps.stopAgent,
            markPluginArchive: deps.markPluginArchive,
            clearPluginArchive: deps.clearPluginArchive,
            extractHandover: deps.extractHandover,
            extractionTimeoutMs: deps.extractionTimeoutMs,
            onLog: deps.onLog,
          });

          const record: ProductRegistration = {
            schemaVersion: 1,
            slug,
            name,
            primaryProject: primarySlug,
            members: memberEntries,
            topologyRevision: 1,
            ...(absorbed.retainedSupervisorId !== undefined ? { supervisor: absorbed.retainedSupervisorId } : {}),
            ...(absorbed.retainedWorkspaceId !== undefined ? { workspaceId: absorbed.retainedWorkspaceId } : {}),
            ...(absorbed.releasedSupervisors !== undefined ? { releasedSupervisors: absorbed.releasedSupervisors } : {}),
            createdAt,
            updatedAt: createdAt,
          };
          const written = writeProductRegistration(deps.stateDir, record);

          for (const memberSlug of memberSlugs) {
            const reg = readProjectRegistration(deps.stateDir, memberSlug);
            if (reg !== undefined) {
              writeNormalizedProjectRegistration(
                deps.stateDir,
                memberSlug,
                {
                  root: reg.root,
                  productSlug: slug,
                  supervisor: null,
                  deliveredTopologyRevision: null,
                },
                { onLog: deps.onLog },
              );
            }
          }
          clearProductMemberSupervisors(deps.stateDir, written, { onLog: deps.onLog });

          if (written.supervisor !== undefined || absorbed.absorbed.length > 0 || absorbed.migratedMailCount > 0) {
            enqueueSupervisorEvent(slug, {
              requestId: `product-updated:${slug}:rev1`,
              topologyRevision: 1,
              text: `[Product Updated] Created ${formatTopologySummaryLine(written)}. Absorbed ${absorbed.archivedAgentIds.length} Supervisor(s), migrated ${absorbed.migratedMailCount} pending mail item(s).`,
            });
          }

          return written;
        });
      });

      const refresh =
        saved.members.length >= 2
          ? await refreshCapabilitiesForProduct(saved, { refreshLeads: true })
          : { supervisorNeedsHandoff: false, refreshedSeats: [] };
      await deps.pumpProductSupervisor?.(saved.slug);
      emitChange("factory.product.create", saved.slug);
      const live = await listLiveAgentsBestEffort();
      const view = buildProductSummaryView(deps.stateDir, saved, live);
      return {
        product: view,
        summary: `Created Product "${saved.name}" (${saved.slug}) with ${saved.members.length} member(s) anchored on ${saved.primaryProject}.`,
        ...(refresh.supervisorNeedsHandoff ? { supervisorNeedsHandoff: true } : {}),
        ...(refresh.refreshedSeats.length > 0 ? { refreshedSeats: refresh.refreshedSeats } : {}),
      };
    },

    async addProductMember(input: AddProductMemberInput): Promise<ProductMutationResult> {
      const existing = resolveProductRegistration(deps.stateDir, input.product);
      if (existing === undefined) {
        throw new FactoryError("unknown-product", `Product "${input.product}" does not exist`);
      }
      const memberSlug = resolveRegisteredMemberSlug(deps.stateDir, input.project);
      if (existing.members.some((m) => m.slug === memberSlug)) {
        throw new FactoryError(
          "duplicate-product-member",
          `Project "${memberSlug}" is already a member of Product "${existing.slug}"`,
        );
      }

      const newMember: ProductMember = {
        slug: memberSlug,
        ...(typeof input.role === "string" && input.role.trim() !== "" ? { role: input.role.trim() } : {}),
        dependsOn: Array.isArray(input.dependsOn)
          ? input.dependsOn.map((d) => resolveRegisteredMemberSlug(deps.stateDir, d))
          : [],
        contractPaths: input.contractPaths !== undefined ? normalizeContractPaths(input.contractPaths) : [],
        contractPolicy: "read-only",
      };

      const prevMemberCount = existing.members.length;
      const updatedMembers = [...existing.members, newMember];
      validateProductMemberDependencies(updatedMembers);

      const allSlugs = updatedMembers.map((m) => m.slug);

      const saved = await withProductIngressLock(deps.stateDir, existing.slug, async () => {
        const current = readProductRegistration(deps.stateDir, existing.slug);
        if (current === undefined) {
          throw new FactoryError("unknown-product", `Product "${existing.slug}" no longer exists`);
        }
        return withSortedProjectIngressLocks(deps.stateDir, allSlugs, async () => {
          assertProjectsAvailableForProduct(deps.stateDir, [memberSlug], current.slug);

          const absorbed = await extractAndAbsorbSupervisors({
            stateDir: deps.stateDir,
            home: deps.home,
            productSlug: current.slug,
            primaryProject: current.primaryProject,
            absorbedMembers: [memberSlug],
            includePrimaryMigration: false,
            existingProduct: current,
            daemon: resolveDaemon(),
            stopAgent: deps.stopAgent,
            markPluginArchive: deps.markPluginArchive,
            clearPluginArchive: deps.clearPluginArchive,
            extractHandover: deps.extractHandover,
            extractionTimeoutMs: deps.extractionTimeoutMs,
            onLog: deps.onLog,
          });

          const nextRev = current.topologyRevision + 1;
          const nextRecord: ProductRegistration = {
            ...current,
            members: [...current.members, newMember],
            topologyRevision: nextRev,
            updatedAt: nowIso(),
          };
          const written = writeProductRegistration(deps.stateDir, nextRecord);

          const memberReg = readProjectRegistration(deps.stateDir, memberSlug);
          if (memberReg !== undefined) {
            writeNormalizedProjectRegistration(
              deps.stateDir,
              memberSlug,
              {
                root: memberReg.root,
                productSlug: current.slug,
                supervisor: null,
                deliveredTopologyRevision: null,
              },
              { onLog: deps.onLog },
            );
          }
          clearProductMemberSupervisors(deps.stateDir, written, { onLog: deps.onLog });

          enqueueSupervisorEvent(current.slug, {
            requestId: `product-updated:${current.slug}:rev${nextRev}`,
            fromProject: memberSlug,
            topologyRevision: nextRev,
            text: `[Product Updated] [Member Project Joined] "${memberSlug}" joined ${formatTopologySummaryLine(written)}. Absorbed ${absorbed.archivedAgentIds.length} Supervisor(s), migrated ${absorbed.migratedMailCount} pending mail item(s).`,
          });

          return written;
        });
      });

      const joiningCap = resolveStoreReleaseCapability({
        projectRoot: readProjectRegistration(deps.stateDir, memberSlug)?.root ?? "",
        stateDir: deps.stateDir,
        projectSlug: memberSlug,
      });
      const crossedMultiMember = prevMemberCount < 2 && saved.members.length >= 2;
      const unlockedStoreRelease = joiningCap.supervisorTier === "full";
      const refresh =
        crossedMultiMember || unlockedStoreRelease
          ? await refreshCapabilitiesForProduct(saved, { refreshLeads: crossedMultiMember })
          : { supervisorNeedsHandoff: false, refreshedSeats: [] };

      await deps.pumpProductSupervisor?.(saved.slug);
      emitChange("factory.product.add_member", saved.slug, memberSlug);
      const live = await listLiveAgentsBestEffort();
      return {
        product: buildProductSummaryView(deps.stateDir, saved, live),
        summary: `Added "${memberSlug}" to Product "${saved.name}" (rev ${saved.topologyRevision}).`,
        ...(refresh.supervisorNeedsHandoff ? { supervisorNeedsHandoff: true } : {}),
        ...(refresh.refreshedSeats.length > 0 ? { refreshedSeats: refresh.refreshedSeats } : {}),
      };
    },

    async removeProductMember(input: RemoveProductMemberInput): Promise<ProductMutationResult> {
      const existing = resolveProductRegistration(deps.stateDir, input.product);
      if (existing === undefined) {
        throw new FactoryError("unknown-product", `Product "${input.product}" does not exist`);
      }
      const member = resolveExistingProductMember(deps.stateDir, existing, input.project);
      if (member === undefined) {
        throw new FactoryError(
          "unknown-product-member",
          `Project "${input.project}" is not a member of Product "${existing.slug}"`,
        );
      }

      if (existing.members.length === 1) {
        // Sole member removed -> dissolve Product cleanly and restore standalone Project state.
        const liveBefore = await listLiveAgentsBestEffort();
        const snapshotView = buildProductSummaryView(deps.stateDir, existing, liveBefore);
        await withProductIngressLock(deps.stateDir, existing.slug, async () => {
          await withSortedProjectIngressLocks(deps.stateDir, [member.slug], async () => {
            cascadeUpstreamFailure(deps.stateDir, existing.slug, {
              status: "canceled",
              projectSlug: member.slug,
              reason: "member-removed",
            });
            const reg = readProjectRegistration(deps.stateDir, member.slug);
            if (reg !== undefined) {
              writeNormalizedProjectRegistration(
                deps.stateDir,
                member.slug,
                {
                  root: reg.root,
                  productSlug: null,
                  deliveredTopologyRevision: null,
                  ...(existing.supervisor !== undefined ? { supervisor: existing.supervisor } : {}),
                },
                { onLog: deps.onLog },
              );
            }
            if (existing.supervisor === undefined) {
              const revSup = readRevivableSeat(deps.stateDir, {
                seatKind: "product-supervisor",
                productSlug: existing.slug,
              });
              if (revSup !== undefined) {
                const { productSlug: _dropProductSlug, ...restRev } = revSup;
                writeRevivableSeat(deps.stateDir, {
                  ...restRev,
                  seatKind: "supervisor",
                  projectSlug: member.slug,
                  labels: { ...restRev.labels, seat: "supervisor", project: member.slug },
                });
                const prodHandoff = productHandoffPath(deps.stateDir, existing.slug);
                const projHandoff = join(projectStateDir(deps.stateDir, member.slug), "supervisor-handoff.md");
                if (existsSync(prodHandoff) && !existsSync(projHandoff)) {
                  try {
                    mkdirSync(projectStateDir(deps.stateDir, member.slug), { recursive: true });
                    copyFileSync(prodHandoff, projHandoff);
                  } catch {
                    // best-effort handover preservation
                  }
                }
              }
            }
            deleteProductRegistration(deps.stateDir, existing.slug);
          });
        });
        emitChange("factory.product.remove_member", existing.slug, member.slug);
        return {
          product: { ...snapshotView, members: [] },
          dissolved: true,
          summary: `Removed sole member "${member.slug}" and dissolved Product "${existing.name}".`,
        };
      }

      if (member.slug === existing.primaryProject) {
        throw new FactoryError(
          "cannot-remove-primary",
          `Cannot remove Primary Project "${member.slug}" while other members remain; reassign primaryProject via setPrimary first`,
        );
      }

      const prevCount = existing.members.length;
      const saved = await withProductIngressLock(deps.stateDir, existing.slug, async () => {
        const current = readProductRegistration(deps.stateDir, existing.slug);
        if (current === undefined) {
          throw new FactoryError("unknown-product", `Product "${existing.slug}" no longer exists`);
        }
        return withSortedProjectIngressLocks(
          deps.stateDir,
          current.members.map((m) => m.slug),
          async () => {
            const canceled = cascadeUpstreamFailure(deps.stateDir, current.slug, {
              status: "canceled",
              projectSlug: member.slug,
              reason: "member-removed",
            });

            const nextMembers: ProductMember[] = current.members
              .filter((m) => m.slug !== member.slug)
              .map((m) => ({
                ...m,
                dependsOn: m.dependsOn.filter((d) => d !== member.slug),
              }));
            const nextRev = current.topologyRevision + 1;
            const written = writeProductRegistration(deps.stateDir, {
              ...current,
              members: nextMembers,
              topologyRevision: nextRev,
              updatedAt: nowIso(),
            });

            const memberReg = readProjectRegistration(deps.stateDir, member.slug);
            const primaryReg = readProjectRegistration(deps.stateDir, current.primaryProject);
            if (memberReg !== undefined) {
              const poisonedWorkspace =
                memberReg.workspaceId !== undefined &&
                (memberReg.workspaceId === current.workspaceId ||
                  (primaryReg !== undefined && memberReg.workspaceId === primaryReg.workspaceId));
              writeNormalizedProjectRegistration(
                deps.stateDir,
                member.slug,
                {
                  root: memberReg.root,
                  productSlug: null,
                  deliveredTopologyRevision: null,
                  ...(poisonedWorkspace ? { workspaceId: null } : {}),
                },
                { onLog: deps.onLog },
              );
            }

            enqueueSupervisorEvent(current.slug, {
              requestId: `product-updated:${current.slug}:rev${nextRev}`,
              fromProject: member.slug,
              topologyRevision: nextRev,
              text: `[Product Updated] Member "${member.slug}" removed from ${formatTopologySummaryLine(written)}.${canceled.affectedIds.length > 0 ? ` Canceled dependent dispatches: ${canceled.affectedIds.join(", ")}.` : ""}`,
            });

            return written;
          },
        );
      });

      const crossedSingleMember = prevCount >= 2 && saved.members.length < 2;
      const removedCap = resolveStoreReleaseCapability({
        projectRoot: readProjectRegistration(deps.stateDir, member.slug)?.root ?? "",
        stateDir: deps.stateDir,
        projectSlug: member.slug,
      });
      const refresh =
        crossedSingleMember || removedCap.supervisorTier === "full"
          ? await refreshCapabilitiesForProduct(saved, { refreshLeads: crossedSingleMember })
          : { supervisorNeedsHandoff: false, refreshedSeats: [] };

      await deps.pumpProductSupervisor?.(saved.slug);
      emitChange("factory.product.remove_member", saved.slug, member.slug);
      const live = await listLiveAgentsBestEffort();
      return {
        product: buildProductSummaryView(deps.stateDir, saved, live),
        dissolved: false,
        summary: `Removed "${member.slug}" from Product "${saved.name}" (rev ${saved.topologyRevision}).`,
        ...(refresh.supervisorNeedsHandoff ? { supervisorNeedsHandoff: true } : {}),
        ...(refresh.refreshedSeats.length > 0 ? { refreshedSeats: refresh.refreshedSeats } : {}),
      };
    },

    async setProductMemberContract(input: SetProductMemberContractInput): Promise<ProductMutationResult> {
      const existing = resolveProductRegistration(deps.stateDir, input.product);
      if (existing === undefined) {
        throw new FactoryError("unknown-product", `Product "${input.product}" does not exist`);
      }
      const member = resolveExistingProductMember(deps.stateDir, existing, input.project);
      if (member === undefined) {
        throw new FactoryError(
          "cross-project-refused",
          `Project "${input.project}" is not a member of Product "${existing.slug}"`,
        );
      }
      if (
        input.role === undefined &&
        input.dependsOn === undefined &&
        input.contractPaths === undefined
      ) {
        throw new FactoryError(
          "invalid-contract-update",
          "setProductMemberContract requires at least one of role, dependsOn, or contractPaths",
        );
      }

      const nextContractPaths =
        input.contractPaths !== undefined
          ? normalizeContractPaths(input.contractPaths)
          : member.contractPaths;
      const nextDependsOn =
        input.dependsOn !== undefined
          ? input.dependsOn.map((d) => resolveRegisteredMemberSlug(deps.stateDir, d))
          : member.dependsOn;
      const nextRole =
        input.role !== undefined
          ? input.role.trim() === ""
            ? undefined
            : input.role.trim()
          : member.role;

      const saved = await withProductIngressLock(deps.stateDir, existing.slug, async () => {
        const current = readProductRegistration(deps.stateDir, existing.slug);
        if (current === undefined) {
          throw new FactoryError("unknown-product", `Product "${existing.slug}" no longer exists`);
        }
        const nextMembers: ProductMember[] = current.members.map((m) =>
          m.slug !== member.slug
            ? m
            : {
                slug: m.slug,
                ...(nextRole !== undefined ? { role: nextRole } : {}),
                dependsOn: nextDependsOn,
                contractPaths: nextContractPaths,
                contractPolicy: input.contractPolicy ?? "read-only",
              },
        );
        validateProductMemberDependencies(nextMembers);
        const nextRev = current.topologyRevision + 1;
        const written = writeProductRegistration(deps.stateDir, {
          ...current,
          members: nextMembers,
          topologyRevision: nextRev,
          updatedAt: nowIso(),
        });
        enqueueSupervisorEvent(current.slug, {
          requestId: `product-updated:${current.slug}:rev${nextRev}`,
          fromProject: member.slug,
          topologyRevision: nextRev,
          text: `[Product Updated] Updated contract metadata for "${member.slug}" in ${formatTopologySummaryLine(written)}.`,
        });
        return written;
      });

      const refresh =
        input.contractPaths !== undefined && saved.members.length >= 2
          ? await refreshCapabilitiesForProduct(saved, { refreshLeads: false })
          : { supervisorNeedsHandoff: false, refreshedSeats: [] };

      await deps.pumpProductSupervisor?.(saved.slug);
      emitChange("factory.product.set_member_contract", saved.slug, member.slug);
      const live = await listLiveAgentsBestEffort();
      return {
        product: buildProductSummaryView(deps.stateDir, saved, live),
        summary: `Updated contract for "${member.slug}" in Product "${saved.name}" (rev ${saved.topologyRevision}).`,
        ...(refresh.supervisorNeedsHandoff ? { supervisorNeedsHandoff: true } : {}),
      };
    },

    async setProductPrimary(input: SetProductPrimaryInput): Promise<ProductMutationResult> {
      const existing = resolveProductRegistration(deps.stateDir, input.product);
      if (existing === undefined) {
        throw new FactoryError("unknown-product", `Product "${input.product}" does not exist`);
      }
      const member = resolveExistingProductMember(deps.stateDir, existing, input.project);
      if (member === undefined) {
        throw new FactoryError(
          "unknown-product-member",
          `Project "${input.project}" is not a member of Product "${existing.slug}"`,
        );
      }
      if (existing.primaryProject === member.slug) {
        clearProductMemberSupervisors(deps.stateDir, existing, { onLog: deps.onLog });
        const live = await listLiveAgentsBestEffort();
        return {
          product: buildProductSummaryView(deps.stateDir, existing, live),
          summary: `"${member.slug}" is already Primary Project of Product "${existing.name}".`,
        };
      }

      const saved = await withProductIngressLock(deps.stateDir, existing.slug, async () => {
        const current = readProductRegistration(deps.stateDir, existing.slug);
        if (current === undefined) {
          throw new FactoryError("unknown-product", `Product "${existing.slug}" no longer exists`);
        }
        const nextRev = current.topologyRevision + 1;
        const targetReg = readProjectRegistration(deps.stateDir, member.slug);
        const written = writeProductRegistration(deps.stateDir, {
          ...current,
          primaryProject: member.slug,
          ...(targetReg?.workspaceId !== undefined ? { workspaceId: targetReg.workspaceId } : {}),
          topologyRevision: nextRev,
          updatedAt: nowIso(),
        });
        clearProductMemberSupervisors(deps.stateDir, written, { onLog: deps.onLog });

        if (written.supervisor !== undefined) {
          try {
            await resolveDaemon().agents.ref(written.supervisor).update?.({
              labels: {
                seat: "supervisor",
                product: written.slug,
                project: member.slug,
              },
            });
          } catch {
            // best-effort label update
          }
        }

        enqueueSupervisorEvent(current.slug, {
          requestId: `product-updated:${current.slug}:rev${nextRev}`,
          fromProject: member.slug,
          topologyRevision: nextRev,
          text: `[Product Updated] Primary Project changed from "${current.primaryProject}" to "${member.slug}" in ${formatTopologySummaryLine(written)}.`,
        });

        return written;
      });

      await deps.pumpProductSupervisor?.(saved.slug);
      emitChange("factory.product.set_primary", saved.slug, member.slug);
      const live = await listLiveAgentsBestEffort();
      return {
        product: buildProductSummaryView(deps.stateDir, saved, live),
        summary: `Set "${member.slug}" as Primary Project of Product "${saved.name}" (rev ${saved.topologyRevision}).`,
      };
    },

    async deleteProduct(input: DeleteProductInput): Promise<{ summary: string }> {
      const existing = resolveProductRegistration(deps.stateDir, input.product);
      if (existing === undefined) {
        throw new FactoryError("unknown-product", `Product "${input.product}" does not exist`);
      }

      const memberSlugs = existing.members.map((m) => m.slug);
      await withProductIngressLock(deps.stateDir, existing.slug, async () => {
        const current = readProductRegistration(deps.stateDir, existing.slug);
        if (current === undefined) return;
        await withSortedProjectIngressLocks(deps.stateDir, memberSlugs, async () => {
          cascadeUpstreamFailure(deps.stateDir, current.slug, {
            status: "canceled",
            reason: "product-deleted",
          });
          // Preserve Product Supervisor lane onto Primary Project if Primary still exists and had no override
          const prodLanesRaw = existsSync(productLanesPath(deps.stateDir, current.slug))
            ? readFileSync(productLanesPath(deps.stateDir, current.slug), "utf8")
            : undefined;
          let supervisorLane: string | undefined;
          if (prodLanesRaw !== undefined) {
            try {
              const parsed = JSON.parse(prodLanesRaw) as { supervisor?: unknown };
              if (typeof parsed.supervisor === "string" && parsed.supervisor.trim() !== "") {
                supervisorLane = parsed.supervisor.trim();
              }
            } catch {
              // ignore corrupt product lanes
            }
          }
          for (const slug of memberSlugs) {
            const reg = readProjectRegistration(deps.stateDir, slug);
            if (reg !== undefined) {
              writeNormalizedProjectRegistration(
                deps.stateDir,
                slug,
                {
                  root: reg.root,
                  productSlug: null,
                  deliveredTopologyRevision: null,
                  ...(slug === current.primaryProject && current.supervisor !== undefined
                    ? { supervisor: current.supervisor }
                    : {}),
                },
                { onLog: deps.onLog },
              );
            }
          }
          if (current.supervisor === undefined && readProjectRegistration(deps.stateDir, current.primaryProject) !== undefined) {
            const revSup = readRevivableSeat(deps.stateDir, {
              seatKind: "product-supervisor",
              productSlug: current.slug,
            });
            if (revSup !== undefined) {
              const { productSlug: _dropProductSlug, ...restRev } = revSup;
              writeRevivableSeat(deps.stateDir, {
                ...restRev,
                seatKind: "supervisor",
                projectSlug: current.primaryProject,
                labels: { ...restRev.labels, seat: "supervisor", project: current.primaryProject },
              });
              const prodHandoff = productHandoffPath(deps.stateDir, current.slug);
              const projHandoff = join(projectStateDir(deps.stateDir, current.primaryProject), "supervisor-handoff.md");
              if (existsSync(prodHandoff) && !existsSync(projHandoff)) {
                try {
                  mkdirSync(projectStateDir(deps.stateDir, current.primaryProject), { recursive: true });
                  copyFileSync(prodHandoff, projHandoff);
                } catch {
                  // best-effort handover preservation
                }
              }
            }
          }
          deleteProductRegistration(deps.stateDir, current.slug);
          if (supervisorLane !== undefined && readProjectRegistration(deps.stateDir, current.primaryProject) !== undefined) {
            saveLanes(deps.stateDir, { supervisor: supervisorLane }, current.primaryProject);
          }
        });
      });

      emitChange("factory.product.delete", existing.slug);
      return {
        summary: `Deleted Product "${existing.name}" (${existing.slug}); all ${memberSlugs.length} member(s) restored as standalone Projects.`,
      };
    },

    async cancelDispatch(
      input: CancelProductDispatchInput,
    ): Promise<{ dispatchId: string; canceledIds: string[]; summary: string }> {
      const existing = resolveProductRegistration(deps.stateDir, input.product);
      if (existing === undefined) {
        throw new FactoryError("unknown-product", `Product "${input.product}" does not exist`);
      }
      const dispatchId = input.dispatchId.trim();
      const reason = input.reason?.trim() || "canceled";

      const canceledIds = await withProductIngressLock(deps.stateDir, existing.slug, async () => {
        const depsFile = readDispatchDeps(deps.stateDir, existing.slug);
        if (depsFile.dispatches[dispatchId] === undefined) {
          throw new FactoryError(
            "unknown-dispatch",
            `Dispatch "${dispatchId}" does not exist in Product "${existing.slug}"`,
          );
        }
        const res = cascadeUpstreamFailure(deps.stateDir, existing.slug, {
          status: "canceled",
          dispatchId,
          reason,
        });
        if (res.affectedIds.length > 0) {
          enqueueSupervisorEvent(existing.slug, {
            requestId: `waitfor-canceled:${existing.slug}:${dispatchId}`,
            dispatchId,
            text: `[WaitFor Canceled] Dispatch ${dispatchId} canceled (${reason}). Affected dispatches transitioned to terminal "canceled": ${res.affectedIds.join(", ")}.`,
          });
        }
        return res.affectedIds;
      });

      if (canceledIds.length > 0) {
        await deps.pumpProductSupervisor?.(existing.slug);
      }
      emitChange("factory.product.cancel_dispatch", existing.slug);
      return {
        dispatchId,
        canceledIds,
        summary:
          canceledIds.length > 0
            ? `Canceled dispatch ${dispatchId} and ${Math.max(0, canceledIds.length - 1)} dependent(s) in Product "${existing.slug}".`
            : `Dispatch ${dispatchId} was already terminal in Product "${existing.slug}".`,
      };
    },

    async onUpstreamBlocked(
      productSlug: string,
      projectSlug: string,
      reason: string,
      dispatchId?: string,
    ): Promise<string[]> {
      const product = readProductRegistration(deps.stateDir, productSlug);
      if (product === undefined) return [];
      const { affectedIds, cascadedIds } = await withProductIngressLock(deps.stateDir, product.slug, async () => {
        const res = cascadeUpstreamFailure(deps.stateDir, product.slug, {
          status: "blocked",
          projectSlug,
          ...(dispatchId !== undefined ? { dispatchId } : {}),
          reason,
        });
        if (res.cascadedIds.length > 0) {
          enqueueSupervisorEvent(product.slug, {
            requestId: `waitfor-blocked:${product.slug}:${dispatchId ?? projectSlug}:${res.cascadedIds.join(",")}`,
            fromProject: projectSlug,
            ...(dispatchId !== undefined ? { dispatchId } : {}),
            text: `[WaitFor Blocked] Upstream member "${projectSlug}" blocked (${reason}). Dependent dispatches transitioned fail-closed to terminal "blocked": ${res.cascadedIds.join(", ")}.`,
          });
        }
        return res;
      });
      if (cascadedIds.length > 0) {
        await deps.pumpProductSupervisor?.(product.slug);
      }
      if (affectedIds.length > 0) {
        emitChange("product.waitfor.blocked", product.slug, projectSlug);
      }
      return affectedIds;
    },

    async onUpstreamCanceled(
      productSlug: string,
      projectSlugOrDispatchId: string,
      reason: string,
    ): Promise<string[]> {
      const product = readProductRegistration(deps.stateDir, productSlug);
      if (product === undefined) return [];
      const { affectedIds, cascadedIds } = await withProductIngressLock(deps.stateDir, product.slug, async () => {
        const depsFile = readDispatchDeps(deps.stateDir, product.slug);
        const isDispatchId = depsFile.dispatches[projectSlugOrDispatchId] !== undefined;
        const res = cascadeUpstreamFailure(deps.stateDir, product.slug, {
          status: "canceled",
          ...(isDispatchId
            ? { dispatchId: projectSlugOrDispatchId }
            : { projectSlug: projectSlugOrDispatchId }),
          reason,
        });
        if (res.cascadedIds.length > 0) {
          enqueueSupervisorEvent(product.slug, {
            requestId: `waitfor-canceled:${product.slug}:${projectSlugOrDispatchId}:${res.cascadedIds.join(",")}`,
            ...(isDispatchId ? { dispatchId: projectSlugOrDispatchId } : { fromProject: projectSlugOrDispatchId }),
            text: `[WaitFor Canceled] Upstream "${projectSlugOrDispatchId}" canceled (${reason}). Dependent dispatches transitioned fail-closed to terminal "canceled": ${res.cascadedIds.join(", ")}.`,
          });
        }
        return res;
      });
      if (cascadedIds.length > 0) {
        await deps.pumpProductSupervisor?.(product.slug);
      }
      if (affectedIds.length > 0) {
        emitChange("product.waitfor.canceled", product.slug);
      }
      return affectedIds;
    },

    async handleSupervisorReport(
      input: HandleSupervisorReportInput,
    ): Promise<HandleSupervisorReportResult> {
      const product = readProductRegistration(deps.stateDir, input.productSlug);
      if (product === undefined) {
        return { blocked: false, settledIds: [], releasedDispatchIds: [], affectedBlockedIds: [] };
      }

      const isBlocked =
        input.outcome === "blocked" ||
        input.outcome === "needs_human" ||
        input.hasUnresolvedNeedsHuman === true;

      if (isBlocked) {
        const affectedBlockedIds = await this.onUpstreamBlocked(
          product.slug,
          input.projectSlug,
          input.outcome === "needs_human" || input.hasUnresolvedNeedsHuman
            ? "upstream needs_human"
            : "upstream reported blocked",
          input.dispatchId,
        );
        return {
          blocked: true,
          settledIds: [],
          releasedDispatchIds: [],
          affectedBlockedIds,
        };
      }

      if(input.outcome!=="complete" || !input.dispatchId || !input.verifyCompletion)
        return {blocked:false,settledIds:[],releasedDispatchIds:[],affectedBlockedIds:[]};
      const verifyCompletion=input.verifyCompletion;
      const member = product.members.find((m) => m.slug === input.projectSlug);
      const releasedTargets: string[] = [];

      const result = await withProductIngressLock(deps.stateDir, product.slug, async () => {
        const depsFile = readDispatchDeps(deps.stateDir, product.slug);
        const matchingUpstream = Object.values(depsFile.dispatches).filter((node) => {
          if (node.status !== "dispatched") return false;
          if (input.dispatchId !== undefined) return node.targetProject === input.projectSlug && node.dispatchId === input.dispatchId;
          return node.targetProject === input.projectSlug;
        });
        if (matchingUpstream.length === 0) {
          return { settledIds: [] as string[], releasedDispatchIds: [] as string[] };
        }

        const headSha = input.contractDigest?.headSha ?? resolveHeadShaFast(input.projectRoot) ?? "";
        const baseSha = matchingUpstream.find((n) => typeof n.baseHeadSha === "string" && n.baseHeadSha !== "")?.baseHeadSha;
        const contractFiles = computeChangedContractFiles(
          input.projectRoot,
          baseSha,
          member?.contractPaths ?? [],
          input.contractDigest?.contractFiles,
        );
        const digest = buildContractHandoffDigest({
          fromProject: input.projectSlug,
          headSha,
          contractFiles,
          summary: input.contractDigest?.summary ?? input.message,
          ...(input.contractDigest?.breakingChanges !== undefined
            ? { breakingChanges: input.contractDigest.breakingChanges }
            : {}),
          ...(input.contractDigest?.exports !== undefined
            ? { exports: input.contractDigest.exports }
            : {}),
          ...(input.contractDigest?.migrationNotes !== undefined
            ? { migrationNotes: input.contractDigest.migrationNotes }
            : {}),
        });

        verifyCompletion();
        const settled = settleProductDispatches(deps.stateDir, product.slug, {
          projectSlug: input.projectSlug,
          ...(input.dispatchId !== undefined ? { dispatchId: input.dispatchId } : {}),
          digest,
        });

        if (settled.released.length > 0) {
          const targetSlugs = [...new Set(settled.released.map((r) => r.node.targetProject))];
          await withSortedProjectIngressLocks(deps.stateDir, targetSlugs, async () => {
            for (const rel of settled.released) {
              const downstreamSlug = rel.node.targetProject;
              if (rel.node.release !== undefined) {
                if (readReleaseSettings(deps.stateDir, downstreamSlug).mode !== "off") {
                  setReleaseRequest(deps.stateDir, downstreamSlug, {
                    ...(rel.node.release.version !== undefined ? { version: rel.node.release.version } : {}),
                    requestedBy: "supervisor",
                    directive: rel.node.message,
                  });
                }
              }
              const isStoreRelease = rel.node.storeRelease !== undefined;
              if (isStoreRelease && rel.node.storeRelease !== undefined) {
                if (readStoreReleaseSettings(deps.stateDir, downstreamSlug).mode !== "off") {
                  setStoreReleaseRequest(deps.stateDir, downstreamSlug, {
                    target: rel.node.storeRelease.target,
                    ...(rel.node.storeRelease.platforms !== undefined ? { platforms: rel.node.storeRelease.platforms } : {}),
                    ...(rel.node.storeRelease.screenshots !== undefined ? { screenshots: rel.node.storeRelease.screenshots } : {}),
                    ...(rel.node.storeRelease.resumeRunId !== undefined ? { resumeRunId: rel.node.storeRelease.resumeRunId } : {}),
                    ...(rel.node.storeRelease.resolution !== undefined ? { resolution: rel.node.storeRelease.resolution } : {}),
                    requestedBy: "supervisor",
                    directive: rel.node.message,
                  });
                }
              }
              const text = rel.digestHeader !== ""
                ? `${rel.digestHeader}\n\n${rel.node.message}`
                : rel.node.message;
              const queued = appendLeadMail(join(projectStateDir(deps.stateDir, downstreamSlug), "mailbox.jsonl"), {
                requestId: `product-dispatch:${rel.node.dispatchId}`,
                to: "lead",
                from: "supervisor",
                kind: "directive",
                ...(isStoreRelease ? { storeRelease: true } : {}),
                dispatchId: rel.node.dispatchId,
                directiveText: rel.node.message,
                contractDigestSummary: digest.summary,
                text,
              });
              attachDispatchMailId(deps.stateDir, product.slug, rel.node.dispatchId, queued.mailId);
              if (!releasedTargets.includes(downstreamSlug)) {
                releasedTargets.push(downstreamSlug);
              }
            }
          });
        }

        return {
          settledIds: settled.settledIds,
          releasedDispatchIds: settled.released.map((r) => r.node.dispatchId),
        };
      });

      for (const downstreamSlug of releasedTargets) {
        await deps.pumpProjectLead?.(downstreamSlug);
      }
      if (result.releasedDispatchIds.length > 0) {
        emitChange("product.waitfor.released", product.slug);
      }
      return {
        blocked: false,
        settledIds: result.settledIds,
        releasedDispatchIds: result.releasedDispatchIds,
        affectedBlockedIds: [],
      };
    },

    async queueOrReadyLeadDispatch(input) {
      return withProductIngressLock(deps.stateDir, input.productSlug, async () => {
        const baseHeadSha = resolveHeadShaFast(input.targetRoot) ?? undefined;
        const res = queueOrReadyProductDispatch(deps.stateDir, input.productSlug, {
          ...(input.dispatchId !== undefined ? { dispatchId: input.dispatchId } : {}),
          targetProject: input.targetProject,
          message: input.message,
          ...(baseHeadSha !== undefined ? { baseHeadSha } : {}),
          ...(input.release !== undefined ? { release: input.release } : {}),
          ...(input.storeRelease !== undefined ? { storeRelease: input.storeRelease } : {}),
          ...(input.waitFor !== undefined ? { waitFor: input.waitFor } : {}),
          now: nowIso(),
        });
        if (res.outcome === "waiting") {
          return {
            status: "waiting" as const,
            node: res.node,
            blockedOn: res.blockedOn,
            idempotent: res.idempotent,
          };
        }
        return {
          status: "ready" as const,
          node: res.node,
          digestHeader: res.digestHeader,
          idempotent: res.idempotent,
        };
      });
    },

    async notifyStoreReleaseCapabilityChange(projectSlug: string) {
      const product = findProductByProject(deps.stateDir, projectSlug);
      if (product === undefined) {
        return { supervisorNeedsHandoff: false, refreshedSeats: [] };
      }
      return refreshCapabilitiesForProduct(product, { refreshLeads: false });
    },
  };
}
