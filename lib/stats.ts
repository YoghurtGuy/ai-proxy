import { promises as fs } from "node:fs";
import path from "node:path";
import { enqueueBodyWrite, parseLogIdTs, type TraceBodyInput } from "./body-store";
import {
  enqueueMysqlLog,
  generateLogId,
  initMysql,
  isMysqlConfigured,
  loadMysqlUsage,
  loadMysqlUsageForDay,
  upsertMysqlUsageBuckets,
} from "./mysql";
import { LOG_DIR, USAGE_PATH, enqueue, writeJsonAtomic } from "./store";
import { compareLogRows, matchesLogFilter, type LogQueryOptions } from "./log-query";
import { emptyBucket, type Bucket, type RequestLogLine, type UsageFile } from "./types";

/**
 * 用量统计：内存里聚合 + 防抖原子落盘，明细按天写 JSONL。
 * 不记录 prompt/completion 正文，只记元数据和 token 数。
 */

const FLUSH_DEBOUNCE_MS = 3000;
const RECENT_MINUTES = 120;

export interface MinuteBucket {
  req: number;
  err: number;
  pt: number;
  ct: number;
}

type StatsState = {
  usage: UsageFile;
  loaded: boolean;
  dirty: boolean;
  dirtyKeys: Set<string>;
  timer: ReturnType<typeof setTimeout> | null;
  /** 待写入的 JSONL 行，攒够或超时再一次性 append */
  pendingLines: string[];
  pendingTimer: ReturnType<typeof setTimeout> | null;
  recent: Map<number, MinuteBucket>;
};

const g = globalThis as unknown as { __aiProxyStats?: StatsState };
const state: StatsState = (g.__aiProxyStats ??= {
  usage: { version: 1, days: {} },
  loaded: false,
  dirty: false,
  dirtyKeys: new Set(),
  timer: null,
  pendingLines: [],
  pendingTimer: null,
  recent: new Map(),
});
state.dirtyKeys ??= new Set();

export function localDateKey(d = new Date()): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

async function readLocalUsageFile(): Promise<Record<string, Record<string, Bucket>> | null> {
  try {
    const text = await fs.readFile(USAGE_PATH, "utf8");
    const parsed = JSON.parse(text) as UsageFile;
    if (parsed && typeof parsed === "object" && parsed.days && typeof parsed.days === "object") {
      return parsed.days;
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      console.error("[stats] usage.json 读取失败，按空统计启动:", (err as Error).message);
    }
  }
  return null;
}

/** 加载用量统计；配置 MYSQL_URL 时优先从 MySQL 读取并在表为空时自动导入本地 usage.json。 */
export async function loadUsage(): Promise<void> {
  if (state.loaded) return;

  if (isMysqlConfigured() && (await initMysql())) {
    const days = await loadMysqlUsage();
    if (Object.keys(days).length > 0) {
      state.usage = { version: 1, days };
    } else {
      const localDays = await readLocalUsageFile();
      if (localDays && Object.keys(localDays).length > 0) {
        state.usage = { version: 1, days: localDays };
        const entries: { day: string; dim: string; bucket: Bucket }[] = [];
        for (const [day, dayMap] of Object.entries(localDays)) {
          for (const [dim, bucket] of Object.entries(dayMap)) {
            entries.push({ day, dim, bucket });
          }
        }
        await upsertMysqlUsageBuckets(entries);
        console.log("[stats] 已将本地 usage.json 导入 MySQL (usage_daily)");
      }
    }
    state.loaded = true;
    return;
  }

  const localDays = await readLocalUsageFile();
  if (localDays) state.usage = { version: 1, days: localDays };
  state.loaded = true;
}

function bucketOf(day: string, dim: string): Bucket {
  const dayMap = (state.usage.days[day] ??= {});
  return (dayMap[dim] ??= emptyBucket());
}

function addTo(bucket: Bucket, line: RequestLogLine): void {
  bucket.req += 1;
  if (line.status >= 400 || line.err) bucket.err += 1;
  bucket.pt += line.pt;
  bucket.ct += line.ct;
  if (line.cachedPt && line.cachedPt > 0) {
    bucket.cachedPt = (bucket.cachedPt ?? 0) + line.cachedPt;
  }
  bucket.msSum += line.ms;
  if (line.ttftMs > 0) {
    bucket.ttftSum += line.ttftMs;
    bucket.ttftN += 1;
  }
}

function scheduleFlush(): void {
  state.dirty = true;
  if (state.timer) return;
  state.timer = setTimeout(() => {
    state.timer = null;
    void flushUsage();
  }, FLUSH_DEBOUNCE_MS);
  state.timer.unref?.();
}

export async function flushUsage(): Promise<void> {
  if (isMysqlConfigured() && (await initMysql())) {
    if (!state.dirty && state.dirtyKeys.size === 0) return;
    const keys = [...state.dirtyKeys];
    state.dirtyKeys.clear();
    state.dirty = false;
    if (keys.length === 0) return;

    const entries: { day: string; dim: string; bucket: Bucket }[] = [];
    for (const k of keys) {
      const sep = k.indexOf("\u0000");
      if (sep <= 0) continue;
      const day = k.slice(0, sep);
      const dim = k.slice(sep + 1);
      const bucket = state.usage.days[day]?.[dim];
      if (bucket) entries.push({ day, dim, bucket });
    }
    try {
      await upsertMysqlUsageBuckets(entries);
    } catch (err) {
      for (const k of keys) state.dirtyKeys.add(k);
      state.dirty = true;
      console.error("[stats] MySQL 用量写入失败:", (err as Error).message);
    }
    return;
  }

  if (!state.dirty) return;
  state.dirty = false;
  const snapshot = state.usage;
  await enqueue(() => writeJsonAtomic(USAGE_PATH, snapshot)).catch((err) => {
    state.dirty = true;
    console.error("[stats] usage.json 写入失败:", (err as Error).message);
  });
}

function scheduleLogFlush(): void {
  if (state.pendingTimer) return;
  state.pendingTimer = setTimeout(() => {
    state.pendingTimer = null;
    void flushLogs();
  }, 1000);
  state.pendingTimer.unref?.();
}

export async function flushLogs(): Promise<void> {
  if (state.pendingLines.length === 0) return;
  const lines = state.pendingLines.join("");
  state.pendingLines = [];
  const file = path.join(LOG_DIR, `${localDateKey()}.jsonl`);
  await enqueue(async () => {
    await fs.mkdir(LOG_DIR, { recursive: true });
    await fs.appendFile(file, lines, "utf8");
  }).catch((err) => {
    console.error("[stats] 明细日志写入失败:", (err as Error).message);
  });
}

/** 记一条请求。同步更新内存，落盘异步。 */
export function recordRequest(line: RequestLogLine, body?: TraceBodyInput | null): void {
  const logId = line.id ?? generateLogId(line.ts);
  line.id = logId;
  if (body) {
    line.hasBody = enqueueBodyWrite(logId, line.ts, body);
  }

  const day = localDateKey(new Date(line.ts));
  const dims = ["total", `upstream:${line.upId}`, `key:${line.keyId}`, `model:${line.model}`];
  for (const dim of dims) {
    addTo(bucketOf(day, dim), line);
    state.dirtyKeys.add(`${day}\u0000${dim}`);
  }

  const minute = Math.floor(line.ts / 60_000);
  let mb = state.recent.get(minute);
  if (!mb) {
    mb = { req: 0, err: 0, pt: 0, ct: 0 };
    state.recent.set(minute, mb);
  }
  mb.req += 1;
  if (line.status >= 400 || line.err) mb.err += 1;
  mb.pt += line.pt;
  mb.ct += line.ct;
  if (state.recent.size > RECENT_MINUTES) {
    const keys = [...state.recent.keys()].sort((a, b) => a - b);
    for (const k of keys.slice(0, keys.length - RECENT_MINUTES)) state.recent.delete(k);
  }

  scheduleFlush();
  if (isMysqlConfigured()) {
    enqueueMysqlLog(line);
  } else {
    state.pendingLines.push(JSON.stringify(line) + "\n");
    if (state.pendingLines.length >= 200) void flushLogs();
    else scheduleLogFlush();
  }
}

/** 当日某维度已经用掉的量，用于下游 key 的日限额判断。 */
export function usedToday(dim: string): { req: number; tokens: number } {
  const b = state.usage.days[localDateKey()]?.[dim];
  if (!b) return { req: 0, tokens: 0 };
  return { req: b.req, tokens: b.pt + b.ct };
}

export interface RecentPoint {
  minute: number;
  req: number;
  err: number;
  pt: number;
  ct: number;
}

export function recentSeries(minutes = 60, now = Date.now()): RecentPoint[] {
  const current = Math.floor(now / 60_000);
  const out: RecentPoint[] = [];
  for (let i = minutes - 1; i >= 0; i--) {
    const minute = current - i;
    const b = state.recent.get(minute);
    out.push({ minute, req: b?.req ?? 0, err: b?.err ?? 0, pt: b?.pt ?? 0, ct: b?.ct ?? 0 });
  }
  return out;
}

export function todayBuckets(): Record<string, Bucket> {
  return state.usage.days[localDateKey()] ?? {};
}

/** 异步获取当日最新统计桶：先加载或刷新本进程脏桶，再从 MySQL 同步当日最新汇总（多 worker 安全）。 */
export async function getTodayBuckets(): Promise<Record<string, Bucket>> {
  await loadUsage();
  const day = localDateKey();
  if (isMysqlConfigured() && (await initMysql())) {
    await flushUsage();
    const dayMap = await loadMysqlUsageForDay(day);
    state.usage.days[day] = dayMap;
    return dayMap;
  }
  return state.usage.days[day] ?? {};
}

/** 把累加桶换算成展示用的指标（含均值）。 */
export interface Summary {
  req: number;
  err: number;
  pt: number;
  ct: number;
  cachedPt: number;
  tokens: number;
  avgTtftMs: number;
  avgMs: number;
}

export function summarize(bucket?: Bucket): Summary {
  const b = bucket ?? emptyBucket();
  return {
    req: b.req,
    err: b.err,
    pt: b.pt,
    ct: b.ct,
    cachedPt: b.cachedPt ?? 0,
    tokens: b.pt + b.ct,
    avgTtftMs: b.ttftN ? Math.round(b.ttftSum / b.ttftN) : 0,
    avgMs: b.req ? Math.round(b.msSum / b.req) : 0,
  };
}

export function bucketFor(day: string, dim: string): Bucket | undefined {
  return state.usage.days[day]?.[dim];
}

export function dayKeys(): string[] {
  return Object.keys(state.usage.days).sort().reverse();
}

// ---------------------------------------------------------------------------
// 明细日志读取与清理
// ---------------------------------------------------------------------------

const MAX_READ_BYTES = 16 * 1024 * 1024;
const MAX_SCAN_MATCHES = 10_000;

async function readJsonlLines(file: string): Promise<string[]> {
  try {
    const stat = await fs.stat(file);
    const start = Math.max(0, stat.size - MAX_READ_BYTES);
    const fh = await fs.open(file, "r");
    let text: string;
    try {
      const buf = Buffer.alloc(stat.size - start);
      await fh.read(buf, 0, buf.length, start);
      text = buf.toString("utf8");
    } finally {
      await fh.close();
    }
    const lines = text.split("\n");
    // 如果从文件中间截断读取，首行可能不完整，跳过它
    if (start > 0 && lines.length > 0) lines.shift();
    return lines;
  } catch {
    return [];
  }
}

/** 按条件从本地按天 JSONL 明细里查询、排序与分页。 */
export async function readLogs(options: LogQueryOptions = {}, logDir = LOG_DIR): Promise<RequestLogLine[]> {
  const limit = Math.max(1, options.limit ?? 200);
  const offset = Math.max(0, options.offset ?? 0);
  const filter = options.filter;
  const sortBy = options.sortBy ?? "ts";
  const sortDir = options.sortDir ?? "desc";

  let names: string[];
  try {
    names = await fs.readdir(logDir);
  } catch {
    return [];
  }

  let files = names
    .filter((name) => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(name))
    .map((name) => ({ name, date: name.slice(0, 10) }))
    .sort((a, b) => b.date.localeCompare(a.date));

  const fromDateKey =
    filter?.from !== undefined && Number.isFinite(filter.from)
      ? localDateKey(new Date(filter.from - 86_400_000))
      : null;
  const toDateKey =
    filter?.to !== undefined && Number.isFinite(filter.to)
      ? localDateKey(new Date(filter.to + 86_400_000))
      : null;

  if (fromDateKey) files = files.filter((f) => f.date >= fromDateKey);
  if (toDateKey) files = files.filter((f) => f.date <= toDateKey);
  if (!fromDateKey && !toDateKey) files = files.slice(0, 30);

  const isDefaultDesc = sortBy === "ts" && sortDir === "desc";
  const targetStop = isDefaultDesc ? offset + limit : MAX_SCAN_MATCHES;
  const matched: RequestLogLine[] = [];

  for (const f of files) {
    if (matched.length >= targetStop) break;
    const lines = await readJsonlLines(path.join(logDir, f.name));
    for (let i = lines.length - 1; i >= 0; i--) {
      const raw = lines[i].trim();
      if (!raw) continue;
      let parsed: RequestLogLine;
      try {
        parsed = JSON.parse(raw) as RequestLogLine;
      } catch {
        continue;
      }
      if (!matchesLogFilter(parsed, filter)) continue;
      matched.push(parsed);
      if (matched.length >= targetStop) break;
    }
  }

  matched.sort((a, b) => compareLogRows(a, b, sortBy === "cost" ? "ts" : sortBy, sortBy === "cost" ? "desc" : sortDir));
  return matched.slice(offset, offset + limit);
}

/** 按 logId 从内存缓冲与本地 JSONL 文件中查找单条请求元数据。 */
export async function getLocalLogById(id: string, logDir = LOG_DIR): Promise<RequestLogLine | null> {
  for (let i = state.pendingLines.length - 1; i >= 0; i--) {
    const raw = state.pendingLines[i].trim();
    if (!raw) continue;
    try {
      const parsed = JSON.parse(raw) as RequestLogLine;
      if (parsed.id === id) return parsed;
    } catch {
      continue;
    }
  }

  let candidateFiles: string[] = [];
  const ts = parseLogIdTs(id);
  if (ts !== null) {
    const seen = new Set<string>();
    for (const offsetMs of [0, -86_400_000, 86_400_000]) {
      const name = `${localDateKey(new Date(ts + offsetMs))}.jsonl`;
      if (!seen.has(name)) {
        seen.add(name);
        candidateFiles.push(name);
      }
    }
  } else {
    let names: string[];
    try {
      names = await fs.readdir(logDir);
    } catch {
      return null;
    }
    candidateFiles = names
      .filter((name) => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(name))
      .sort((a, b) => b.localeCompare(a))
      .slice(0, 30);
  }

  for (const name of candidateFiles) {
    const lines = await readJsonlLines(path.join(logDir, name));
    for (let i = lines.length - 1; i >= 0; i--) {
      const raw = lines[i].trim();
      if (!raw) continue;
      try {
        const parsed = JSON.parse(raw) as RequestLogLine;
        if (parsed.id === id) return parsed;
      } catch {
        continue;
      }
    }
  }

  return null;
}

/** 删掉超过保留期的明细文件。启动时和每日跑一次。 */
export async function cleanupOldLogs(retentionDays: number, now = Date.now()): Promise<number> {
  let removed = 0;
  let names: string[];
  try {
    names = await fs.readdir(LOG_DIR);
  } catch {
    return 0;
  }
  const cutoff = now - retentionDays * 86_400_000;
  for (const name of names) {
    if (!name.endsWith(".jsonl")) continue;
    const datePart = name.slice(0, 10);
    const ts = Date.parse(`${datePart}T00:00:00`);
    if (!Number.isFinite(ts)) continue;
    if (ts < cutoff) {
      await fs.unlink(path.join(LOG_DIR, name)).catch(() => undefined);
      removed += 1;
    }
  }
  return removed;
}