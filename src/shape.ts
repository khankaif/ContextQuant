import { autoFields, constantFields } from "./auto.ts";
import { o200k } from "./tokens.ts";

export type Json = null | boolean | number | string | Json[] | { [k: string]: Json };
type Obj = { [k: string]: Json };

export interface ShapeOptions {
  /**
   * Dotted paths to keep in each record (arrays are walked through), or "auto" to choose from the
   * data: short values stay; long text, machine links and nested ids are left out (see auto.ts).
   * Default: all.
   */
  fields?: string[] | "auto";
  /** Print fields that are the same in every record once, in a note, not in each row. Default: on with fields "auto". */
  hoist?: boolean;
  /** Index of the first record to show, for paging through a cut response. Default 0. */
  offset?: number;
  /** Hard cap on output tokens. Rows that don't fit are declared, never dropped silently. */
  maxTokens?: number;
  /** Name in the summary line. Default: the key holding the records. */
  label?: string;
  /** How the agent gets rows that were cut, e.g. `call again with cursor="…"`. */
  more?: string;
  /** How the agent gets a sibling value the summary line names only by its size (`facets=[20 items]`), given its key. */
  siblingMore?: (key: string) => string;
  /** Dotted paths to count values of, over every record (before any budget cut), so the model reads counts instead of counting. */
  counts?: string[];
  /** With fields "auto": string fields averaging more characters than this are left out. Default 200. */
  longText?: number;
}

export interface ShapeStats {
  records: number;
  shown: number;
  leftOut: string[];
  notInData: string[];
  /** Keys of sibling values named only by their size in the summary line. */
  siblings: string[];
  inputBytes: number;
  outputBytes: number;
}

export interface ShapeResult {
  text: string;
  /** Set when the input came back unchanged, with the reason. */
  passthrough?: "not_json" | "no_records" | "no_gain";
  stats?: ShapeStats;
}

const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * Shape a JSON tool result for an agent: keep the fields the task needs, drop empty
 * values, fit a token budget, and say in the output what was left out. One compact JSON record per line.
 * Fails open: anything it can't handle comes back unchanged.
 */
export function shape(input: string, opts: ShapeOptions = {}): ShapeResult {
  let root: Json;
  try {
    root = JSON.parse(input);
  } catch {
    return { text: input, passthrough: "not_json" };
  }
  const found = findRecords(root);
  if (!found) return { text: input, passthrough: "no_records" };

  const tok = o200k;
  const cleaned = found.records.map((r) => (clean(r) ?? {}) as Obj);
  const fields = opts.fields === "auto" ? autoFields(cleaned, opts.longText) : opts.fields?.length ? opts.fields : undefined;
  const constants = fields && (opts.hoist ?? opts.fields === "auto") ? constantFields(cleaned, fields) : {};
  const rowFields = fields?.filter((f) => !(f in constants));
  const picked = rowFields ? cleaned.map((r) => (pick(r, rowFields.map((f) => f.split("."))) ?? {}) as Obj) : cleaned;
  const { leftOut, notInData } = fields ? diffPaths(cleaned, fields) : { leftOut: [], notInData: [] };
  // Explicit fields already get "not in data"; when fields come from the data (or are all kept),
  // say which ones were empty everywhere, and that a field missing from one row is empty there.
  const fromData = opts.fields === "auto" || !fields;
  const empty = fromData ? emptyEverywhere(found.records, cleaned) : [];
  const ragged = fromData && hasRaggedRows(picked);

  const body = picked.map((r) => oneLine(JSON.stringify(r)));
  const total = body.length;
  const start = Math.min(Math.max(opts.offset ?? 0, 0), total);
  const rest = body.slice(start);
  const label = opts.label ?? found.key ?? "records";
  const siblings = Object.keys(found.meta).filter((k) => tooBig(found.meta[k]!));
  // A collapsed sibling gets its own "not shown" line when there is a way to fetch it, so it isn't named twice.
  const meta = Object.entries(found.meta)
    .filter(([k]) => !(opts.siblingMore && siblings.includes(k)))
    .map(([k, v]) => `${k}=${metaValue(v)}`);
  const countLines = (opts.counts ?? []).map((f) => countLine(cleaned, f, total)).filter((l) => l !== undefined);

  // Squeeze levels when the budget is tight: 0 everything, 1 field lists shortened to a number and
  // the ragged-row hint dropped, 2 count lines dropped too (and said so). Rows always go first.
  const notes = (n: number, level: number): string[] => {
    const which = start ? ` (records ${start + 1}–${start + n})` : "";
    const out = [`# ${label}: showing ${n} of ${total}${which}${meta.length ? ` · ${meta.join(" · ")}` : ""}`];
    const same = Object.entries(constants);
    if (same.length) out.push(`# same in every record: ${same.map(([k, v]) => `${k}=${JSON.stringify(v)}`).join(" · ")}`);
    if (empty.length) out.push(`# empty (null) in every record: ${level >= 1 ? `${empty.length} fields` : nameFields(empty)}`);
    if (ragged && level < 1) out.push("# a field missing from a row is empty (null) in that record");
    if (leftOut.length) out.push(`# left out fields: ${level >= 1 ? `${leftOut.length} (list too long for budget)` : nameFields(leftOut)}`);
    if (notInData.length) out.push(`# not in data (null or missing in every record): ${notInData.join(", ")}`);
    if (start + n < total) out.push(`# ${total - start - n} records not shown${opts.more ? ` · ${opts.more}` : ""}`);
    if (opts.siblingMore) for (const k of siblings) out.push(`# ${k}=${metaValue(found.meta[k]!)} not shown · ${opts.siblingMore(k)}`);
    if (level < 2) out.push(...countLines);
    else if (countLines.length) out.push(`# ${countLines.length} count lines left out for budget`);
    return out.map(oneLine);
  };
  const render = (n: number, level = 0) =>
    [...notes(n, level), ...rest.slice(0, n)].join("\n");

  let n = rest.length;
  let text: string;
  if (opts.maxTokens === undefined) {
    text = render(n);
    if (!fields && start === 0 && text.length >= input.length) return { text: input, passthrough: "no_gain" };
  } else {
    const max = opts.maxTokens;
    // Count each row once, take the prefix that fits, then verify the real total
    // (BPE can merge across lines, so the sum is close but not exact).
    let used = tok.count(notes(total, 0).join("\n"));
    n = 0;
    for (const line of rest) {
      used += tok.count(line) + 1;
      if (used > max) break;
      n++;
    }
    while (n > 0 && tok.count(render(n)) > max) n--;
    text = render(n);
    for (let level = 1; level <= 2 && tok.count(text) > max; level++) text = render(n, level);
    // One record bigger than the whole budget would never be shown, and the "more" hint would point
    // back at the same offset forever. Show it with its long strings cut to fit, and say so.
    // shortcut: show a prefix, add field pagination if callers need the suffix at the same budget.
    if (n === 0 && rest.length) {
      const row = picked[start] as Json;
      const longest = longestString(row);
      let [lo, hi] = [0, longest];
      while (lo <= hi) {
        const cap = (lo + hi) >> 1;
        const line = oneLine(JSON.stringify(mapStrings(row, (s) => (s.length > cap ? `${s.slice(0, cap)}…` : s))));
        const note = `# record ${start + 1} is larger than the budget: text values cut to ${cap} characters (longest is ${longest})`;
        const t = [...notes(1, 2), note, line].join("\n");
        if (tok.count(t) <= max) [text, n, lo] = [t, 1, cap + 1];
        else hi = cap - 1;
      }
    }
    // A tiny library budget can be shorter than even the fallback message.
    if (tok.count(text) > max) {
      n = 0;
      text = oneLine(`# ${label}: showing 0 of ${total}; budget too small${opts.more ? ` · ${opts.more}` : ", raise maxTokens"}`);
    }
  }

  return {
    text,
    stats: { records: total, shown: n, leftOut, notInData, siblings, inputBytes: input.length, outputBytes: text.length },
  };
}

/** A sibling value exactly as the upstream sent it, by its key in the summary line (`facets` in `facets=[20 items]`). */
export function sibling(input: string, key: string): Json | undefined {
  try {
    return findRecords(JSON.parse(input))?.raw.get(key);
  } catch {
    return undefined;
  }
}

// The record list is the largest array whose items are all objects, at most 3 levels deep.
// Everything outside it (total_count, next_cursor…) becomes meta, keyed by dotted path; empty values are dropped.
function findRecords(root: Json): { records: Obj[]; key?: string; meta: Obj; raw: Map<string, Json> } | undefined {
  let best: { records: Obj[]; path: string[] } | undefined;
  let table = 0; // longest array of arrays seen
  const visit = (v: Json, path: string[]) => {
    if (Array.isArray(v)) {
      if (v.length && v.every(Array.isArray)) table = Math.max(table, v.length);
      else if (v.length && v.every(isObj) && (!best || v.length > best.records.length)) best = { records: v as Obj[], path };
    } else if (isObj(v) && path.length < 3) {
      for (const [k, c] of Object.entries(v)) visit(c, [...path, k]);
    }
  };
  visit(root, []);
  // Rows without keys (a column list plus arrays of values: ClickHouse JSONCompact, Trino, Snowflake,
  // Databricks) would make the column list look like the records and hide the data behind its size.
  // Only when the array of arrays is at least as long as the record list: a short one next to real
  // records (a bounding box, a range) is just another sibling.
  if (!best || table >= best.records.length) return undefined;

  const meta: Obj = {};
  const raw = new Map<string, Json>(); // uncleaned, for contextquant_more's path
  let node: Json = root;
  for (let i = 0; i < best.path.length && isObj(node); i++) {
    const step = best.path[i]!;
    for (const [k, v] of Object.entries(node)) {
      const c = k === step ? undefined : clean(v);
      if (c === undefined) continue;
      const key = [...best.path.slice(0, i), k].join(".");
      meta[key] = c;
      raw.set(key, v);
    }
    node = node[step]!;
  }
  return { records: best.records, key: best.path.at(-1), meta, raw };
}

// Paths that are null, "", [] or {} wherever they appear and never hold a value anywhere.
function emptyEverywhere(raw: Obj[], cleaned: Obj[]): string[] {
  const empties = new Set<string>();
  const walkRaw = (v: Json, path: string[]) => {
    if (clean(v) === undefined) {
      if (path.length) empties.add(path.join("."));
    } else if (Array.isArray(v)) v.forEach((x) => walkRaw(x, path));
    else if (isObj(v)) for (const [k, c] of Object.entries(v)) walkRaw(c, [...path, k]);
  };
  const filled = new Set<string>();
  const walkFilled = (v: Json, path: string[]) => {
    if (Array.isArray(v)) v.forEach((x) => walkFilled(x, path));
    else if (isObj(v)) for (const [k, c] of Object.entries(v)) walkFilled(c, [...path, k]);
    else for (let i = 1; i <= path.length; i++) filled.add(path.slice(0, i).join("."));
  };
  raw.forEach((r) => walkRaw(r, []));
  cleaned.forEach((r) => walkFilled(r, []));
  return [...empties].filter((p) => !filled.has(p));
}

// True when some row lacks a field another row has (after empty values were dropped).
function hasRaggedRows(rows: Obj[]): boolean {
  const keys = rows.map((r) => {
    const out: string[] = [];
    const walk = (v: Json, path: string) => {
      if (isObj(v)) for (const [k, c] of Object.entries(v)) walk(c, path ? `${path}.${k}` : k);
      else out.push(path);
    };
    walk(r, "");
    return new Set(out);
  });
  const all = new Set(keys.flatMap((k) => [...k]));
  return keys.some((k) => k.size < all.size);
}

// Drop null, "", [] and {} recursively. Inside arrays an emptied item becomes null to keep positions.
function clean(v: Json): Json | undefined {
  if (v === null || v === "") return undefined;
  if (Array.isArray(v)) {
    const a = v.map((x) => clean(x) ?? null);
    return a.some((x) => x !== null) ? a : undefined;
  }
  if (isObj(v)) {
    const o: Obj = {};
    for (const [k, c] of Object.entries(v)) {
      const x = clean(c);
      if (x !== undefined) o[k] = x;
    }
    return Object.keys(o).length ? o : undefined;
  }
  return v;
}

// Keep only `paths`. Arrays are transparent: `a.b` keeps `b` in every item of array `a`.
// Output keeps the input's key order, so it doesn't depend on the order fields were asked in.
function pick(v: Json, paths: string[][]): Json | undefined {
  if (paths.some((p) => p.length === 0)) return v;
  if (Array.isArray(v)) {
    const a = v.map((x) => pick(x, paths) ?? null);
    return a.some((x) => x !== null) ? a : undefined;
  }
  if (!isObj(v)) return undefined;
  const out: Obj = {};
  for (const [k, c] of Object.entries(v)) {
    const sub = paths.map((p) => under(p, k)).filter((p) => p !== undefined);
    if (!sub.length) continue;
    const x = pick(c, sub);
    if (x !== undefined) out[k] = x;
  }
  return Object.keys(out).length ? out : undefined;
}

// Paths are dotted, but a key can hold dots itself ("log.level", "app.kubernetes.io/name"), so a
// path matches a key when they agree on every segment both have. Returns the rest of the path.
function under(path: string[], key: string): string[] | undefined {
  const ks = key.split(".");
  return ks.every((s, i) => i >= path.length || path[i] === s) ? path.slice(ks.length) : undefined;
}

// Which leaf paths in the data were dropped (collapsed to the highest fully-dropped
// parent), and which requested fields don't exist in the data at all.
function diffPaths(records: Obj[], fields: string[]): { leftOut: string[]; notInData: string[] } {
  type Node = { kids: Map<string, Node>; kept: boolean };
  const tree: Node = { kids: new Map(), kept: false };
  const leaves = new Set<string>();
  const covers = (f: string, leaf: string) => leaf === f || leaf.startsWith(`${f}.`);

  const walk = (v: Json, path: string[]) => {
    if (Array.isArray(v)) return v.forEach((x) => walk(x, path));
    if (isObj(v) && Object.keys(v).length) return Object.entries(v).forEach(([k, c]) => walk(c, [...path, k]));
    const leaf = path.join(".");
    if (leaves.has(leaf)) return;
    leaves.add(leaf);
    const kept = fields.some((f) => covers(f, leaf));
    let node = tree;
    for (const k of path) {
      if (!node.kids.has(k)) node.kids.set(k, { kids: new Map(), kept: false });
      node = node.kids.get(k)!;
      node.kept ||= kept;
    }
  };
  records.forEach((r) => walk(r, []));

  const leftOut: string[] = [];
  const collapse = (node: Node, prefix: string) => {
    for (const [k, kid] of node.kids) {
      const p = prefix ? `${prefix}.${k}` : k;
      if (!kid.kept) leftOut.push(p);
      else collapse(kid, p);
    }
  };
  collapse(tree, "");
  const notInData = fields.filter((f) => ![...leaves].some((l) => covers(f, l)));
  return { leftOut, notInData };
}

// Name the left-out fields an agent could ask about; only count API links and internal ids
// (url, html_url, node_id…), which on GitHub are half the list and never answer a question.
function nameFields(paths: string[]): string {
  const noise = (p: string) => /(?:^|_)(?:url|id)$/i.test(p.slice(p.lastIndexOf(".") + 1));
  const named = paths.filter((p) => !noise(p));
  const n = paths.length - named.length;
  return [...named, ...(n ? [`+${n} URL/ID fields`] : [])].join(", ");
}

// "# count by <path> (all N records in this response): value k · …", most common first.
// "in this response" because N is one page, not the API's total_count.
function countLine(records: Obj[], path: string, total: number): string | undefined {
  const tally = new Map<string, number>();
  const leaves = (v: Json | undefined, p: string[], out: Set<string>): Set<string> => {
    if (Array.isArray(v)) v.forEach((x) => leaves(x, p, out));
    else if (p.length === 0) { if (v !== undefined && v !== null && typeof v !== "object") out.add(String(v)); }
    else if (isObj(v)) {
      for (const [k, c] of Object.entries(v)) {
        const rest = under(p, k);
        if (rest) leaves(c, rest, out);
      }
    }
    return out;
  };
  // Each record counts once per distinct value.
  for (const r of records) for (const v of leaves(r, path.split("."), new Set())) tally.set(v, (tally.get(v) ?? 0) + 1);
  if (!tally.size) return undefined;
  const top = [...tally].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const shown = top.slice(0, 20).map(([v, k]) => `${v} ${k}`);
  if (top.length > 20) shown.push(`+${top.length - 20} more values`);
  return `# count by ${path} (all ${total} records in this response): ${shown.join(" · ")}`;
}

// Sibling values (total_count, next_cursor…) go in the summary line as JSON. A big one (a second
// list, facets) would eat the budget meant for records, so it's only named with its size.
const tooBig = (v: Json) => !!v && typeof v === "object" && JSON.stringify(v).length > 120;
function metaValue(v: Json): string {
  if (!tooBig(v)) return JSON.stringify(v);
  return Array.isArray(v) ? `[${v.length} items]` : `{${Object.keys(v!).length} keys}`;
}

// Notes are the trusted channel, so data printed there (key names, counted values, tool names) must
// not start a line of its own. Escapes control characters and Unicode line breaks as \uXXXX, which
// also keeps JSON rows valid JSON.
const oneLine = (s: string) =>
  s.replace(/[\u0000-\u001f\u007f\u0085\u2028\u2029]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);

function longestString(v: Json): number {
  if (typeof v === "string") return v.length;
  if (Array.isArray(v)) return Math.max(0, ...v.map(longestString));
  if (isObj(v)) return Math.max(0, ...Object.values(v).map(longestString));
  return 0;
}

function mapStrings(v: Json, fn: (s: string) => string): Json {
  if (typeof v === "string") return fn(v);
  if (Array.isArray(v)) return v.map((x) => mapStrings(x, fn));
  if (isObj(v)) return Object.fromEntries(Object.entries(v).map(([k, c]) => [k, mapStrings(c, fn)]));
  return v;
}
