/** A path-segment-safe identifier: shared by Project slugs, and Open Design project ids. */
export function safeId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(value) &&
    value !== ".."
  );
}

export const MCP_NAME_MAX_CHARS = 128;

const MCP_ASCII_CONTROL_RE = /[\u0000-\u001f\u007f]/;
const UNSAFE_MCP_NAMES = new Set([
  "__proto__",
  "constructor",
  "prototype",
  "paseo_factory",
  "paseo-factory",
]);
const MCP_FIRST_SEGMENT_RE = /^@?[A-Za-z0-9][A-Za-z0-9._:-]*$/;
const MCP_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;

/** Canonical MCP server name check: allows scoped (`@org/srv`) & namespaced (`ns:srv`), forbids traversal/backslashes/whitespace/unsafe keys. */
export function isValidMcpName(value: unknown): value is string {
  if (typeof value !== "string") return false;
  if (MCP_ASCII_CONTROL_RE.test(value)) return false;
  if (value !== value.trim()) return false;
  if (value.length === 0 || value.length > MCP_NAME_MAX_CHARS) return false;
  if (UNSAFE_MCP_NAMES.has(value) || UNSAFE_MCP_NAMES.has(value.toLowerCase())) return false;
  if (value.includes("..") || value.includes("\\")) return false;
  const segments = value.split("/");
  if (!MCP_FIRST_SEGMENT_RE.test(segments[0] ?? "")) return false;
  for (let i = 1; i < segments.length; i += 1) {
    if (!MCP_SEGMENT_RE.test(segments[i] ?? "")) return false;
  }
  return true;
}

/** Trim-and-validate MCP server name for write mutators & setup/RPC inputs (rejects control chars before trimming). */
export function normalizeMcpName(value: unknown): string | null {
  if (typeof value !== "string" || MCP_ASCII_CONTROL_RE.test(value)) return null;
  const trimmed = value.trim();
  return isValidMcpName(trimmed) ? trimmed : null;
}
