/**
 * Local in-memory Workers Analytics Engine (WAE) emulator for Vitest and `bun run dev`.
 *
 * Production NEVER uses this module: it is only active when `LOCAL_WAE_EMULATOR === "true"`
 * and real Cloudflare WAE SQL credentials (`CF_ANALYTICS_API_TOKEN`) are not configured.
 *
 * Implements the ClickHouse/WAE SQL subset used by Capve (`SELECT`, `WHERE`, `GROUP BY`,
 * `ORDER BY`, `LIMIT`/`OFFSET`, `SUM`, `COUNT`, `COUNT(DISTINCT ...)`, `MIN`, `MAX`, `AVG`,
 * `if`, `intDiv`, `toDateTime`, `formatDateTime`, `_sample_interval`) and enforces key
 * Cloudflare WAE SQL constraints (no standalone `NULL` in `if()`, aliased columns in
 * `ORDER BY`/`GROUP BY`) so regressions fail fast in tests.
 */

export type LocalWaePoint = {
  index1: string;
  blobs: string[];
  doubles: number[];
  _sample_interval: number;
  timestamp: number;
};

const STORE_KEY = "__capve_local_wae_store__";

function getStore(): Map<string, LocalWaePoint[]> {
  const g = globalThis as Record<string, unknown>;
  let store = g[STORE_KEY] as Map<string, LocalWaePoint[]> | undefined;
  if (!store) {
    store = new Map();
    g[STORE_KEY] = store;
  }
  return store;
}

export function resetLocalWaeStore(): void {
  getStore().clear();
}

export function localWaeStoreSnapshot(): Map<string, LocalWaePoint[]> {
  const snap = new Map<string, LocalWaePoint[]>();
  for (const [k, arr] of getStore()) {
    snap.set(
      k,
      arr.map((p) => ({
        index1: p.index1,
        blobs: [...p.blobs],
        doubles: [...p.doubles],
        _sample_interval: p._sample_interval,
        timestamp: p.timestamp,
      })),
    );
  }
  return snap;
}

export function localWaeStoreRestore(snapshot: Map<string, LocalWaePoint[]>): void {
  const store = getStore();
  store.clear();
  for (const [k, arr] of snapshot) {
    store.set(
      k,
      arr.map((p) => ({
        index1: p.index1,
        blobs: [...p.blobs],
        doubles: [...p.doubles],
        _sample_interval: p._sample_interval,
        timestamp: p.timestamp,
      })),
    );
  }
}

export function localWaeWriteDataPoint(
  dataset: string,
  point: AnalyticsEngineDataPoint,
  sampleInterval = 1,
): void {
  const store = getStore();
  let rows = store.get(dataset);
  if (!rows) {
    rows = [];
    store.set(dataset, rows);
  }
  const index1 = point.indexes?.[0] == null ? "" : String(point.indexes[0]);
  const blobs = new Array<string>(20).fill("");
  if (point.blobs) {
    for (let i = 0; i < Math.min(20, point.blobs.length); i++) {
      const v = point.blobs[i];
      if (v == null) blobs[i] = "";
      else if (typeof v === "string") blobs[i] = v;
      else blobs[i] = new TextDecoder().decode(v instanceof ArrayBuffer ? new Uint8Array(v) : v);
    }
  }
  const doubles = new Array<number>(20).fill(0);
  if (point.doubles) {
    for (let i = 0; i < Math.min(20, point.doubles.length); i++) {
      const n = Number(point.doubles[i]);
      doubles[i] = Number.isFinite(n) ? n : 0;
    }
  }
  const ts = doubles[0] > 0 ? Math.floor(doubles[0] / 1000) : Math.floor(Date.now() / 1000);
  rows.push({
    index1,
    blobs,
    doubles,
    _sample_interval: sampleInterval > 0 ? sampleInterval : 1,
    timestamp: ts,
  });
}

export function createLocalWaeDataset(dataset: string): AnalyticsEngineDataset {
  return {
    writeDataPoint(point?: AnalyticsEngineDataPoint) {
      if (!point) return;
      localWaeWriteDataPoint(dataset, point);
    },
  };
}

/** Test-only helper: backdate a click (and any LP events for it) in the local WAE store. */
export function localWaeUpdateClickCreatedAt(clickId: string, createdAtMs: number, dataset = "capve_clicks"): number {
  const rows = getStore().get(dataset);
  if (!rows) return 0;
  let updated = 0;
  for (const row of rows) {
    if (row.blobs[16] === clickId) {
      row.doubles[0] = createdAtMs;
      row.timestamp = Math.floor(createdAtMs / 1000);
      updated++;
    }
  }
  return updated;
}

/** Test-only helper: read raw local WAE points for a program or click ID. */
export function localWaePoints(dataset = "capve_clicks"): LocalWaePoint[] {
  return getStore().get(dataset) ?? [];
}

/** Local emulator helper: min/max click timestamp (ms) stored for a program. */
export function localWaeProgramBounds(
  dataset: string,
  programId: string,
): { from: number; to: number } | null {
  const rows = getStore().get(dataset);
  if (!rows || rows.length === 0) return null;
  let min = Number.POSITIVE_INFINITY;
  let max = Number.NEGATIVE_INFINITY;
  for (const row of rows) {
    if (row.index1 !== programId || row.blobs[0] !== "click") continue;
    const ts = row.doubles[0];
    if (ts < min) min = ts;
    if (ts > max) max = ts;
  }
  return Number.isFinite(min) && Number.isFinite(max) ? { from: min, to: max } : null;
}

// ---------------------------------------------------------------------------
// Tokenizer & AST Parser for WAE ClickHouse SQL subset
// ---------------------------------------------------------------------------

type TokenKind = "ident" | "number" | "string" | "op" | "punct" | "eof";
type Token = { kind: TokenKind; value: string; upper: string };

function tokenize(sql: string): Token[] {
  const out: Token[] = [];
  let i = 0;
  const n = sql.length;
  while (i < n) {
    const ch = sql[i]!;
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    // Single-quoted string literal
    if (ch === "'") {
      let s = "";
      i++;
      while (i < n) {
        const c = sql[i]!;
        if (c === "\\" && i + 1 < n) {
          s += sql[i + 1]!;
          i += 2;
        } else if (c === "'" && sql[i + 1] === "'") {
          s += "'";
          i += 2;
        } else if (c === "'") {
          i++;
          break;
        } else {
          s += c;
          i++;
        }
      }
      out.push({ kind: "string", value: s, upper: s });
      continue;
    }
    // Number literal
    if (/\d/.test(ch)) {
      let num = "";
      while (i < n && /[\d.]/.test(sql[i]!)) {
        num += sql[i++]!;
      }
      out.push({ kind: "number", value: num, upper: num });
      continue;
    }
    // Identifier / keyword
    if (/[A-Za-z_]/.test(ch)) {
      let id = "";
      while (i < n && /[A-Za-z0-9_]/.test(sql[i]!)) {
        id += sql[i++]!;
      }
      out.push({ kind: "ident", value: id, upper: id.toUpperCase() });
      continue;
    }
    // Two-char operators
    const two = sql.slice(i, i + 2);
    if (two === ">=" || two === "<=" || two === "!=" || two === "<>") {
      out.push({ kind: "op", value: two, upper: two });
      i += 2;
      continue;
    }
    // Single-char operators & punctuation
    if ("=<>+-*/".includes(ch)) {
      out.push({ kind: "op", value: ch, upper: ch });
      i++;
      continue;
    }
    if ("(),;".includes(ch)) {
      out.push({ kind: "punct", value: ch, upper: ch });
      i++;
      continue;
    }
    throw new Error(`WAE local SQL: unexpected character '${ch}' at position ${i}`);
  }
  out.push({ kind: "eof", value: "", upper: "" });
  return out;
}

type Expr =
  | { type: "number"; value: number }
  | { type: "string"; value: string }
  | { type: "null" }
  | { type: "ident"; name: string }
  | { type: "unary"; op: "-" | "+" | "NOT"; arg: Expr }
  | { type: "binary"; op: string; left: Expr; right: Expr }
  | { type: "in"; left: Expr; list: Expr[]; negated: boolean }
  | { type: "call"; name: string; distinct: boolean; args: Expr[] };

type SelectItem = { expr: Expr; alias: string };
type OrderItem = { expr: Expr; desc: boolean };
type ParsedQuery = {
  select: SelectItem[];
  from: string;
  where: Expr | null;
  groupBy: Expr[];
  orderBy: OrderItem[];
  limit: number | null;
  offset: number;
};

const AGG_FUNCS = new Set(["SUM", "COUNT", "MIN", "MAX", "AVG"]);

class Parser {
  private pos = 0;
  constructor(private readonly tokens: Token[]) {}

  private peek(offset = 0): Token {
    return this.tokens[this.pos + offset] ?? this.tokens[this.tokens.length - 1]!;
  }

  private next(): Token {
    const t = this.peek();
    if (t.kind !== "eof") this.pos++;
    return t;
  }

  private matchKeyword(kw: string): boolean {
    const t = this.peek();
    if (t.kind === "ident" && t.upper === kw) {
      this.pos++;
      return true;
    }
    return false;
  }

  private expectKeyword(kw: string): void {
    if (!this.matchKeyword(kw)) {
      throw new Error(`WAE local SQL: expected ${kw}, got '${this.peek().value}'`);
    }
  }

  private matchPunct(p: string): boolean {
    const t = this.peek();
    if (t.kind === "punct" && t.value === p) {
      this.pos++;
      return true;
    }
    return false;
  }

  private expectPunct(p: string): void {
    if (!this.matchPunct(p)) {
      throw new Error(`WAE local SQL: expected '${p}', got '${this.peek().value}'`);
    }
  }

  parseQuery(): ParsedQuery {
    this.expectKeyword("SELECT");
    const select: SelectItem[] = [];
    do {
      const expr = this.parseExpr();
      let alias = defaultAlias(expr);
      if (this.matchKeyword("AS")) {
        alias = this.next().value;
      } else if (
        this.peek().kind === "ident" &&
        !["FROM", "WHERE", "GROUP", "ORDER", "LIMIT", "OFFSET", "FORMAT"].includes(this.peek().upper)
      ) {
        alias = this.next().value;
      }
      select.push({ expr, alias });
    } while (this.matchPunct(","));

    this.expectKeyword("FROM");
    const fromTok = this.peek();
    if (
      fromTok.kind !== "ident" ||
      ["WHERE", "GROUP", "ORDER", "LIMIT", "OFFSET", "FORMAT"].includes(fromTok.upper)
    ) {
      throw new Error(`WAE SQL query failed (422): expected table name after FROM, got '${fromTok.value || "EOF"}'`);
    }
    const from = this.next().value;

    let where: Expr | null = null;
    if (this.matchKeyword("WHERE")) {
      where = this.parseExpr();
    }

    const groupBy: Expr[] = [];
    if (this.matchKeyword("GROUP")) {
      this.expectKeyword("BY");
      do {
        groupBy.push(this.parseExpr());
      } while (this.matchPunct(","));
    }

    const orderBy: OrderItem[] = [];
    if (this.matchKeyword("ORDER")) {
      this.expectKeyword("BY");
      do {
        const expr = this.parseExpr();
        let desc = false;
        if (this.matchKeyword("DESC")) desc = true;
        else this.matchKeyword("ASC");
        orderBy.push({ expr, desc });
      } while (this.matchPunct(","));
    }

    let limit: number | null = null;
    let offset = 0;
    if (this.matchKeyword("LIMIT")) {
      const tok = this.peek();
      const val = tok.kind === "number" ? Number(tok.value) : NaN;
      if (tok.kind !== "number" || !Number.isFinite(val) || !Number.isInteger(val) || val < 0) {
        throw new Error(`WAE SQL query failed (422): expected non-negative integer after LIMIT, got '${tok.value || "EOF"}'`);
      }
      this.next();
      limit = val;
    }
    if (this.matchKeyword("OFFSET")) {
      const tok = this.peek();
      const val = tok.kind === "number" ? Number(tok.value) : NaN;
      if (tok.kind !== "number" || !Number.isFinite(val) || !Number.isInteger(val) || val < 0) {
        throw new Error(`WAE SQL query failed (422): expected non-negative integer after OFFSET, got '${tok.value || "EOF"}'`);
      }
      this.next();
      offset = val;
    }
    if (this.matchKeyword("FORMAT")) {
      const tok = this.peek();
      if (tok.kind !== "ident") {
        throw new Error(`WAE SQL query failed (422): expected format name after FORMAT, got '${tok.value || "EOF"}'`);
      }
      this.next();
    }
    this.matchPunct(";");
    if (this.peek().kind !== "eof") {
      throw new Error(`WAE SQL query failed (422): unexpected token '${this.peek().value}'`);
    }
    return { select, from, where, groupBy, orderBy, limit, offset };
  }

  private parseExpr(): Expr {
    return this.parseOr();
  }

  private parseOr(): Expr {
    let left = this.parseAnd();
    while (this.matchKeyword("OR")) {
      left = { type: "binary", op: "OR", left, right: this.parseAnd() };
    }
    return left;
  }

  private parseAnd(): Expr {
    let left = this.parseNot();
    while (this.matchKeyword("AND")) {
      left = { type: "binary", op: "AND", left, right: this.parseNot() };
    }
    return left;
  }

  private parseNot(): Expr {
    if (this.matchKeyword("NOT")) {
      return { type: "unary", op: "NOT", arg: this.parseNot() };
    }
    return this.parseComparison();
  }

  private parseComparison(): Expr {
    const left = this.parseAdditive();
    const t = this.peek();
    if (t.kind === "op" && ["=", "!=", "<>", "<", "<=", ">", ">="].includes(t.value)) {
      this.next();
      return { type: "binary", op: t.value, left, right: this.parseAdditive() };
    }
    if (t.kind === "ident" && t.upper === "IN") {
      this.next();
      this.expectPunct("(");
      const list: Expr[] = [];
      if (!this.matchPunct(")")) {
        do {
          list.push(this.parseExpr());
        } while (this.matchPunct(","));
        this.expectPunct(")");
      }
      return { type: "in", left, list, negated: false };
    }
    if (t.kind === "ident" && t.upper === "NOT" && this.peek(1).kind === "ident" && this.peek(1).upper === "IN") {
      this.next();
      this.next();
      this.expectPunct("(");
      const list: Expr[] = [];
      if (!this.matchPunct(")")) {
        do {
          list.push(this.parseExpr());
        } while (this.matchPunct(","));
        this.expectPunct(")");
      }
      return { type: "in", left, list, negated: true };
    }
    return left;
  }

  private parseAdditive(): Expr {
    let left = this.parseMultiplicative();
    while (this.peek().kind === "op" && (this.peek().value === "+" || this.peek().value === "-")) {
      const op = this.next().value;
      left = { type: "binary", op, left, right: this.parseMultiplicative() };
    }
    return left;
  }

  private parseMultiplicative(): Expr {
    let left = this.parseUnary();
    while (this.peek().kind === "op" && (this.peek().value === "*" || this.peek().value === "/")) {
      const op = this.next().value;
      left = { type: "binary", op, left, right: this.parseUnary() };
    }
    return left;
  }

  private parseUnary(): Expr {
    if (this.peek().kind === "op" && (this.peek().value === "-" || this.peek().value === "+")) {
      const op = this.next().value as "-" | "+";
      return { type: "unary", op, arg: this.parseUnary() };
    }
    return this.parsePrimary();
  }

  private parsePrimary(): Expr {
    const t = this.peek();
    if (t.kind === "number") {
      this.next();
      return { type: "number", value: Number(t.value) };
    }
    if (t.kind === "string") {
      this.next();
      return { type: "string", value: t.value };
    }
    if (t.kind === "punct" && t.value === "(") {
      this.next();
      const inner = this.parseExpr();
      this.expectPunct(")");
      return inner;
    }
    if (t.kind === "ident") {
      this.next();
      if (t.upper === "NULL") {
        return { type: "null" };
      }
      if (this.matchPunct("(")) {
        const name = t.upper;
        let distinct = false;
        const args: Expr[] = [];
        if (!this.matchPunct(")")) {
          if (this.peek().kind === "op" && this.peek().value === "*") {
            this.next();
          } else {
            if (this.matchKeyword("DISTINCT")) distinct = true;
            do {
              args.push(this.parseExpr());
            } while (this.matchPunct(","));
          }
          this.expectPunct(")");
        }
        // Match real Cloudflare WAE SQL constraint: standalone NULL in if() is rejected.
        if (name === "IF" && args.some((a) => a.type === "null")) {
          throw new Error(
            "WAE SQL query failed (422): the 2nd and 3rd arguments to IF() function must have the same type (NULL literal not supported)",
          );
        }
        return { type: "call", name, distinct, args };
      }
      return { type: "ident", name: t.value };
    }
    throw new Error(`WAE local SQL: unexpected token '${t.value}'`);
  }
}

function defaultAlias(expr: Expr): string {
  if (expr.type === "ident") return expr.name;
  return "col";
}

function hasAggregate(expr: Expr): boolean {
  switch (expr.type) {
    case "call":
      if (AGG_FUNCS.has(expr.name)) return true;
      return expr.args.some(hasAggregate);
    case "unary":
      return hasAggregate(expr.arg);
    case "binary":
      return hasAggregate(expr.left) || hasAggregate(expr.right);
    case "in":
      return hasAggregate(expr.left) || expr.list.some(hasAggregate);
    default:
      return false;
  }
}

// ---------------------------------------------------------------------------
// Evaluator
// ---------------------------------------------------------------------------

type Val = string | number | boolean | null;

function readColumn(point: LocalWaePoint, name: string): Val {
  if (name === "index1") return point.index1;
  if (name === "_sample_interval") return point._sample_interval;
  if (name === "timestamp") return point.timestamp;
  if (name.startsWith("blob")) {
    const idx = Number(name.slice(4));
    if (Number.isInteger(idx) && idx >= 1 && idx <= 20) return point.blobs[idx - 1] ?? "";
  }
  if (name.startsWith("double")) {
    const idx = Number(name.slice(6));
    if (Number.isInteger(idx) && idx >= 1 && idx <= 20) return point.doubles[idx - 1] ?? 0;
  }
  throw new Error(`WAE SQL query failed (422): unable to find type of column: "${name}"`);
}

function isTruthy(v: Val): boolean {
  if (typeof v === "boolean") return v;
  if (typeof v === "number") return v !== 0 && !Number.isNaN(v);
  if (typeof v === "string") return v.length > 0;
  return false;
}

function compareVals(a: Val, b: Val): number {
  if (a === b) return 0;
  if (a == null) return -1;
  if (b == null) return 1;
  if (typeof a === "number" && typeof b === "number") {
    return a < b ? -1 : a > b ? 1 : 0;
  }
  const sa = String(a);
  const sb = String(b);
  return sa < sb ? -1 : sa > sb ? 1 : 0;
}

const WEEKDAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

function formatUtcDateTime(epochSec: number, fmt: string): string {
  const d = new Date(Math.trunc(epochSec) * 1000);
  const year = String(d.getUTCFullYear()).padStart(4, "0");
  const month = String(d.getUTCMonth() + 1).padStart(2, "0");
  const day = String(d.getUTCDate()).padStart(2, "0");
  const hour = String(d.getUTCHours()).padStart(2, "0");
  const min = String(d.getUTCMinutes()).padStart(2, "0");
  const sec = String(d.getUTCSeconds()).padStart(2, "0");
  const dow = d.getUTCDay(); // 0=Sun..6=Sat
  const isoDow = dow === 0 ? "7" : String(dow);
  return fmt.replace(/%[YmdHMSuW]/g, (token) => {
    switch (token) {
      case "%Y":
        return year;
      case "%m":
        return month;
      case "%d":
        return day;
      case "%H":
        return hour;
      case "%M":
        return min;
      case "%S":
        return sec;
      case "%u":
        return isoDow;
      case "%W":
        return WEEKDAY_NAMES[dow] ?? "";
      default:
        return token;
    }
  });
}

function evalScalar(expr: Expr, point: LocalWaePoint, aliases?: Map<string, Val>): Val {
  switch (expr.type) {
    case "number":
      return expr.value;
    case "string":
      return expr.value;
    case "null":
      return null;
    case "ident":
      if (aliases?.has(expr.name)) return aliases.get(expr.name)!;
      return readColumn(point, expr.name);
    case "unary": {
      const v = evalScalar(expr.arg, point, aliases);
      if (expr.op === "NOT") return !isTruthy(v);
      if (expr.op === "-") return -Number(v ?? 0);
      return +Number(v ?? 0);
    }
    case "binary": {
      if (expr.op === "AND") {
        return isTruthy(evalScalar(expr.left, point, aliases)) && isTruthy(evalScalar(expr.right, point, aliases));
      }
      if (expr.op === "OR") {
        return isTruthy(evalScalar(expr.left, point, aliases)) || isTruthy(evalScalar(expr.right, point, aliases));
      }
      const l = evalScalar(expr.left, point, aliases);
      const r = evalScalar(expr.right, point, aliases);
      switch (expr.op) {
        case "+":
          return Number(l ?? 0) + Number(r ?? 0);
        case "-":
          return Number(l ?? 0) - Number(r ?? 0);
        case "*":
          return Number(l ?? 0) * Number(r ?? 0);
        case "/": {
          const denom = Number(r ?? 0);
          return denom === 0 ? 0 : Number(l ?? 0) / denom;
        }
        case "=":
          return compareVals(l, r) === 0;
        case "!=":
        case "<>":
          return compareVals(l, r) !== 0;
        case "<":
          return compareVals(l, r) < 0;
        case "<=":
          return compareVals(l, r) <= 0;
        case ">":
          return compareVals(l, r) > 0;
        case ">=":
          return compareVals(l, r) >= 0;
        default:
          throw new Error(`WAE local SQL: unsupported operator '${expr.op}'`);
      }
    }
    case "in": {
      const l = evalScalar(expr.left, point, aliases);
      const matched = expr.list.some((item) => compareVals(l, evalScalar(item, point, aliases)) === 0);
      return expr.negated ? !matched : matched;
    }
    case "call": {
      const name = expr.name;
      if (name === "IF") {
        const cond = evalScalar(expr.args[0]!, point, aliases);
        return isTruthy(cond)
          ? evalScalar(expr.args[1]!, point, aliases)
          : evalScalar(expr.args[2]!, point, aliases);
      }
      if (name === "INTDIV") {
        const a = Number(evalScalar(expr.args[0]!, point, aliases) ?? 0);
        const b = Number(evalScalar(expr.args[1]!, point, aliases) ?? 0);
        return b === 0 ? 0 : Math.trunc(a / b);
      }
      if (name === "TODATETIME") {
        return Math.trunc(Number(evalScalar(expr.args[0]!, point, aliases) ?? 0));
      }
      if (name === "FORMATDATETIME") {
        const sec = Number(evalScalar(expr.args[0]!, point, aliases) ?? 0);
        const fmt = String(evalScalar(expr.args[1]!, point, aliases) ?? "");
        return formatUtcDateTime(sec, fmt);
      }
      if (name === "TOSTRING") {
        const v = evalScalar(expr.args[0]!, point, aliases);
        return v == null ? "" : String(v);
      }
      if (name === "NOW") {
        return Math.floor(Date.now() / 1000);
      }
      throw new Error(`WAE local SQL: unsupported function '${name}'`);
    }
  }
}

function evalAgg(expr: Expr, rows: LocalWaePoint[], aliases?: Map<string, Val>): Val {
  switch (expr.type) {
    case "call": {
      if (AGG_FUNCS.has(expr.name)) {
        if (expr.name === "COUNT") {
          if (expr.args.length === 0) return rows.length;
          if (expr.distinct) {
            const seen = new Set<string>();
            for (const p of rows) {
              const v = evalScalar(expr.args[0]!, p, aliases);
              if (v !== null && v !== undefined) seen.add(`${typeof v}:${String(v)}`);
            }
            return seen.size;
          }
          let count = 0;
          for (const p of rows) {
            const v = evalScalar(expr.args[0]!, p, aliases);
            if (v !== null && v !== undefined) count++;
          }
          return count;
        }
        if (expr.name === "SUM") {
          let sum = 0;
          for (const p of rows) {
            sum += Number(evalScalar(expr.args[0]!, p, aliases) ?? 0);
          }
          return sum;
        }
        if (expr.name === "MIN") {
          if (rows.length === 0) return 0;
          let best: Val = null;
          for (const p of rows) {
            const v = evalScalar(expr.args[0]!, p, aliases);
            if (best === null || compareVals(v, best) < 0) best = v;
          }
          return best ?? 0;
        }
        if (expr.name === "MAX") {
          if (rows.length === 0) return 0;
          let best: Val = null;
          for (const p of rows) {
            const v = evalScalar(expr.args[0]!, p, aliases);
            if (best === null || compareVals(v, best) > 0) best = v;
          }
          return best ?? 0;
        }
        if (expr.name === "AVG") {
          if (rows.length === 0) return 0;
          let sum = 0;
          for (const p of rows) {
            sum += Number(evalScalar(expr.args[0]!, p, aliases) ?? 0);
          }
          return sum / rows.length;
        }
      }
      // Scalar function wrapping aggregates (e.g., if(SUM(...) > 0, 1, 0)) or non-aggregate columns
      if (expr.name === "IF" && hasAggregate(expr)) {
        const cond = evalAgg(expr.args[0]!, rows, aliases);
        return cond !== null && cond !== 0 && cond !== ""
          ? evalAgg(expr.args[1]!, rows, aliases)
          : evalAgg(expr.args[2]!, rows, aliases);
      }
      if (rows.length === 0) return 0;
      return evalScalar(expr, rows[0]!, aliases);
    }
    case "binary":
      if (hasAggregate(expr)) {
        const l = evalAgg(expr.left, rows, aliases);
        const r = evalAgg(expr.right, rows, aliases);
        if (expr.op === "+") return Number(l ?? 0) + Number(r ?? 0);
        if (expr.op === "-") return Number(l ?? 0) - Number(r ?? 0);
        if (expr.op === "*") return Number(l ?? 0) * Number(r ?? 0);
        if (expr.op === "/") return Number(r ?? 0) === 0 ? 0 : Number(l ?? 0) / Number(r ?? 0);
        if (expr.op === "=") return compareVals(l, r) === 0 ? 1 : 0;
        if (expr.op === "!=" || expr.op === "<>") return compareVals(l, r) !== 0 ? 1 : 0;
        if (expr.op === ">") return compareVals(l, r) > 0 ? 1 : 0;
        if (expr.op === ">=") return compareVals(l, r) >= 0 ? 1 : 0;
        if (expr.op === "<") return compareVals(l, r) < 0 ? 1 : 0;
        if (expr.op === "<=") return compareVals(l, r) <= 0 ? 1 : 0;
      }
      return rows.length === 0 ? 0 : evalScalar(expr, rows[0]!, aliases);
    case "unary": {
      if (expr.op === "-" || expr.op === "+") {
        if (expr.arg.type === "number") {
          return expr.op === "-" ? -expr.arg.value : expr.arg.value;
        }
        if (hasAggregate(expr.arg)) {
          const v = Number(evalAgg(expr.arg, rows, aliases) ?? 0);
          return expr.op === "-" ? -v : v;
        }
        return rows.length === 0 ? "" : evalScalar(expr, rows[0]!, aliases);
      }
      if (expr.op === "NOT" && hasAggregate(expr.arg)) {
        const v = evalAgg(expr.arg, rows, aliases);
        return v === null || v === 0 || v === "" ? 1 : 0;
      }
      return rows.length === 0 ? "" : evalScalar(expr, rows[0]!, aliases);
    }
    case "number":
      return expr.value;
    case "string":
      return expr.value;
    case "null":
      return null;
    default:
      return rows.length === 0 ? "" : evalScalar(expr, rows[0]!, aliases);
  }
}

export function localWaeQuerySql<T extends Record<string, unknown>>(
  dataset: string,
  sql: string,
): T[] {
  const tokens = tokenize(sql);
  const parsed = new Parser(tokens).parseQuery();
  const tableName = parsed.from || dataset;
  const source = getStore().get(tableName) ?? [];

  // Enforce Cloudflare WAE rule: once a raw column is aliased to a different name in SELECT,
  // referencing the raw column name in GROUP BY or ORDER BY fails on live WAE with 422.
  const aliasedAwayCols = new Set<string>();
  const selectAliases = new Set<string>();
  const selectExprByAlias = new Map<string, Expr>();
  for (const item of parsed.select) {
    selectAliases.add(item.alias);
    selectExprByAlias.set(item.alias, item.expr);
    if (item.expr.type === "ident" && item.expr.name !== item.alias) {
      aliasedAwayCols.add(item.expr.name);
    }
  }
  const checkClauseAliases = (expr: Expr): void => {
    if (expr.type === "ident" && aliasedAwayCols.has(expr.name) && !selectAliases.has(expr.name)) {
      throw new Error(`WAE SQL query failed (422): unable to find type of column: "${expr.name}"`);
    }
  };
  for (const g of parsed.groupBy) checkClauseAliases(g);
  for (const o of parsed.orderBy) checkClauseAliases(o.expr);

  // Filter rows via WHERE
  const filtered = parsed.where
    ? source.filter((p) => isTruthy(evalScalar(parsed.where!, p)))
    : source.slice();

  const isAggQuery = parsed.groupBy.length > 0 || parsed.select.some((s) => hasAggregate(s.expr));
  let resultRows: Array<Record<string, unknown>> = [];

  if (isAggQuery) {
    if (parsed.groupBy.length === 0) {
      const row: Record<string, unknown> = {};
      for (const item of parsed.select) {
        row[item.alias] = evalAgg(item.expr, filtered);
      }
      resultRows.push(row);
    } else {
      const groups = new Map<string, { rows: LocalWaePoint[]; aliases: Map<string, Val> }>();
      for (const p of filtered) {
        // Compute non-aggregate SELECT expressions so GROUP BY can reference SELECT aliases
        const rowAliases = new Map<string, Val>();
        for (const item of parsed.select) {
          if (!hasAggregate(item.expr)) {
            rowAliases.set(item.alias, evalScalar(item.expr, p));
          }
        }
        const keyVals = parsed.groupBy.map((g) => {
          if (g.type === "ident" && rowAliases.has(g.name)) return rowAliases.get(g.name)!;
          return evalScalar(g, p, rowAliases);
        });
        const keyStr = JSON.stringify(keyVals);
        let grp = groups.get(keyStr);
        if (!grp) {
          grp = { rows: [], aliases: rowAliases };
          groups.set(keyStr, grp);
        }
        grp.rows.push(p);
      }
      for (const grp of groups.values()) {
        const row: Record<string, unknown> = {};
        for (const item of parsed.select) {
          row[item.alias] = hasAggregate(item.expr)
            ? evalAgg(item.expr, grp.rows, grp.aliases)
            : grp.aliases.get(item.alias) ?? evalScalar(item.expr, grp.rows[0]!, grp.aliases);
        }
        resultRows.push(row);
      }
    }
  } else {
    for (const p of filtered) {
      const row: Record<string, unknown> = {};
      const rowAliases = new Map<string, Val>();
      for (const item of parsed.select) {
        const val = evalScalar(item.expr, p, rowAliases);
        row[item.alias] = val;
        rowAliases.set(item.alias, val);
      }
      resultRows.push(row);
    }
  }

  if (parsed.orderBy.length > 0 && resultRows.length > 1) {
    resultRows.sort((a, b) => {
      for (const o of parsed.orderBy) {
        const colName = o.expr.type === "ident" ? o.expr.name : defaultAlias(o.expr);
        const va = (a[colName] ?? null) as Val;
        const vb = (b[colName] ?? null) as Val;
        const cmp = compareVals(va, vb);
        if (cmp !== 0) return o.desc ? -cmp : cmp;
      }
      return 0;
    });
  }

  if (parsed.offset > 0 || parsed.limit !== null) {
    const start = parsed.offset;
    const end = parsed.limit !== null ? start + parsed.limit : undefined;
    resultRows = resultRows.slice(start, end);
  }

  return resultRows as T[];
}
