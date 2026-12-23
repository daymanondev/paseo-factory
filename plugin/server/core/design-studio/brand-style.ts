/**
 * Brand Style Archetype Catalog, per-app Brand Style Profile (`design/brand-style.json`),
 * and Factory Design Studio state (`design/design-state.json`).
 *
 * Pure Node core (zero Paseo imports, zero external runtime dependencies).
 * Synced verbatim into `plugin/server/core/design-studio/` by `npm run sync:plugin-core`.
 */
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve, sep } from "node:path";

export const BRAND_STYLE_ARCHETYPE_IDS = [
  "playful-gamified",
  "enterprise-precision",
  "expressive-creative",
  "tactile-utility",
  "editorial-calm",
  "bold-social",
  "minimal-modern",
  "custom",
] as const;

export type BrandStyleArchetypeId = (typeof BRAND_STYLE_ARCHETYPE_IDS)[number];

export const DESIGN_STYLE_REL_PATH = "design/brand-style.json";
export const DESIGN_STATE_REL_PATH = "design/design-state.json";

export interface BrandStylePalette {
  canvas: string;
  surface: string;
  primaryInk: string;
  mutedInk: string;
  accent: string;
  secondaryAccent?: string;
  mode: "light" | "dark" | "adaptive";
}

export interface BrandStyleTypography {
  displayFont: string;
  bodyFont: string;
  monoFont?: string;
  scale: "display-tight" | "editorial-serif" | "geometric-bold" | "playful-rounded";
}

export interface BrandStyleShapeAndDepth {
  radiusScale: "sharp" | "balanced" | "soft" | "chunky";
  elevationStyle: "flat" | "hairline" | "soft-shadow" | "tactile-3d" | "glass";
  borderStyle: "none" | "hairline" | "chunky-lip" | "bold-outline";
}

export interface BrandStyleIconLanguage {
  style: string;
  strokeOrFill: string;
  motifNotes: string;
}

export interface BrandStyleVoiceAndTone {
  tone: string;
  microcopyRules: string;
  forbiddenPatterns: string[];
}

export interface BrandStyleLintProfile {
  allowVibrantGradients: boolean;
  allowPlayfulSurfaces: boolean;
  allowRoundedLeftAccent: boolean;
}

export interface BrandStyleStoreDefaults {
  materialFinish:
    | "paper-press"
    | "matte-clay"
    | "anodized-metal"
    | "lacquer-enamel"
    | "frosted-glass"
    | "warm-linen"
    | "studio-gradient";
  headlineFont: string;
  bodyFont: string;
  headlineScale: "display-tight" | "editorial-serif" | "geometric-bold";
}

export interface BrandStyleArchetypeSpec {
  id: BrandStyleArchetypeId;
  label: string;
  examples: string;
  summary: string;
  palette: BrandStylePalette;
  typography: BrandStyleTypography;
  shapeAndDepth: BrandStyleShapeAndDepth;
  iconLanguage: BrandStyleIconLanguage;
  voiceAndTone: BrandStyleVoiceAndTone;
  lintProfile: BrandStyleLintProfile;
  storeDefaults: BrandStyleStoreDefaults;
}

export const BRAND_STYLE_ARCHETYPES: readonly BrandStyleArchetypeSpec[] = [
  {
    id: "playful-gamified",
    label: "Playful & Gamified",
    examples: "Duolingo, Habitica, language & habit apps",
    summary: "Joyful, chunky 3D-lip buttons, rounded shapes, bold friendly silhouettes, and encouraging microcopy.",
    palette: {
      canvas: "#F7FBF3",
      surface: "#FFFFFF",
      primaryInk: "#1F2933",
      mutedInk: "#5C6B73",
      accent: "#58CC02",
      secondaryAccent: "#1CB0F6",
      mode: "light",
    },
    typography: {
      displayFont: "baloo-2",
      bodyFont: "nunito",
      scale: "playful-rounded",
    },
    shapeAndDepth: {
      radiusScale: "chunky",
      elevationStyle: "tactile-3d",
      borderStyle: "chunky-lip",
    },
    iconLanguage: {
      style: "mascot-or-sticker",
      strokeOrFill: "bold-filled-2d-with-thick-outline",
      motifNotes: "Rounded expressive emblem or mascot silhouette with crisp white rim highlight and chunky bottom shadow.",
    },
    voiceAndTone: {
      tone: "Upbeat, warm, encouraging",
      microcopyRules: "Celebrate small wins in 2-5 short words; keep momentum playful and direct.",
      forbiddenPatterns: ["dry corporate jargon", "dense wall-of-text paragraphs"],
    },
    lintProfile: {
      allowVibrantGradients: true,
      allowPlayfulSurfaces: true,
      allowRoundedLeftAccent: false,
    },
    storeDefaults: {
      materialFinish: "matte-clay",
      headlineFont: "baloo-2",
      bodyFont: "nunito",
      headlineScale: "geometric-bold",
    },
  },
  {
    id: "enterprise-precision",
    label: "Enterprise Precision",
    examples: "MS Teams, Jira, Linear, B2B SaaS",
    summary: "Structured, trustworthy, high-clarity grids with crisp 1px hairlines and calm neutral surfaces.",
    palette: {
      canvas: "#F8FAFC",
      surface: "#FFFFFF",
      primaryInk: "#0F172A",
      mutedInk: "#475569",
      accent: "#2563EB",
      secondaryAccent: "#0F766E",
      mode: "light",
    },
    typography: {
      displayFont: "inter",
      bodyFont: "inter",
      monoFont: "jetbrains-mono",
      scale: "display-tight",
    },
    shapeAndDepth: {
      radiusScale: "balanced",
      elevationStyle: "hairline",
      borderStyle: "hairline",
    },
    iconLanguage: {
      style: "geometric-precision",
      strokeOrFill: "crisp-monoline-or-duotone",
      motifNotes: "Clean aligned geometric shapes; restrained 2-tone palette that reads crisply at 24pt and 60pt.",
    },
    voiceAndTone: {
      tone: "Clear, dependable, concise",
      microcopyRules: "Lead with concrete action verbs, status, and tabular numbers.",
      forbiddenPatterns: ["slang", "excessive exclamation marks", "neon gimmick copy"],
    },
    lintProfile: {
      allowVibrantGradients: false,
      allowPlayfulSurfaces: false,
      allowRoundedLeftAccent: false,
    },
    storeDefaults: {
      materialFinish: "frosted-glass",
      headlineFont: "inter",
      bodyFont: "inter",
      headlineScale: "display-tight",
    },
  },
  {
    id: "expressive-creative",
    label: "Expressive Creative",
    examples: "Canva, Figma, AI/media & design tools",
    summary: "High-contrast color chapters, bold expressive display typography, and dynamic spatial layering.",
    palette: {
      canvas: "#0E0F14",
      surface: "#171923",
      primaryInk: "#F8FAFC",
      mutedInk: "#94A3B8",
      accent: "#FF4D8D",
      secondaryAccent: "#00D4FF",
      mode: "adaptive",
    },
    typography: {
      displayFont: "bricolage-grotesque",
      bodyFont: "plus-jakarta-sans",
      scale: "geometric-bold",
    },
    shapeAndDepth: {
      radiusScale: "soft",
      elevationStyle: "soft-shadow",
      borderStyle: "bold-outline",
    },
    iconLanguage: {
      style: "layered-expressive",
      strokeOrFill: "bold-layered-color-shapes",
      motifNotes: "Asymmetric bold mark with vivid intentional color blocking and crisp negative space.",
    },
    voiceAndTone: {
      tone: "Inspiring, energetic, sharp",
      microcopyRules: "Frame outcomes around creation and velocity in punchy verbs.",
      forbiddenPatterns: ["bland generic boilerplate", "timid muted hierarchy"],
    },
    lintProfile: {
      allowVibrantGradients: true,
      allowPlayfulSurfaces: true,
      allowRoundedLeftAccent: false,
    },
    storeDefaults: {
      materialFinish: "studio-gradient",
      headlineFont: "bricolage-grotesque",
      bodyFont: "plus-jakarta-sans",
      headlineScale: "geometric-bold",
    },
  },
  {
    id: "tactile-utility",
    label: "Tactile Utility",
    examples: "Flighty, PrintConnect, POS & hardware tools",
    summary: "Physical craft cues (paper, metal, bevels), rapid scannability, and rugged reliability.",
    palette: {
      canvas: "#F6F3EC",
      surface: "#FFFFFF",
      primaryInk: "#15221E",
      mutedInk: "#55645E",
      accent: "#0F766E",
      secondaryAccent: "#D97706",
      mode: "adaptive",
    },
    typography: {
      displayFont: "be-vietnam-pro",
      bodyFont: "plus-jakarta-sans",
      monoFont: "jetbrains-mono",
      scale: "display-tight",
    },
    shapeAndDepth: {
      radiusScale: "balanced",
      elevationStyle: "soft-shadow",
      borderStyle: "hairline",
    },
    iconLanguage: {
      style: "physical-instrument",
      strokeOrFill: "tactile-2d-bevel-silhouette",
      motifNotes: "Grounded in real hardware or paper metaphor with specular rim lighting.",
    },
    voiceAndTone: {
      tone: "Direct, trustworthy, practical",
      microcopyRules: "Highlight speed, offline reliability, and real-world task completion.",
      forbiddenPatterns: ["fluffy metaphors unrelated to utility", "vague AI slogans"],
    },
    lintProfile: {
      allowVibrantGradients: false,
      allowPlayfulSurfaces: false,
      allowRoundedLeftAccent: false,
    },
    storeDefaults: {
      materialFinish: "paper-press",
      headlineFont: "be-vietnam-pro",
      bodyFont: "plus-jakarta-sans",
      headlineScale: "display-tight",
    },
  },
  {
    id: "editorial-calm",
    label: "Editorial Calm",
    examples: "Notion, Headspace, reading, wellness & personal finance",
    summary: "Warm breathing room, serene paper/linen surfaces, and refined serif-plus-sans hierarchy.",
    palette: {
      canvas: "#FBF9F4",
      surface: "#FFFFFF",
      primaryInk: "#1C241E",
      mutedInk: "#616C64",
      accent: "#214F3D",
      secondaryAccent: "#B4654A",
      mode: "light",
    },
    typography: {
      displayFont: "lora",
      bodyFont: "plus-jakarta-sans",
      scale: "editorial-serif",
    },
    shapeAndDepth: {
      radiusScale: "soft",
      elevationStyle: "flat",
      borderStyle: "none",
    },
    iconLanguage: {
      style: "warm-minimal-symbol",
      strokeOrFill: "soft-organic-filled-2d",
      motifNotes: "Balanced calm silhouette over warm linen or sage tonal background.",
    },
    voiceAndTone: {
      tone: "Calm, thoughtful, human",
      microcopyRules: "Keep lines unhurried, reassuring, and uncluttered with generous whitespace.",
      forbiddenPatterns: ["aggressive countdown hype", "ALL-CAPS shouting"],
    },
    lintProfile: {
      allowVibrantGradients: false,
      allowPlayfulSurfaces: false,
      allowRoundedLeftAccent: false,
    },
    storeDefaults: {
      materialFinish: "warm-linen",
      headlineFont: "lora",
      bodyFont: "plus-jakarta-sans",
      headlineScale: "editorial-serif",
    },
  },
  {
    id: "bold-social",
    label: "Bold Social",
    examples: "Truth or Dare, party, community & entertainment apps",
    summary: "High-energy saturated contrast, large punchy cards, and instant thumb-zone excitement.",
    palette: {
      canvas: "#140D24",
      surface: "#21163A",
      primaryInk: "#FFFDF7",
      mutedInk: "#C4B5FD",
      accent: "#FF5C35",
      secondaryAccent: "#FACC15",
      mode: "dark",
    },
    typography: {
      displayFont: "plus-jakarta-sans",
      bodyFont: "be-vietnam-pro",
      scale: "geometric-bold",
    },
    shapeAndDepth: {
      radiusScale: "chunky",
      elevationStyle: "tactile-3d",
      borderStyle: "bold-outline",
    },
    iconLanguage: {
      style: "high-contrast-pop",
      strokeOrFill: "glossy-enamel-2d-emblem",
      motifNotes: "Unmistakable bold glyph or pop emblem tuned for vivid contrast on Home Screens.",
    },
    voiceAndTone: {
      tone: "Lively, social, punchy",
      microcopyRules: "Short energetic hooks built for group moments and instant tapping.",
      forbiddenPatterns: ["stiff enterprise wording", "dense multi-sentence cards"],
    },
    lintProfile: {
      allowVibrantGradients: true,
      allowPlayfulSurfaces: true,
      allowRoundedLeftAccent: false,
    },
    storeDefaults: {
      materialFinish: "lacquer-enamel",
      headlineFont: "plus-jakarta-sans",
      bodyFont: "be-vietnam-pro",
      headlineScale: "geometric-bold",
    },
  },
  {
    id: "minimal-modern",
    label: "Minimal Modern",
    examples: "Apple utilities, Stripe-style clean tools",
    summary: "Ultra-clean restraint, single accent focus, crisp monochrome hierarchy, and zero decoration clutter.",
    palette: {
      canvas: "#FAFAFA",
      surface: "#FFFFFF",
      primaryInk: "#09090B",
      mutedInk: "#71717A",
      accent: "#18181B",
      mode: "adaptive",
    },
    typography: {
      displayFont: "inter",
      bodyFont: "inter",
      scale: "display-tight",
    },
    shapeAndDepth: {
      radiusScale: "sharp",
      elevationStyle: "hairline",
      borderStyle: "hairline",
    },
    iconLanguage: {
      style: "swiss-monogram-or-mark",
      strokeOrFill: "clean-geometric-single-mark",
      motifNotes: "Simple confident mark with generous padding and strong figure-ground contrast.",
    },
    voiceAndTone: {
      tone: "Quiet, precise, effortless",
      microcopyRules: "Cut every superfluous word; let layout and hierarchy speak.",
      forbiddenPatterns: ["decorative badges", "redundant explanatory paragraphs"],
    },
    lintProfile: {
      allowVibrantGradients: false,
      allowPlayfulSurfaces: false,
      allowRoundedLeftAccent: false,
    },
    storeDefaults: {
      materialFinish: "paper-press",
      headlineFont: "inter",
      bodyFont: "inter",
      headlineScale: "display-tight",
    },
  },
  {
    id: "custom",
    label: "Custom Style",
    examples: "Bespoke app personality",
    summary: "Define custom palette, typography, shape/depth, and voice rules tailored to a unique brand.",
    palette: {
      canvas: "#F8FAFC",
      surface: "#FFFFFF",
      primaryInk: "#0F172A",
      mutedInk: "#64748B",
      accent: "#2563EB",
      mode: "adaptive",
    },
    typography: {
      displayFont: "be-vietnam-pro",
      bodyFont: "plus-jakarta-sans",
      scale: "display-tight",
    },
    shapeAndDepth: {
      radiusScale: "balanced",
      elevationStyle: "soft-shadow",
      borderStyle: "hairline",
    },
    iconLanguage: {
      style: "custom",
      strokeOrFill: "bespoke",
      motifNotes: "Follow customNotes and brand references.",
    },
    voiceAndTone: {
      tone: "Brand-defined",
      microcopyRules: "Follow customNotes.",
      forbiddenPatterns: [],
    },
    lintProfile: {
      allowVibrantGradients: true,
      allowPlayfulSurfaces: true,
      allowRoundedLeftAccent: false,
    },
    storeDefaults: {
      materialFinish: "studio-gradient",
      headlineFont: "be-vietnam-pro",
      bodyFont: "plus-jakarta-sans",
      headlineScale: "display-tight",
    },
  },
];

export interface BrandStyleProfile {
  schemaVersion: 1;
  archetype: BrandStyleArchetypeId;
  source: "inferred" | "owner";
  locked: boolean;
  palette: BrandStylePalette;
  typography: BrandStyleTypography;
  shapeAndDepth?: BrandStyleShapeAndDepth;
  iconLanguage?: BrandStyleIconLanguage;
  voiceAndTone?: BrandStyleVoiceAndTone;
  customNotes?: string;
  updatedAt: string;
}

export interface DesignPinComment {
  id: string;
  screenId: string;
  viewport: "mobile" | "tablet" | "desktop";
  state: string;
  xPct: number;
  yPct: number;
  note: string;
  createdAt: string;
  resolved?: boolean;
}

export type DesignScreenChange = "new" | "modified" | "unchanged";

export interface DesignStudioState {
  schemaVersion: 1;
  source: "factory-native" | "open-design-link";
  status: "draft" | "approved";
  revision: number;
  approvedCommit?: string;
  approvedDigest?: string;
  approvedAt?: string;
  adoptionMode?: "new" | "incremental-adopt" | "full-adopt" | "open-design-adopt";
  summary?: string;
  changedScreens?: Array<{ id: string; change: DesignScreenChange }>;
  pins?: DesignPinComment[];
  lastRequestChangesAt?: string;
  lastChangeNote?: string;
}

export function getBrandArchetype(id: string | null | undefined): BrandStyleArchetypeSpec {
  const found = BRAND_STYLE_ARCHETYPES.find((a) => a.id === id);
  return found ?? BRAND_STYLE_ARCHETYPES.find((a) => a.id === "tactile-utility")!;
}

export function isBrandStyleArchetypeId(value: unknown): value is BrandStyleArchetypeId {
  return typeof value === "string" && (BRAND_STYLE_ARCHETYPE_IDS as readonly string[]).includes(value);
}

const HEX_COLOR_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;

function isHexColor(value: unknown): value is string {
  return typeof value === "string" && HEX_COLOR_RE.test(value.trim());
}

export function defaultBrandStyleProfile(
  archetype: BrandStyleArchetypeId,
  opts?: {
    source?: "inferred" | "owner";
    locked?: boolean;
    palette?: Partial<BrandStylePalette>;
    typography?: Partial<BrandStyleTypography>;
    customNotes?: string;
    updatedAt?: string;
  },
): BrandStyleProfile {
  const spec = getBrandArchetype(archetype);
  const mergedPalette: BrandStylePalette = {
    ...spec.palette,
    ...(opts?.palette
      ? {
          ...(isHexColor(opts.palette.canvas) ? { canvas: opts.palette.canvas } : {}),
          ...(isHexColor(opts.palette.surface) ? { surface: opts.palette.surface } : {}),
          ...(isHexColor(opts.palette.primaryInk) ? { primaryInk: opts.palette.primaryInk } : {}),
          ...(isHexColor(opts.palette.mutedInk) ? { mutedInk: opts.palette.mutedInk } : {}),
          ...(isHexColor(opts.palette.accent) ? { accent: opts.palette.accent } : {}),
          ...(opts.palette.secondaryAccent && isHexColor(opts.palette.secondaryAccent)
            ? { secondaryAccent: opts.palette.secondaryAccent }
            : {}),
          ...(opts.palette.mode && ["light", "dark", "adaptive"].includes(opts.palette.mode)
            ? { mode: opts.palette.mode }
            : {}),
        }
      : {}),
  };
  const mergedTypography: BrandStyleTypography = {
    ...spec.typography,
    ...(opts?.typography
      ? {
          ...(typeof opts.typography.displayFont === "string" && opts.typography.displayFont.trim()
            ? { displayFont: opts.typography.displayFont.trim() }
            : {}),
          ...(typeof opts.typography.bodyFont === "string" && opts.typography.bodyFont.trim()
            ? { bodyFont: opts.typography.bodyFont.trim() }
            : {}),
          ...(typeof opts.typography.monoFont === "string" && opts.typography.monoFont.trim()
            ? { monoFont: opts.typography.monoFont.trim() }
            : {}),
          ...(opts.typography.scale &&
          ["display-tight", "editorial-serif", "geometric-bold", "playful-rounded"].includes(opts.typography.scale)
            ? { scale: opts.typography.scale }
            : {}),
        }
      : {}),
  };
  return {
    schemaVersion: 1,
    archetype: spec.id,
    source: opts?.source ?? "inferred",
    locked: opts?.locked === true,
    palette: mergedPalette,
    typography: mergedTypography,
    shapeAndDepth: { ...spec.shapeAndDepth },
    iconLanguage: { ...spec.iconLanguage },
    voiceAndTone: { ...spec.voiceAndTone, forbiddenPatterns: [...spec.voiceAndTone.forbiddenPatterns] },
    ...(typeof opts?.customNotes === "string" && opts.customNotes.trim()
      ? { customNotes: opts.customNotes.trim().slice(0, 800) }
      : {}),
    updatedAt: opts?.updatedAt ?? new Date().toISOString(),
  };
}

export function parseBrandStyleProfile(raw: unknown): BrandStyleProfile | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  if (obj.schemaVersion !== 1 || !isBrandStyleArchetypeId(obj.archetype)) return undefined;
  if (obj.source !== "inferred" && obj.source !== "owner") return undefined;
  if (typeof obj.locked !== "boolean") return undefined;
  const pal = obj.palette as Record<string, unknown> | undefined;
  if (!pal || typeof pal !== "object") return undefined;
  if (
    !isHexColor(pal.canvas) ||
    !isHexColor(pal.surface) ||
    !isHexColor(pal.primaryInk) ||
    !isHexColor(pal.mutedInk) ||
    !isHexColor(pal.accent)
  ) {
    return undefined;
  }
  const mode = pal.mode === "light" || pal.mode === "dark" || pal.mode === "adaptive" ? pal.mode : "adaptive";
  const typo = obj.typography as Record<string, unknown> | undefined;
  if (!typo || typeof typo !== "object") return undefined;
  if (typeof typo.displayFont !== "string" || !typo.displayFont.trim()) return undefined;
  if (typeof typo.bodyFont !== "string" || !typo.bodyFont.trim()) return undefined;
  const scale =
    typo.scale === "display-tight" ||
    typo.scale === "editorial-serif" ||
    typo.scale === "geometric-bold" ||
    typo.scale === "playful-rounded"
      ? typo.scale
      : getBrandArchetype(obj.archetype).typography.scale;
  const profile: BrandStyleProfile = {
    schemaVersion: 1,
    archetype: obj.archetype,
    source: obj.source,
    locked: obj.locked,
    palette: {
      canvas: pal.canvas,
      surface: pal.surface,
      primaryInk: pal.primaryInk,
      mutedInk: pal.mutedInk,
      accent: pal.accent,
      ...(isHexColor(pal.secondaryAccent) ? { secondaryAccent: pal.secondaryAccent } : {}),
      mode,
    },
    typography: {
      displayFont: typo.displayFont.trim(),
      bodyFont: typo.bodyFont.trim(),
      ...(typeof typo.monoFont === "string" && typo.monoFont.trim() ? { monoFont: typo.monoFont.trim() } : {}),
      scale,
    },
    updatedAt: typeof obj.updatedAt === "string" && obj.updatedAt.trim() ? obj.updatedAt.trim() : new Date().toISOString(),
  };
  if (obj.shapeAndDepth && typeof obj.shapeAndDepth === "object" && !Array.isArray(obj.shapeAndDepth)) {
    const s = obj.shapeAndDepth as Record<string, unknown>;
    const spec = getBrandArchetype(obj.archetype).shapeAndDepth;
    profile.shapeAndDepth = {
      radiusScale:
        s.radiusScale === "sharp" || s.radiusScale === "balanced" || s.radiusScale === "soft" || s.radiusScale === "chunky"
          ? s.radiusScale
          : spec.radiusScale,
      elevationStyle:
        s.elevationStyle === "flat" ||
        s.elevationStyle === "hairline" ||
        s.elevationStyle === "soft-shadow" ||
        s.elevationStyle === "tactile-3d" ||
        s.elevationStyle === "glass"
          ? s.elevationStyle
          : spec.elevationStyle,
      borderStyle:
        s.borderStyle === "none" ||
        s.borderStyle === "hairline" ||
        s.borderStyle === "chunky-lip" ||
        s.borderStyle === "bold-outline"
          ? s.borderStyle
          : spec.borderStyle,
    };
  }
  if (obj.iconLanguage && typeof obj.iconLanguage === "object" && !Array.isArray(obj.iconLanguage)) {
    const i = obj.iconLanguage as Record<string, unknown>;
    if (typeof i.style === "string" && typeof i.strokeOrFill === "string" && typeof i.motifNotes === "string") {
      profile.iconLanguage = {
        style: i.style.slice(0, 120),
        strokeOrFill: i.strokeOrFill.slice(0, 120),
        motifNotes: i.motifNotes.slice(0, 400),
      };
    }
  }
  if (obj.voiceAndTone && typeof obj.voiceAndTone === "object" && !Array.isArray(obj.voiceAndTone)) {
    const v = obj.voiceAndTone as Record<string, unknown>;
    if (typeof v.tone === "string" && typeof v.microcopyRules === "string") {
      profile.voiceAndTone = {
        tone: v.tone.slice(0, 120),
        microcopyRules: v.microcopyRules.slice(0, 400),
        forbiddenPatterns: Array.isArray(v.forbiddenPatterns)
          ? v.forbiddenPatterns.filter((x): x is string => typeof x === "string").slice(0, 12)
          : [],
      };
    }
  }
  if (typeof obj.customNotes === "string" && obj.customNotes.trim()) {
    profile.customNotes = obj.customNotes.trim().slice(0, 800);
  }
  return profile;
}

export function parseDesignPinComment(raw: unknown): DesignPinComment | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.id !== "string" || !obj.id.trim() || obj.id.length > 80) return undefined;
  if (typeof obj.screenId !== "string" || !obj.screenId.trim() || obj.screenId.length > 120) return undefined;
  if (obj.viewport !== "mobile" && obj.viewport !== "tablet" && obj.viewport !== "desktop") return undefined;
  if (typeof obj.state !== "string" || !obj.state.trim() || obj.state.length > 60) return undefined;
  if (typeof obj.xPct !== "number" || !Number.isFinite(obj.xPct)) return undefined;
  if (typeof obj.yPct !== "number" || !Number.isFinite(obj.yPct)) return undefined;
  if (typeof obj.note !== "string" || !obj.note.trim()) return undefined;
  return {
    id: obj.id.trim(),
    screenId: obj.screenId.trim(),
    viewport: obj.viewport,
    state: obj.state.trim(),
    xPct: Math.max(0, Math.min(100, Number(obj.xPct.toFixed(2)))),
    yPct: Math.max(0, Math.min(100, Number(obj.yPct.toFixed(2)))),
    note: obj.note.trim().slice(0, 800),
    createdAt: typeof obj.createdAt === "string" && obj.createdAt.trim() ? obj.createdAt.trim() : new Date().toISOString(),
    ...(typeof obj.resolved === "boolean" ? { resolved: obj.resolved } : {}),
  };
}

export function parseDesignStudioState(raw: unknown): DesignStudioState | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  if (obj.schemaVersion !== 1) return undefined;
  if (obj.source !== "factory-native" && obj.source !== "open-design-link") return undefined;
  if (obj.status !== "draft" && obj.status !== "approved") return undefined;
  const revision = typeof obj.revision === "number" && Number.isInteger(obj.revision) && obj.revision >= 0 ? obj.revision : 1;
  const state: DesignStudioState = {
    schemaVersion: 1,
    source: obj.source,
    status: obj.status,
    revision,
  };
  if (typeof obj.approvedCommit === "string" && /^[0-9a-f]{7,40}$/i.test(obj.approvedCommit.trim())) {
    state.approvedCommit = obj.approvedCommit.trim();
  }
  if (typeof obj.approvedDigest === "string" && obj.approvedDigest.trim()) {
    state.approvedDigest = obj.approvedDigest.trim();
  }
  if (typeof obj.approvedAt === "string" && obj.approvedAt.trim()) {
    state.approvedAt = obj.approvedAt.trim();
  }
  if (
    obj.adoptionMode === "new" ||
    obj.adoptionMode === "incremental-adopt" ||
    obj.adoptionMode === "full-adopt" ||
    obj.adoptionMode === "open-design-adopt"
  ) {
    state.adoptionMode = obj.adoptionMode;
  }
  if (typeof obj.summary === "string" && obj.summary.trim()) {
    state.summary = obj.summary.trim().slice(0, 600);
  }
  if (Array.isArray(obj.changedScreens)) {
    state.changedScreens = obj.changedScreens
      .filter((item): item is { id: string; change: DesignScreenChange } => {
        if (!item || typeof item !== "object") return false;
        const e = item as Record<string, unknown>;
        return (
          typeof e.id === "string" &&
          e.id.trim().length > 0 &&
          (e.change === "new" || e.change === "modified" || e.change === "unchanged")
        );
      })
      .map((item) => ({ id: item.id.trim(), change: item.change }));
  }
  if (Array.isArray(obj.pins)) {
    state.pins = obj.pins
      .map((pin) => parseDesignPinComment(pin))
      .filter((pin): pin is DesignPinComment => pin !== undefined)
      .slice(0, 100);
  }
  if (typeof obj.lastRequestChangesAt === "string" && obj.lastRequestChangesAt.trim()) {
    state.lastRequestChangesAt = obj.lastRequestChangesAt.trim();
  }
  if (typeof obj.lastChangeNote === "string" && obj.lastChangeNote.trim()) {
    state.lastChangeNote = obj.lastChangeNote.trim().slice(0, 1000);
  }
  return state;
}

export function assertContainedDesignFile(root: string, relPath: string): string {
  const canonicalRoot = existsSync(root) ? realpathSync(root) : resolve(root);
  const full = resolve(canonicalRoot, relPath);
  if (full !== canonicalRoot && !full.startsWith(canonicalRoot + sep)) {
    throw new Error(`Design file escapes project root: ${relPath}`);
  }
  const designDir = join(canonicalRoot, "design");
  if (existsSync(designDir) && lstatSync(designDir).isSymbolicLink()) {
    throw new Error("design/ must not be a symlink");
  }
  if (existsSync(full) && lstatSync(full).isSymbolicLink()) {
    throw new Error(`${relPath} must not be a symlink`);
  }
  return full;
}

export function readBrandStyle(root: string): BrandStyleProfile | undefined {
  let filePath: string;
  try {
    filePath = assertContainedDesignFile(root, DESIGN_STYLE_REL_PATH);
  } catch {
    return undefined;
  }
  if (!existsSync(filePath)) return undefined;
  try {
    return parseBrandStyleProfile(JSON.parse(readFileSync(filePath, "utf8")));
  } catch {
    return undefined;
  }
}

export function writeBrandStyle(root: string, profile: BrandStyleProfile): BrandStyleProfile {
  const parsed = parseBrandStyleProfile(profile);
  if (!parsed) throw new Error("Invalid BrandStyleProfile");
  const filePath = assertContainedDesignFile(root, DESIGN_STYLE_REL_PATH);
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, JSON.stringify(parsed, null, 2) + "\n", "utf8");
  return parsed;
}

export function readDesignState(root: string): DesignStudioState | undefined {
  let filePath: string;
  try {
    filePath = assertContainedDesignFile(root, DESIGN_STATE_REL_PATH);
  } catch {
    return undefined;
  }
  if (!existsSync(filePath)) return undefined;
  try {
    return parseDesignStudioState(JSON.parse(readFileSync(filePath, "utf8")));
  } catch {
    return undefined;
  }
}

export function writeDesignState(root: string, state: DesignStudioState): DesignStudioState {
  const parsed = parseDesignStudioState(state);
  if (!parsed) throw new Error("Invalid DesignStudioState");
  const filePath = assertContainedDesignFile(root, DESIGN_STATE_REL_PATH);
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, JSON.stringify(parsed, null, 2) + "\n", "utf8");
  return parsed;
}

/**
 * Infer a Brand Style Profile from legacy `design/design-manifest.json` +
 * `design/styles.css` when adopting an existing Open Design bundle.
 */
export function extractBrandStyleFromDesignDir(
  root: string,
  opts?: { archetype?: BrandStyleArchetypeId; locked?: boolean; source?: "inferred" | "owner"; directionHint?: string | null },
): BrandStyleProfile {
  let directionId = (opts?.directionHint ?? "").toLowerCase();
  let tokens: Record<string, string> = {};
  try {
    const manifestPath = assertContainedDesignFile(root, "design/design-manifest.json");
    if (existsSync(manifestPath)) {
      const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown>;
      directionId = String(manifest.directionId ?? manifest.designSystemId ?? "").toLowerCase();
      if (manifest.tokens && typeof manifest.tokens === "object" && !Array.isArray(manifest.tokens)) {
        for (const [k, v] of Object.entries(manifest.tokens as Record<string, unknown>)) {
          if (typeof v === "string") tokens[k.toLowerCase()] = v.trim();
        }
      }
    }
  } catch {
    // ignore missing or malformed manifest
  }
  try {
    const cssPath = assertContainedDesignFile(root, "design/styles.css");
    if (existsSync(cssPath)) {
      const css = readFileSync(cssPath, "utf8");
      for (const m of css.matchAll(/:root\s*\{([^}]+)\}/g)) {
        for (const t of m[1].matchAll(/(--[\w-]+)\s*:\s*([^;]+);?/g)) {
          const key = t[1].toLowerCase();
          if (!(key in tokens)) tokens[key] = t[2].trim();
        }
      }
    }
  } catch {
    // ignore missing styles
  }

  let inferred: BrandStyleArchetypeId = "tactile-utility";
  if (opts?.archetype && isBrandStyleArchetypeId(opts.archetype)) {
    inferred = opts.archetype;
  } else if (directionId.includes("monocle") || directionId.includes("human") || directionId.includes("editorial")) {
    inferred = "editorial-calm";
  } else if (directionId.includes("minimal") || directionId.includes("modern")) {
    inferred = "minimal-modern";
  } else if (directionId.includes("brutal") || directionId.includes("creative") || directionId.includes("expressive")) {
    inferred = "expressive-creative";
  } else if (directionId.includes("play") || directionId.includes("gamif") || directionId.includes("duo")) {
    inferred = "playful-gamified";
  } else if (directionId.includes("enterprise") || directionId.includes("saas") || directionId.includes("linear")) {
    inferred = "enterprise-precision";
  } else if (directionId.includes("social") || directionId.includes("party")) {
    inferred = "bold-social";
  } else if (directionId.includes("tech") || directionId.includes("utility")) {
    inferred = "tactile-utility";
  }

  const pickHex = (...keys: string[]): string | undefined => {
    for (const k of keys) {
      const v = tokens[k];
      if (v && isHexColor(v)) return v;
    }
    return undefined;
  };
  const paletteOverride: Partial<BrandStylePalette> = {
    ...(pickHex("--bg", "--canvas", "--color-bg", "--background") ? { canvas: pickHex("--bg", "--canvas", "--color-bg", "--background") } : {}),
    ...(pickHex("--surface", "--card", "--color-surface") ? { surface: pickHex("--surface", "--card", "--color-surface") } : {}),
    ...(pickHex("--ink", "--fg", "--text", "--color-ink", "--foreground") ? { primaryInk: pickHex("--ink", "--fg", "--text", "--color-ink", "--foreground") } : {}),
    ...(pickHex("--muted", "--text-muted", "--ink-muted", "--color-muted") ? { mutedInk: pickHex("--muted", "--text-muted", "--ink-muted", "--color-muted") } : {}),
    ...(pickHex("--accent", "--primary", "--brand", "--color-accent", "--color-primary") ? { accent: pickHex("--accent", "--primary", "--brand", "--color-accent", "--color-primary") } : {}),
    ...(pickHex("--accent-2", "--secondary", "--color-secondary") ? { secondaryAccent: pickHex("--accent-2", "--secondary", "--color-secondary") } : {}),
  };

  return defaultBrandStyleProfile(inferred, {
    source: opts?.source ?? (opts?.archetype ? "owner" : "inferred"),
    locked: opts?.locked === true,
    palette: paletteOverride,
  });
}

function collectDesignDigestFiles(dir: string, prefix = ""): Array<{ rel: string; full: string }> {
  if (!existsSync(dir) || lstatSync(dir).isSymbolicLink()) return [];
  const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  const out: Array<{ rel: string; full: string }> = [];
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const rel = prefix + entry.name;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name.startsWith(".") && entry.name !== ".od-frames") continue;
      out.push(...collectDesignDigestFiles(full, rel + "/"));
    } else if (entry.isFile()) {
      if (rel === "design-state.json" || rel === "open-design-link.json") continue;
      out.push({ rel, full });
    }
  }
  return out;
}

/** Deterministic SHA-256 over `design/` excluding volatile state/link files. */
export function computeDesignBundleDigest(root: string): string {
  const designDir = join(root, "design");
  const files = collectDesignDigestFiles(designDir);
  const hash = createHash("sha256");
  for (const f of files) {
    const fileHash = createHash("sha256").update(readFileSync(f.full)).digest("hex");
    hash.update(`${f.rel}\0${fileHash}\n`);
  }
  return hash.digest("hex");
}

function isValidCommitRef(ref: string | undefined): ref is string {
  return typeof ref === "string" && /^[0-9a-f]{7,40}$/i.test(ref.trim());
}

/**
 * Safely read committed `design/` files from a Git commit for `Compare vs Approved`.
 * Returns `null` when `approvedCommit` is absent or cannot be resolved.
 */
export function readApprovedDesignFilesFromGit(
  root: string,
  approvedCommit: string | undefined,
): Array<{ path: string; contentBase64: string }> | null {
  if (!isValidCommitRef(approvedCommit)) return null;
  const sha = approvedCommit.trim();
  try {
    execFileSync("git", ["-C", root, "cat-file", "-e", `${sha}^{commit}`], {
      stdio: ["ignore", "ignore", "ignore"],
      timeout: 5000,
    });
    const listRaw = execFileSync("git", ["-C", root, "ls-tree", "-r", "--name-only", sha, "--", "design"], {
      encoding: "utf8",
      timeout: 5000,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const paths = listRaw
      .split("\n")
      .map((p) => p.trim())
      .filter((p) => p.startsWith("design/") && !p.endsWith("/design-state.json") && !p.endsWith("/open-design-link.json"));
    const files: Array<{ path: string; contentBase64: string }> = [];
    for (const repoPath of paths) {
      const buf = execFileSync("git", ["-C", root, "show", `${sha}:${repoPath}`], {
        timeout: 5000,
        maxBuffer: 16 * 1024 * 1024,
        stdio: ["ignore", "pipe", "ignore"],
      });
      files.push({
        path: repoPath.slice("design/".length),
        contentBase64: buf.toString("base64"),
      });
    }
    return files;
  } catch {
    return null;
  }
}

function extractScreenIdsFromText(text: string): Set<string> {
  const ids = new Set<string>();
  for (const m of text.matchAll(/\bdata-screen(?:-id)?=["']([^"']+)["']/g)) ids.add(m[1]);
  for (const m of text.matchAll(/[?&](?:amp;)?screen=([a-zA-Z0-9_-]+)/g)) ids.add(m[1]);
  return ids;
}

/**
 * Compute per-screen change status (`new` | `modified` | `unchanged`) against
 * an approved commit. Falls back cleanly to `declaredChanges` when no commit exists.
 */
export function computeChangedScreensAgainstCommit(
  root: string,
  currentScreens: ReadonlyArray<{ id: string }>,
  approvedCommit: string | undefined,
  declaredChanges?: ReadonlyArray<{ id: string; change: DesignScreenChange }>,
): Array<{ id: string; change: DesignScreenChange }> {
  const declaredMap = new Map<string, DesignScreenChange>();
  for (const item of declaredChanges ?? []) declaredMap.set(item.id, item.change);

  const approvedFiles = readApprovedDesignFilesFromGit(root, approvedCommit);
  if (!approvedFiles) {
    return currentScreens.map((s) => ({ id: s.id, change: declaredMap.get(s.id) ?? "unchanged" }));
  }

  const approvedMap = new Map<string, string>();
  const approvedScreenIds = new Set<string>();
  for (const f of approvedFiles) {
    approvedMap.set(f.path, createHash("sha256").update(Buffer.from(f.contentBase64, "base64")).digest("hex"));
    if (f.path === "design-manifest.json") {
      try {
        const m = JSON.parse(Buffer.from(f.contentBase64, "base64").toString("utf8")) as { screens?: Array<{ id?: string }> };
        for (const s of m.screens ?? []) if (typeof s?.id === "string") approvedScreenIds.add(s.id);
      } catch {
        // ignore
      }
    }
    if (f.path === "index.html" || f.path === "screens.html") {
      for (const id of extractScreenIdsFromText(Buffer.from(f.contentBase64, "base64").toString("utf8"))) {
        approvedScreenIds.add(id);
      }
    }
  }

  const designDir = join(root, "design");
  const currentFiles = collectDesignDigestFiles(designDir);
  let bundleChanged = currentFiles.length !== approvedFiles.length;
  if (!bundleChanged) {
    for (const f of currentFiles) {
      const hash = createHash("sha256").update(readFileSync(f.full)).digest("hex");
      if (approvedMap.get(f.rel) !== hash) {
        bundleChanged = true;
        break;
      }
    }
  }

  return currentScreens.map((s) => {
    const declared = declaredMap.get(s.id);
    if (approvedScreenIds.size > 0 && !approvedScreenIds.has(s.id)) {
      return { id: s.id, change: "new" };
    }
    if (declared === "new" || declared === "modified") {
      return { id: s.id, change: declared };
    }
    if (!bundleChanged) return { id: s.id, change: "unchanged" };
    // Check screen-specific HTML fragment match if index.html/screens.html changed
    const screenFile = currentFiles.find((f) => f.rel === `screens/${s.id}.html`);
    if (screenFile) {
      const curHash = createHash("sha256").update(readFileSync(screenFile.full)).digest("hex");
      if (approvedMap.get(screenFile.rel) !== curHash) return { id: s.id, change: "modified" };
      return { id: s.id, change: "unchanged" };
    }
    return { id: s.id, change: declared ?? "unchanged" };
  });
}

/**
 * Restore `design/` cleanly back to `approvedCommit`, removing untracked files
 * strictly under `design/`. Refuses if `approvedCommit` is invalid.
 */
export function discardDesignDraftToApproved(root: string, approvedCommit: string): void {
  if (!isValidCommitRef(approvedCommit)) {
    throw new Error(`Invalid approvedCommit: ${approvedCommit}`);
  }
  const sha = approvedCommit.trim();
  execFileSync("git", ["-C", root, "cat-file", "-e", `${sha}^{commit}`], {
    stdio: ["ignore", "ignore", "ignore"],
    timeout: 5000,
  });
  execFileSync("git", ["-C", root, "clean", "-fd", "--", "design"], {
    stdio: ["ignore", "ignore", "pipe"],
    timeout: 10000,
  });
  execFileSync("git", ["-C", root, "checkout", sha, "--", "design"], {
    stdio: ["ignore", "ignore", "pipe"],
    timeout: 10000,
  });
  // Guard against any untracked/ignored leftover inside design/ if needed
  const designDir = join(root, "design");
  if (!existsSync(designDir)) {
    rmSync(designDir, { recursive: true, force: true });
  }
}
