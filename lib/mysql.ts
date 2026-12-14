import crypto from "node:crypto";
import { gunzipSync } from "node:zlib";
import mysql, { type Pool, type ResultSetHeader, type RowDataPacket } from "mysql2/promise";
import { readBodyFile } from "./body-store";
import type { Bucket, Config, RequestLogLine } from "./types";
import type { LogQueryOptions, LogSortField } from "./log-query";

export type { TraceBodyInput } from "./body-store";

/**
 * 异步批量写入 MySQL：
 * - 转发链路零阻塞：只入内存缓冲队列，按条数 / 字节 / 定时批量刷盘。
 * - 冷热分离：request_logs 存轻量化元数据；请求/响应正文由 body-store 异步写本地压缩文件。
 * - 兼容读取：查询正文详情时优先读本地文件，读不到时只读回查旧版 request_bodies 表。
 */

export interface LogDetail {
  log: RequestLogLine;
  req: string | null;
  resp: string | null;
  truncated: boolean;
}

interface QueuedEntry {
  line: RequestLogLine;
  bytes: number;
}

interface MysqlState {
  pool: Pool | null;
  ready: boolean;
  initPromise: Promise<boolean> | null;
  legacyBodiesTableMissing: boolean;
  queue: QueuedEntry[];
  queueBytes: number;
  flushTimer: ReturnType<typeof setTimeout> | null;
  flushing: Promise<void> | null;
}

const FLUSH_ITEMS = 100;
const FLUSH_BYTES = 2 * 1024 * 1024;
const FLUSH_INTERVAL_MS = 1500;
const MAX_QUEUE_BYTES = 16 * 1024 * 1024;
const META_ESTIMATE_BYTES = 256;

const g = globalThis as unknown as { __aiProxyMysql?: MysqlState };
const state: MysqlState = (g.__aiProxyMysql ??= {
  pool: null,
  ready: false,
  initPromise: null,
  legacyBodiesTableMissing: false,
  queue: [],
  queueBytes: 0,
  flushTimer: null,
  flushing: null,
});

export function isMysqlConfigured(): boolean {
  return Boolean(process.env.MYSQL_URL?.trim());
}

/** 生成 26 位按时间有序的唯一 ID（12 位 base36 时间戳 + 14 位随机 base36）。 */
export function generateLogId(ts = Date.now()): string {
  const timePart = Math.max(0, Math.floor(ts)).toString(36).padStart(12, "0").slice(-12);
  let randPart = "";
  for (let i = 0; i < 14; i++) {
    randPart += crypto.randomInt(36).toString(36);
  }
  return timePart + randPart;
}

const CREATE_LOGS_SQL = `
CREATE TABLE IF NOT EXISTS request_logs (
  id        CHAR(26) PRIMARY KEY,
  ts        BIGINT NOT NULL,
  key_id    VARCHAR(64) NOT NULL,
  up_id     VARCHAR(64) NOT NULL,
  model     VARCHAR(128) NOT NULL,
  status    SMALLINT NOT NULL,
  stream    TINYINT(1) NOT NULL DEFAULT 0,
  pt        INT NOT NULL DEFAULT 0,
  ct        INT NOT NULL DEFAULT 0,
  cached_pt INT NOT NULL DEFAULT 0,
  ttft_ms   INT NOT NULL DEFAULT 0,
  ms        INT NOT NULL DEFAULT 0,
  retries   TINYINT NOT NULL DEFAULT 0,
  err       VARCHAR(512) NULL,
  has_body  TINYINT(1) NOT NULL DEFAULT 0,
  trace_id  CHAR(32) NULL,
  INDEX idx_ts (ts DESC),
  INDEX idx_key_ts (key_id, ts DESC),
  INDEX idx_up_ts (up_id, ts DESC),
  INDEX idx_model_ts (model, ts DESC),
  INDEX idx_trace_id (trace_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`;

const CREATE_CONFIG_SQL = `
CREATE TABLE IF NOT EXISTS app_config (
  k          VARCHAR(64) PRIMARY KEY,
  value      LONGTEXT NOT NULL,
  updated_at BIGINT NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`;

const CREATE_USAGE_SQL = `
CREATE TABLE IF NOT EXISTS usage_daily (
  day       CHAR(10) NOT NULL,
  dim       VARCHAR(160) NOT NULL,
  req       BIGINT NOT NULL DEFAULT 0,
  err       BIGINT NOT NULL DEFAULT 0,
  pt        BIGINT NOT NULL DEFAULT 0,
  ct        BIGINT NOT NULL DEFAULT 0,
  cached_pt BIGINT NOT NULL DEFAULT 0,
  ttft_sum  BIGINT NOT NULL DEFAULT 0,
  ttft_n    BIGINT NOT NULL DEFAULT 0,
  ms_sum    BIGINT NOT NULL DEFAULT 0,
  PRIMARY KEY (day, dim),
  INDEX idx_day (day)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`;

async function ensureDatabaseExists(url: string): Promise<void> {
  const parsed = new URL(url);
  const dbName = decodeURIComponent(parsed.pathname.replace(/^\/+/, ""));
  if (!/^[a-zA-Z0-9_-]+$/.test(dbName)) {
    throw new Error(`非法数据库名: ${dbName}`);
  }
  const adminUrl = new URL(url);
  adminUrl.pathname = "/";
  const conn = await mysql.createConnection(adminUrl.toString());
  try {
    await conn.query(`CREATE DATABASE IF NOT EXISTS \`${dbName}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
  } finally {
    await conn.end();
  }
}

async function ensureRequestLogsColumns(pool: Pool): Promise<void> {
  const [cols] = await pool.query<RowDataPacket[]>("SHOW COLUMNS FROM request_logs LIKE 'trace_id'");
  if (cols.length === 0) {
    try {
      await pool.query("ALTER TABLE request_logs ADD COLUMN trace_id CHAR(32) NULL");
    } catch (err) {
      const dbErr = err as { code?: string; errno?: number };
      if (dbErr.code !== "ER_DUP_FIELDNAME" && dbErr.errno !== 1060) throw err;
    }
  }
  const [indexes] = await pool.query<RowDataPacket[]>("SHOW INDEX FROM request_logs WHERE Key_name = 'idx_trace_id'");
  if (indexes.length === 0) {
    try {
      await pool.query("ALTER TABLE request_logs ADD INDEX idx_trace_id (trace_id)");
    } catch (err) {
      const dbErr = err as { code?: string; errno?: number };
      if (dbErr.code !== "ER_DUP_KEYNAME" && dbErr.errno !== 1061) throw err;
    }
  }
}

export async function initMysql(): Promise<boolean> {
  const url = process.env.MYSQL_URL?.trim();
  if (!url) return false;
  if (state.ready && state.pool) return true;
  if (state.initPromise) return state.initPromise;

  state.initPromise = (async () => {
    try {
      const pool =
        state.pool ??
        mysql.createPool({
          uri: url,
          connectionLimit: 4,
          queueLimit: 20,
          waitForConnections: true,
          connectTimeout: 5000,
          enableKeepAlive: true,
        });
      state.pool = pool;
      state.legacyBodiesTableMissing = false;
      try {
        await pool.query(CREATE_LOGS_SQL);
      } catch (err) {
        const dbErr = err as { code?: string; errno?: number };
        if (dbErr.code === "ER_BAD_DB_ERROR" || dbErr.errno === 1049) {
          await ensureDatabaseExists(url);
          await pool.query(CREATE_LOGS_SQL);
        } else {
          throw err;
        }
      }
      await ensureRequestLogsColumns(pool);
      await pool.query(CREATE_CONFIG_SQL);
      await pool.query(CREATE_USAGE_SQL);
      state.ready = true;
      return true;
    } catch (err) {
      console.error("[mysql] 初始化失败:", (err as Error).message);
      await state.pool?.end().catch(() => undefined);
      state.pool = null;
      state.ready = false;
      return false;
    } finally {
      state.initPromise = null;
    }
  })();

  return state.initPromise;
}

interface ConfigRow extends RowDataPacket {
  value: string;
}

export async function loadMysqlConfig(): Promise<unknown | null> {
  const ok = await initMysql();
  if (!ok || !state.pool) throw new Error("MySQL 未就绪");
  const [rows] = await state.pool.query<ConfigRow[]>(
    "SELECT value FROM app_config WHERE k = 'main' LIMIT 1",
  );
  if (rows.length === 0) return null;
  return JSON.parse(rows[0].value);
}

export async function saveMysqlConfig(config: Config): Promise<void> {
  const ok = await initMysql();
  if (!ok || !state.pool) throw new Error("MySQL 未就绪");
  await state.pool.query(
    "INSERT INTO app_config (k, value, updated_at) VALUES ('main', ?, ?) ON DUPLICATE KEY UPDATE value = VALUES(value), updated_at = VALUES(updated_at)",
    [JSON.stringify(config), Date.now()],
  );
}

interface UsageRow extends RowDataPacket {
  day: string;
  dim: string;
  req: number | string;
  err: number | string;
  pt: number | string;
  ct: number | string;
  cached_pt: number | string;
  ttft_sum: number | string;
  ttft_n: number | string;
  ms_sum: number | string;
}

function usageRowToBucket(r: UsageRow): Bucket {
  const cachedPt = Number(r.cached_pt) || 0;
  return {
    req: Number(r.req) || 0,
    err: Number(r.err) || 0,
    pt: Number(r.pt) || 0,
    ct: Number(r.ct) || 0,
    ...(cachedPt > 0 ? { cachedPt } : {}),
    ttftSum: Number(r.ttft_sum) || 0,
    ttftN: Number(r.ttft_n) || 0,
    msSum: Number(r.ms_sum) || 0,
  };
}

export async function loadMysqlUsage(): Promise<Record<string, Record<string, Bucket>>> {
  const ok = await initMysql();
  if (!ok || !state.pool) throw new Error("MySQL 未就绪");
  const [rows] = await state.pool.query<UsageRow[]>(
    "SELECT day, dim, req, err, pt, ct, cached_pt, ttft_sum, ttft_n, ms_sum FROM usage_daily",
  );
  const days: Record<string, Record<string, Bucket>> = {};
  for (const r of rows) {
    const dayMap = (days[r.day] ??= {});
    dayMap[r.dim] = usageRowToBucket(r);
  }
  return days;
}

export async function loadMysqlUsageForDay(day: string): Promise<Record<string, Bucket>> {
  const ok = await initMysql();
  if (!ok || !state.pool) throw new Error("MySQL 未就绪");
  const [rows] = await state.pool.query<UsageRow[]>(
    "SELECT day, dim, req, err, pt, ct, cached_pt, ttft_sum, ttft_n, ms_sum FROM usage_daily WHERE day = ?",
    [day],
  );
  const dayMap: Record<string, Bucket> = {};
  for (const r of rows) {
    dayMap[r.dim] = usageRowToBucket(r);
  }
  return dayMap;
}

export async function upsertMysqlUsageBuckets(
  entries: { day: string; dim: string; bucket: Bucket }[],
): Promise<void> {
  if (entries.length === 0) return;
  const ok = await initMysql();
  if (!ok || !state.pool) throw new Error("MySQL 未就绪");

  const sql = `INSERT INTO usage_daily (day, dim, req, err, pt, ct, cached_pt, ttft_sum, ttft_n, ms_sum)
    VALUES ?
    ON DUPLICATE KEY UPDATE
      req = VALUES(req),
      err = VALUES(err),
      pt = VALUES(pt),
      ct = VALUES(ct),
      cached_pt = VALUES(cached_pt),
      ttft_sum = VALUES(ttft_sum),
      ttft_n = VALUES(ttft_n),
      ms_sum = VALUES(ms_sum)`;

  for (let i = 0; i < entries.length; i += 500) {
    const rows = entries.slice(i, i + 500).map(({ day, dim, bucket }) => [
      day.slice(0, 10),
      dim.slice(0, 160),
      bucket.req,
      bucket.err,
      bucket.pt,
      bucket.ct,
      bucket.cachedPt ?? 0,
      bucket.ttftSum,
      bucket.ttftN,
      bucket.msSum,
    ]);
    await state.pool.query(sql, [rows]);
  }
}

function scheduleFlush(): void {
  if (state.flushTimer) return;
  state.flushTimer = setTimeout(() => {
    state.flushTimer = null;
    void flushMysqlLogs();
  }, FLUSH_INTERVAL_MS);
  state.flushTimer.unref?.();
}

export function enqueueMysqlLog(line: RequestLogLine): void {
  if (!isMysqlConfigured()) return;

  const bytes = META_ESTIMATE_BYTES;

  if (state.queueBytes + bytes > MAX_QUEUE_BYTES) {
    while (state.queue.length > 0 && state.queueBytes + bytes > MAX_QUEUE_BYTES) {
      const dropped = state.queue.shift()!;
      state.queueBytes = Math.max(0, state.queueBytes - dropped.bytes);
    }
  }

  const normalizedLine: RequestLogLine = {
    ...line,
    id: line.id ?? generateLogId(line.ts),
    hasBody: Boolean(line.hasBody),
  };

  state.queue.push({ line: normalizedLine, bytes });
  state.queueBytes += bytes;

  if (state.queue.length >= FLUSH_ITEMS || state.queueBytes >= FLUSH_BYTES) {
    if (state.flushTimer) {
      clearTimeout(state.flushTimer);
      state.flushTimer = null;
    }
    void flushMysqlLogs();
  } else {
    scheduleFlush();
  }
}

async function flushOnce(): Promise<void> {
  if (state.queue.length === 0) return;
  const ok = await initMysql();
  if (!ok || !state.pool) {
    // MySQL 暂不可用时清空缓冲避免内存无界滞留
    state.queue = [];
    state.queueBytes = 0;
    return;
  }

  while (state.queue.length > 0) {
    const batch: QueuedEntry[] = [];
    let batchBytes = 0;
    while (state.queue.length > 0 && batch.length < FLUSH_ITEMS) {
      const next = state.queue[0];
      if (batch.length > 0 && batchBytes + next.bytes > FLUSH_BYTES) break;
      state.queue.shift();
      batch.push(next);
      batchBytes += next.bytes;
    }
    state.queueBytes = Math.max(0, state.queueBytes - batchBytes);

    const logRows = batch.map(({ line }) => [
      line.id ?? generateLogId(line.ts),
      line.ts,
      line.keyId.slice(0, 64),
      line.upId.slice(0, 64),
      line.model.slice(0, 128),
      line.status,
      line.stream ? 1 : 0,
      line.pt,
      line.ct,
      line.cachedPt ?? 0,
      line.ttftMs,
      line.ms,
      Math.min(127, Math.max(0, line.retries)),
      line.err ? line.err.slice(0, 512) : null,
      line.hasBody ? 1 : 0,
      line.traceId ? line.traceId.slice(0, 32) : null,
    ]);

    try {
      await state.pool.query(
        "INSERT INTO request_logs (id, ts, key_id, up_id, model, status, stream, pt, ct, cached_pt, ttft_ms, ms, retries, err, has_body, trace_id) VALUES ?",
        [logRows],
      );
    } catch (err) {
      console.error("[mysql] 批量写入日志失败:", (err as Error).message);
    }
  }
}

export async function flushMysqlLogs(): Promise<void> {
  if (state.flushing) return state.flushing;
  state.flushing = flushOnce().finally(() => {
    state.flushing = null;
  });
  return state.flushing;
}

interface LogRow extends RowDataPacket {
  id: string;
  ts: number | string;
  key_id: string;
  up_id: string;
  model: string;
  status: number;
  stream: number;
  pt: number;
  ct: number;
  cached_pt: number;
  ttft_ms: number;
  ms: number;
  retries: number;
  err: string | null;
  has_body: number;
  trace_id: string | null;
}

function rowToLog(r: LogRow): RequestLogLine {
  return {
    id: r.id,
    ...(r.trace_id ? { traceId: r.trace_id } : {}),
    ts: Number(r.ts),
    keyId: r.key_id,
    upId: r.up_id,
    model: r.model,
    status: Number(r.status),
    stream: Boolean(r.stream),
    pt: Number(r.pt),
    ct: Number(r.ct),
    cachedPt: Number(r.cached_pt) || undefined,
    ttftMs: Number(r.ttft_ms),
    ms: Number(r.ms),
    retries: Number(r.retries),
    err: r.err ?? null,
    hasBody: Boolean(r.has_body),
  };
}

const MYSQL_SORT_COLUMN: Record<Exclude<LogSortField, "cost">, string> = {
  ts: "ts",
  model: "model",
  status: "status",
  pt: "pt",
  ct: "ct",
  ttftMs: "ttft_ms",
  ms: "ms",
  retries: "retries",
};

export async function queryMysqlLogs(options: LogQueryOptions = {}): Promise<RequestLogLine[]> {
  const ok = await initMysql();
  if (!ok || !state.pool) return [];

  const limit = Math.max(1, options.limit ?? 200);
  const offset = Math.max(0, options.offset ?? 0);
  const filter = options.filter;
  const sortBy = options.sortBy ?? "ts";
  const sortDir = options.sortDir === "asc" ? "ASC" : "DESC";

  const where: string[] = [];
  const params: unknown[] = [];

  if (filter?.keyId) {
    where.push("key_id = ?");
    params.push(filter.keyId);
  }
  if (filter?.upId) {
    where.push("up_id = ?");
    params.push(filter.upId);
  }
  if (filter?.model) {
    const m = filter.model.trim().toLowerCase();
    if (m) {
      where.push("LOCATE(?, LOWER(model)) > 0");
      params.push(m);
    }
  }
  if (filter?.q) {
    const q = filter.q.trim().toLowerCase();
    if (q) {
      where.push(
        "(LOCATE(?, LOWER(COALESCE(err, ''))) > 0 OR LOCATE(?, LOWER(model)) > 0 OR LOCATE(?, LOWER(id)) > 0 OR LOCATE(?, LOWER(COALESCE(trace_id, ''))) > 0)",
      );
      params.push(q, q, q, q);
    }
  }
  if (filter?.status) {
    if (filter.status === "error") {
      where.push("(status >= 400 OR err IS NOT NULL)");
    } else if (filter.status === "ok") {
      where.push("(status < 400 AND err IS NULL)");
    } else if (filter.status === "429") {
      where.push("status = 429");
    } else if (filter.status === "4xx") {
      where.push("(status >= 400 AND status < 500)");
    } else if (filter.status === "5xx") {
      where.push("status >= 500");
    } else if (/^\d{3}$/.test(filter.status)) {
      where.push("status = ?");
      params.push(Number(filter.status));
    }
  }
  if (filter?.stream === "true") {
    where.push("stream = 1");
  } else if (filter?.stream === "false") {
    where.push("stream = 0");
  }
  if (filter?.retried === "yes") {
    where.push("retries > 0");
  } else if (filter?.retried === "no") {
    where.push("retries = 0");
  }
  if (filter?.hasBody === "true") {
    where.push("has_body = 1");
  } else if (filter?.hasBody === "false") {
    where.push("has_body = 0");
  }
  if (filter?.minMs !== undefined && Number.isFinite(filter.minMs) && filter.minMs > 0) {
    where.push("ms >= ?");
    params.push(Math.floor(filter.minMs));
  }
  if (filter?.from !== undefined && Number.isFinite(filter.from)) {
    where.push("ts >= ?");
    params.push(Math.floor(filter.from));
  }
  if (filter?.to !== undefined && Number.isFinite(filter.to)) {
    where.push("ts <= ?");
    params.push(Math.floor(filter.to));
  }

  const col = sortBy === "cost" ? "ts" : MYSQL_SORT_COLUMN[sortBy];
  const dir = sortBy === "cost" ? "DESC" : sortDir;
  const orderBy =
    sortBy === "status"
      ? `status ${dir}, (err IS NOT NULL) ${dir}, ts DESC, id DESC`
      : col === "ts"
        ? `ts ${dir}, id ${dir}`
        : `${col} ${dir}, ts DESC, id DESC`;

  const sql = `SELECT id, ts, key_id, up_id, model, status, stream, pt, ct, cached_pt, ttft_ms, ms, retries, err, has_body, trace_id
    FROM request_logs
    ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
    ORDER BY ${orderBy}
    LIMIT ? OFFSET ?`;
  params.push(limit, offset);

  const [rows] = await state.pool.query<LogRow[]>(sql, params);
  return rows.map(rowToLog);
}

interface BodyRow extends RowDataPacket {
  req_gz: Buffer | Uint8Array | null;
  resp_gz: Buffer | Uint8Array | null;
  truncated: number;
}

function unzipField(raw: Buffer | Uint8Array | null): string | null {
  if (!raw || raw.length === 0) return null;
  try {
    return gunzipSync(Buffer.from(raw)).toString("utf8");
  } catch {
    return null;
  }
}

const CLEANUP_BATCH_SIZE = 500;
const CLEANUP_MAX_ROUNDS = 100;
const CLEANUP_SLEEP_MS = 200;

export async function getMysqlLogBody(id: string): Promise<LogDetail | null> {
  const ok = await initMysql();
  if (!ok || !state.pool) return null;

  const [logRows] = await state.pool.query<LogRow[]>(
    "SELECT id, ts, key_id, up_id, model, status, stream, pt, ct, cached_pt, ttft_ms, ms, retries, err, has_body, trace_id FROM request_logs WHERE id = ? LIMIT 1",
    [id],
  );
  if (logRows.length === 0) return null;

  const log = rowToLog(logRows[0]);
  const fileBody = await readBodyFile(log.id ?? id, log.ts);
  if (fileBody) {
    return {
      log,
      req: fileBody.req,
      resp: fileBody.resp,
      truncated: fileBody.truncated,
    };
  }

  let bodyRow: BodyRow | undefined;
  if (log.hasBody && !state.legacyBodiesTableMissing) {
    try {
      const [bodyRows] = await state.pool.query<BodyRow[]>(
        "SELECT req_gz, resp_gz, truncated FROM request_bodies WHERE log_id = ? LIMIT 1",
        [id],
      );
      bodyRow = bodyRows[0];
    } catch (err) {
      const dbErr = err as { code?: string; errno?: number; message?: string };
      if (dbErr.code === "ER_NO_SUCH_TABLE" || dbErr.errno === 1146) {
        state.legacyBodiesTableMissing = true;
      } else {
        console.warn("[mysql] 读取旧正文表失败:", dbErr.message ?? String(err));
      }
    }
  }

  return {
    log,
    req: bodyRow ? unzipField(bodyRow.req_gz) : null,
    resp: bodyRow ? unzipField(bodyRow.resp_gz) : null,
    truncated: bodyRow ? Boolean(bodyRow.truncated) : false,
  };
}

export async function cleanupMysqlLogs(retentionDays: number, now = Date.now()): Promise<number> {
  const ok = await initMysql();
  if (!ok || !state.pool) return 0;

  const cutoff = now - retentionDays * 86_400_000;
  let removed = 0;

  for (let round = 0; round < CLEANUP_MAX_ROUNDS; round++) {
    const [res] = await state.pool.query<ResultSetHeader>(
      "DELETE FROM request_logs WHERE ts < ? LIMIT ?",
      [cutoff, CLEANUP_BATCH_SIZE],
    );
    const affected = res.affectedRows ?? 0;
    removed += affected;
    if (affected < CLEANUP_BATCH_SIZE) break;
    await new Promise((resolve) => setTimeout(resolve, CLEANUP_SLEEP_MS));
  }
  return removed;
}
