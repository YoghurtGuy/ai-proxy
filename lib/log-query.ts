import type { RequestLogLine } from "./types";

export type LogSortField =
  | "ts"
  | "model"
  | "status"
  | "pt"
  | "ct"
  | "cost"
  | "ttftMs"
  | "ms"
  | "retries";

export type LogSortDir = "asc" | "desc";

export interface LogQueryFilter {
  keyId?: string;
  upId?: string;
  model?: string;
  q?: string;
  status?: string;
  stream?: "true" | "false";
  retried?: "yes" | "no";
  hasBody?: "true" | "false";
  minMs?: number;
  from?: number;
  to?: number;
}

export interface LogQueryOptions {
  limit?: number;
  offset?: number;
  filter?: LogQueryFilter;
  sortBy?: LogSortField;
  sortDir?: LogSortDir;
}

const VALID_SORT_FIELDS = new Set<LogSortField>([
  "ts",
  "model",
  "status",
  "pt",
  "ct",
  "cost",
  "ttftMs",
  "ms",
  "retries",
]);

export function parseLogSortField(raw: string | null | undefined): LogSortField {
  if (raw && VALID_SORT_FIELDS.has(raw as LogSortField)) {
    return raw as LogSortField;
  }
  return "ts";
}

export function parseLogSortDir(raw: string | null | undefined): LogSortDir {
  return raw === "asc" ? "asc" : "desc";
}

export function matchesLogFilter(log: RequestLogLine, filter?: LogQueryFilter): boolean {
  if (!filter) return true;
  if (filter.keyId && log.keyId !== filter.keyId) return false;
  if (filter.upId && log.upId !== filter.upId) return false;

  if (filter.model) {
    const needle = filter.model.trim().toLowerCase();
    if (needle && !log.model.toLowerCase().includes(needle)) return false;
  }

  if (filter.q) {
    const needle = filter.q.trim().toLowerCase();
    if (needle) {
      const hitErr = (log.err ?? "").toLowerCase().includes(needle);
      const hitModel = log.model.toLowerCase().includes(needle);
      const hitId = (log.id ?? "").toLowerCase().includes(needle);
      const hitTraceId = (log.traceId ?? "").toLowerCase().includes(needle);
      if (!hitErr && !hitModel && !hitId && !hitTraceId) return false;
    }
  }

  if (filter.status) {
    const isErr = log.status >= 400 || Boolean(log.err);
    if (filter.status === "ok" && isErr) return false;
    else if (filter.status === "error" && !isErr) return false;
    else if (filter.status === "429" && log.status !== 429) return false;
    else if (filter.status === "4xx" && (log.status < 400 || log.status >= 500)) return false;
    else if (filter.status === "5xx" && log.status < 500) return false;
    else if (/^\d{3}$/.test(filter.status) && log.status !== Number(filter.status)) return false;
  }

  if (filter.stream === "true" && !log.stream) return false;
  if (filter.stream === "false" && log.stream) return false;

  if (filter.retried === "yes" && !(log.retries > 0)) return false;
  if (filter.retried === "no" && log.retries > 0) return false;

  if (filter.hasBody === "true" && !log.hasBody) return false;
  if (filter.hasBody === "false" && log.hasBody) return false;

  if (filter.minMs !== undefined && Number.isFinite(filter.minMs) && filter.minMs > 0) {
    if (log.ms < filter.minMs) return false;
  }

  if (filter.from !== undefined && Number.isFinite(filter.from) && log.ts < filter.from) return false;
  if (filter.to !== undefined && Number.isFinite(filter.to) && log.ts > filter.to) return false;

  return true;
}

export function compareLogRows<T extends RequestLogLine & { cost?: number | null }>(
  a: T,
  b: T,
  sortBy: LogSortField = "ts",
  sortDir: LogSortDir = "desc",
): number {
  const dir = sortDir === "asc" ? 1 : -1;
  let cmp = 0;

  switch (sortBy) {
    case "ts":
      cmp = a.ts - b.ts;
      break;
    case "model":
      cmp = a.model.localeCompare(b.model);
      break;
    case "status":
      cmp = a.status - b.status;
      if (cmp === 0) cmp = Number(Boolean(a.err)) - Number(Boolean(b.err));
      break;
    case "pt":
      cmp = a.pt - b.pt;
      break;
    case "ct":
      cmp = a.ct - b.ct;
      break;
    case "cost": {
      const ac = a.cost;
      const bc = b.cost;
      if (ac == null && bc == null) cmp = 0;
      else if (ac == null) return 1;
      else if (bc == null) return -1;
      else cmp = ac - bc;
      break;
    }
    case "ttftMs":
      cmp = a.ttftMs - b.ttftMs;
      break;
    case "ms":
      cmp = a.ms - b.ms;
      break;
    case "retries":
      cmp = a.retries - b.retries;
      break;
  }

  if (cmp !== 0) return cmp * dir;
  if (a.ts !== b.ts) return b.ts - a.ts;
  return (b.id ?? "").localeCompare(a.id ?? "");
}
