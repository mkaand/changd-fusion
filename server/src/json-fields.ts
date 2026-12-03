// A deliberately small, non-executable JSON-path subset for API monitors:
// $.Status, $.Answer[*].data, $.items[0].name, $["key.with.dots"].
// No filters, predicates, recursive selectors, expressions or user code.
export type JsonArrayOrder = "unordered" | "ordered";
type Token = { kind: "key"; name: string } | { kind: "index"; index: number } | { kind: "wildcard" };

export function parseJsonPath(path: string): Token[] {
  if (typeof path !== "string" || path.length < 1 || path.length > 240 || !path.startsWith("$"))
    throw Error("invalid_json_path");
  const tokens: Token[] = [];
  let remaining = path.slice(1);
  while (remaining) {
    if (tokens.length >= 24) throw Error("invalid_json_path");
    const dot = /^\.[A-Za-z_$][A-Za-z0-9_$-]*/.exec(remaining);
    if (dot) {
      tokens.push({ kind: "key", name: dot[0].slice(1) });
      remaining = remaining.slice(dot[0].length);
      continue;
    }
    const quoted = /^\[("(?:[^"\\]|\\.)*")\]/.exec(remaining);
    if (quoted) {
      let name: unknown;
      try { name = JSON.parse(quoted[1]); } catch { throw Error("invalid_json_path"); }
      if (typeof name !== "string" || name.length > 120 || !name) throw Error("invalid_json_path");
      tokens.push({ kind: "key", name });
      remaining = remaining.slice(quoted[0].length);
      continue;
    }
    const index = /^\[(0|[1-9][0-9]{0,5})\]/.exec(remaining);
    if (index) {
      tokens.push({ kind: "index", index: Number(index[1]) });
      remaining = remaining.slice(index[0].length);
      continue;
    }
    if (remaining.startsWith("[*]")) {
      tokens.push({ kind: "wildcard" });
      remaining = remaining.slice(3);
      continue;
    }
    throw Error("invalid_json_path");
  }
  return tokens;
}
export function validJsonPath(path: string): boolean {
  try { parseJsonPath(path); return true; } catch { return false; }
}

export function stableJSON(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableJSON);
  if (value !== null && typeof value === "object")
    return Object.fromEntries(Object.keys(value).sort().map(key =>
      [key, stableJSON((value as Record<string, unknown>)[key])]));
  return value;
}

export class JsonSelectionError extends Error {
  code = "json_selection_missing_path";
  constructor() { super("Selected JSON path is missing or has changed shape"); }
}

function readPath(json: unknown, tokens: Token[]): unknown[] {
  let nodes: unknown[] = [json];
  let emptyArray = false;
  for (const token of tokens) {
    if (!nodes.length && emptyArray) continue;
    const next: unknown[] = [];
    let emptyHere = false;
    for (const node of nodes) {
      if (token.kind === "key" && node !== null && typeof node === "object"
          && !Array.isArray(node) && Object.hasOwn(node, token.name)) {
        next.push((node as Record<string, unknown>)[token.name]);
      } else if (token.kind === "index" && Array.isArray(node) && token.index < node.length) {
        next.push(node[token.index]);
      } else if (token.kind === "wildcard" && Array.isArray(node)) {
        if (node.length === 0) emptyHere = true;
        next.push(...node);
      }
    }
    if (!next.length && !emptyHere && !emptyArray) throw new JsonSelectionError();
    nodes = next;
    emptyArray = !next.length && (emptyArray || emptyHere);
  }
  return nodes;
}

export function selectJsonFields(
  json: unknown, paths: readonly string[], arrayOrder: JsonArrayOrder = "unordered",
): Record<string, unknown> {
  if (!paths.length || paths.length > 20 || new Set(paths).size !== paths.length)
    throw Error("invalid_json_selection");
  const result: Record<string, unknown> = {};
  for (const path of [...paths].sort()) {
    const tokens = parseJsonPath(path);
    const selected = readPath(json, tokens);
    const normalized = selected.map(stableJSON);
    if (tokens.some(token => token.kind === "wildcard")) {
      const encoded = normalized.map(value => JSON.stringify(value));
      // In set mode, TTL changes and DNS answer order cannot perturb a
      // selection that contains only $.Answer[*].data.
      const values = arrayOrder === "ordered" ? encoded :
        [...new Set(encoded)].sort();
      result[path] = values.map(value => JSON.parse(value));
    } else {
      result[path] = normalized.length === 1 ? normalized[0] : normalized;
    }
  }
  return result;
}
