/**
 * Zero-dependency Pure-TS Okapi BM25 tool discovery, multi-query merging,
 * and round-robin server selection for Helper Code Mode (ADR 0084).
 *
 * No external runtime dependencies; safe for esbuild CJS server bundling.
 */
import { resolveJsonPointer, toValidIdent } from "./codemode-declarations.ts";

export const BM25_K1 = 1.2;
export const BM25_B = 0.75;
export const NAME_WEIGHT = 3.0;
export const NAMESPACE_WEIGHT = 0.5;

const STOP_WORDS: ReadonlySet<string> = new Set([
  "a",
  "an",
  "the",
  "and",
  "or",
  "of",
  "to",
  "in",
  "on",
  "for",
  "with",
  "by",
  "from",
  "is",
  "are",
  "be",
  "as",
  "at",
  "it",
  "this",
  "that",
]);

export interface DiscoverableToolDef {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
}

export interface DiscoverableToolEntry {
  server: string;
  tool: DiscoverableToolDef;
}

export interface RankedToolMatch<T extends DiscoverableToolEntry = DiscoverableToolEntry> {
  entry: T;
  score: number;
  exactMatch: boolean;
  coveredTerms: number;
}

function canonicalKey(name: string): string {
  return name.trim().toLowerCase().replace(/[^a-z0-9_$]/g, "_");
}

function stemToken(token: string): string {
  if (/^\d+$/.test(token)) return token;
  if (token.length > 4 && token.endsWith("ies")) {
    return `${token.slice(0, -3)}y`;
  }
  if (
    token.length > 4 &&
    (token.endsWith("sses") ||
      token.endsWith("xes") ||
      token.endsWith("zes") ||
      token.endsWith("ches") ||
      token.endsWith("shes"))
  ) {
    return token.slice(0, -2);
  }
  if (
    token.length > 3 &&
    token.endsWith("s") &&
    !token.endsWith("ss") &&
    !token.endsWith("us") &&
    !token.endsWith("is")
  ) {
    return token.slice(0, -1);
  }
  return token;
}

export function tokenizeText(text: string): string[] {
  if (!text) return [];
  const split = text
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .replace(/[^a-zA-Z0-9]+/g, " ")
    .toLowerCase()
    .trim();
  if (!split) return [];

  const tokens: string[] = [];
  for (const raw of split.split(/\s+/)) {
    if (!raw) continue;
    const isNumeric = /^\d+$/.test(raw);
    if (!isNumeric && raw.length < 2) continue;
    if (STOP_WORDS.has(raw)) continue;
    tokens.push(stemToken(raw));
  }
  return tokens;
}

export function extractSchemaSearchText(
  schema: unknown,
  rootSchema: unknown = schema,
  seen: Set<object> = new Set(),
  depth = 0,
): string {
  if (!schema || typeof schema !== "object" || depth > 6) return "";
  if (Array.isArray(schema)) {
    const items: string[] = [];
    for (const item of schema) {
      const part = extractSchemaSearchText(item, rootSchema, seen, depth + 1);
      if (part) items.push(part);
    }
    return items.join(" ");
  }

  const s = schema as Record<string, unknown>;
  if (seen.has(s)) return "";
  seen.add(s);

  const chunks: string[] = [];
  try {
    if (typeof s.$ref === "string") {
      const target = resolveJsonPointer(rootSchema, s.$ref);
      if (target && typeof target === "object" && !seen.has(target)) {
        const refText = extractSchemaSearchText(target, rootSchema, seen, depth + 1);
        if (refText) chunks.push(refText);
      }
    }

    if (typeof s.title === "string" && s.title.trim()) chunks.push(s.title);
    if (typeof s.description === "string" && s.description.trim()) chunks.push(s.description);

    if (Object.hasOwn(s, "const")) {
      const c = s.const;
      if (typeof c === "string" || typeof c === "number" || typeof c === "boolean") {
        chunks.push(String(c));
      }
    }

    if (Array.isArray(s.enum)) {
      for (const v of s.enum) {
        if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") {
          chunks.push(String(v));
        }
      }
    }

    if (s.properties && typeof s.properties === "object" && !Array.isArray(s.properties)) {
      for (const [propName, propSchema] of Object.entries(s.properties as Record<string, unknown>)) {
        chunks.push(propName);
        const sub = extractSchemaSearchText(propSchema, rootSchema, seen, depth + 1);
        if (sub) chunks.push(sub);
      }
    }

    if (s.items !== undefined) {
      const sub = extractSchemaSearchText(s.items, rootSchema, seen, depth + 1);
      if (sub) chunks.push(sub);
    }
    if (s.additionalProperties && typeof s.additionalProperties === "object") {
      const sub = extractSchemaSearchText(s.additionalProperties, rootSchema, seen, depth + 1);
      if (sub) chunks.push(sub);
    }
    for (const key of ["allOf", "anyOf", "oneOf"] as const) {
      const arr = s[key];
      if (Array.isArray(arr)) {
        for (const branch of arr) {
          const sub = extractSchemaSearchText(branch, rootSchema, seen, depth + 1);
          if (sub) chunks.push(sub);
        }
      }
    }
  } finally {
    seen.delete(s);
  }

  return chunks.join(" ");
}

function countTermFreqs(tokens: readonly string[]): Map<string, number> {
  const tf = new Map<string, number>();
  for (const tok of tokens) {
    tf.set(tok, (tf.get(tok) ?? 0) + 1);
  }
  return tf;
}

function fieldBm25(
  tf: number,
  dl: number,
  avgdl: number,
  idf: number,
  weight: number,
): number {
  if (tf <= 0 || dl <= 0 || avgdl <= 0) return 0;
  const denom = tf + BM25_K1 * (1 - BM25_B + BM25_B * (dl / avgdl));
  return weight * idf * ((tf * (BM25_K1 + 1)) / denom);
}

function isExactToolMatch(server: string, toolName: string, query: string): boolean {
  const norm = query.trim().toLowerCase();
  if (!norm) return false;
  const rawTool = toolName.trim().toLowerCase();
  const identTool = toValidIdent(toolName).toLowerCase();
  const canonTool = canonicalKey(toolName);
  const canonQuery = canonicalKey(norm);

  if (
    rawTool === norm ||
    identTool === norm ||
    canonTool === norm ||
    (!/\s/.test(norm) && /[a-z0-9]/.test(canonQuery) && canonTool === canonQuery)
  ) {
    return true;
  }

  const qualifiedRaw = `${server}.${toolName}`.toLowerCase();
  const qualifiedIdent = `${toValidIdent(server)}.${toValidIdent(toolName)}`.toLowerCase();
  return qualifiedRaw === norm || qualifiedIdent === norm;
}

export function rankToolsBm25<T extends DiscoverableToolEntry>(
  entries: readonly T[],
  query: string,
): RankedToolMatch<T>[] {
  if (entries.length === 0) return [];
  const trimmedQuery = query.trim();
  if (!trimmedQuery) return [];

  const queryTerms = [...new Set(tokenizeText(trimmedQuery))];
  const docs = entries.map((entry) => {
    const nameTokens = tokenizeText(entry.tool.name);
    const nsTokens = tokenizeText(entry.server);
    const schemaText = [
      extractSchemaSearchText(entry.tool.inputSchema),
      extractSchemaSearchText(entry.tool.outputSchema),
    ]
      .filter(Boolean)
      .join(" ");
    const bodyTokens = tokenizeText(`${entry.tool.description ?? ""} ${schemaText}`);

    const nameTf = countTermFreqs(nameTokens);
    const nsTf = countTermFreqs(nsTokens);
    const bodyTf = countTermFreqs(bodyTokens);
    const allTerms = new Set<string>([...nameTf.keys(), ...nsTf.keys(), ...bodyTf.keys()]);

    return {
      entry,
      nameTokens,
      nsTokens,
      bodyTokens,
      nameTf,
      nsTf,
      bodyTf,
      allTerms,
    };
  });

  const N = docs.length;
  const avgNameDl = docs.reduce((acc, d) => acc + d.nameTokens.length, 0) / N || 1;
  const avgNsDl = docs.reduce((acc, d) => acc + d.nsTokens.length, 0) / N || 1;
  const avgBodyDl = docs.reduce((acc, d) => acc + d.bodyTokens.length, 0) / N || 1;

  const idfs = new Map<string, number>();
  for (const term of queryTerms) {
    let df = 0;
    for (const d of docs) {
      if (d.allTerms.has(term)) df += 1;
    }
    idfs.set(term, Math.log(1 + (N - df + 0.5) / (df + 0.5)));
  }

  const queryTermSet = new Set(queryTerms);
  const ranked: RankedToolMatch<T>[] = [];

  for (const doc of docs) {
    const exactMatch = isExactToolMatch(doc.entry.server, doc.entry.tool.name, trimmedQuery);
    let coveredTerms = 0;
    let score = 0;

    for (const term of queryTerms) {
      const idf = idfs.get(term) ?? 0;
      const inDoc = doc.allTerms.has(term);
      if (inDoc) coveredTerms += 1;
      score += fieldBm25(doc.nameTf.get(term) ?? 0, doc.nameTokens.length, avgNameDl, idf, NAME_WEIGHT);
      score += fieldBm25(doc.nsTf.get(term) ?? 0, doc.nsTokens.length, avgNsDl, idf, NAMESPACE_WEIGHT);
      score += fieldBm25(doc.bodyTf.get(term) ?? 0, doc.bodyTokens.length, avgBodyDl, idf, 1.0);
    }

    if (
      doc.nameTokens.length > 0 &&
      queryTermSet.size > 0 &&
      doc.nameTokens.every((t) => queryTermSet.has(t))
    ) {
      score += NAME_WEIGHT;
    }

    if (!exactMatch && coveredTerms === 0) continue;
    ranked.push({
      entry: doc.entry,
      score,
      exactMatch,
      coveredTerms,
    });
  }

  ranked.sort((a, b) => {
    if (a.exactMatch !== b.exactMatch) return a.exactMatch ? -1 : 1;
    if (a.coveredTerms !== b.coveredTerms) return b.coveredTerms - a.coveredTerms;
    if (a.score !== b.score) return b.score - a.score;
    if (a.entry.server !== b.entry.server) return a.entry.server < b.entry.server ? -1 : 1;
    if (a.entry.tool.name !== b.entry.tool.name) {
      return a.entry.tool.name < b.entry.tool.name ? -1 : 1;
    }
    return 0;
  });

  return ranked;
}

export function searchToolsMultiQuery<T extends DiscoverableToolEntry>(
  entries: readonly T[],
  queries: readonly string[],
  limit: number,
): { matched: T[]; totalMatched: number } {
  const cleanQueries = queries.map((q) => q.trim()).filter(Boolean);
  if (cleanQueries.length === 0 || entries.length === 0) {
    return { matched: [], totalMatched: 0 };
  }

  const maxOut = Math.max(0, Math.floor(limit));
  const perQuery = cleanQueries.map((q) => rankToolsBm25(entries, q));
  const maxRankLen = perQuery.reduce((m, list) => Math.max(m, list.length), 0);

  const seen = new Set<T>();
  const merged: T[] = [];
  for (let rank = 0; rank < maxRankLen; rank += 1) {
    for (const list of perQuery) {
      if (rank >= list.length) continue;
      const entry = list[rank]!.entry;
      if (!seen.has(entry)) {
        seen.add(entry);
        merged.push(entry);
      }
    }
  }

  return {
    matched: merged.slice(0, maxOut),
    totalMatched: merged.length,
  };
}

export function selectRoundRobinTools<T extends DiscoverableToolEntry>(
  entries: readonly T[],
  limit: number,
): T[] {
  const maxOut = Math.max(0, Math.floor(limit));
  if (maxOut === 0 || entries.length === 0) return [];

  const buckets = new Map<string, T[]>();
  for (const entry of entries) {
    let list = buckets.get(entry.server);
    if (!list) {
      list = [];
      buckets.set(entry.server, list);
    }
    list.push(entry);
  }

  const lists = [...buckets.values()];
  const out: T[] = [];
  for (let idx = 0; out.length < maxOut; idx += 1) {
    let progressed = false;
    for (const list of lists) {
      if (idx < list.length) {
        out.push(list[idx]!);
        progressed = true;
        if (out.length >= maxOut) break;
      }
    }
    if (!progressed) break;
  }
  return out;
}

export function formatServerInventoryHeader(
  entries: readonly DiscoverableToolEntry[],
): string {
  if (entries.length === 0) return "";
  const counts = new Map<string, number>();
  for (const entry of entries) {
    counts.set(entry.server, (counts.get(entry.server) ?? 0) + 1);
  }
  const parts = [...counts.entries()].map(
    ([server, count]) => `${server} (${count === 1 ? "1 tool" : `${count} tools`})`,
  );
  return `// Servers: ${parts.join(", ")}`;
}
