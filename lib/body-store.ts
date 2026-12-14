import { promises as fs } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { gunzip, gzip } from "node:zlib";

const gzipAsync = promisify(gzip);
const gunzipAsync = promisify(gunzip);

/**
 * 请求/响应正文的文件归档存储（方案 B）：
 * - 按本地日期与小时分目录写入 `${DATA_DIR}/bodies/YYYY-MM-DD/HH/<logId>.json.gz`
 * - 内存队列 + 固定并发异步 gzip 落盘，超出背压上限时丢弃正文，不阻塞转发链路
 * - 永不自动删除正文文件
 */

const DATA_DIR = process.env.DATA_DIR
  ? path.resolve(process.env.DATA_DIR)
  : path.join(process.cwd(), "data");

export const BODY_DIR = path.join(DATA_DIR, "bodies");
export const MAX_BODY_QUEUE_BYTES = 16 * 1024 * 1024;
export const WRITE_CONCURRENCY = 4;

const SAFE_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;

export interface TraceBodyInput {
  req: string;
  resp: string;
  truncated: boolean;
}

export interface StoredBody {
  req: string | null;
  resp: string | null;
  truncated: boolean;
}

interface QueuedBody {
  id: string;
  ts: number;
  body: TraceBodyInput;
  bytes: number;
  baseDir: string;
}

interface BodyStoreState {
  queue: QueuedBody[];
  queueBytes: number;
  active: number;
  inFlight: Map<string, StoredBody>;
  flushWaiters: (() => void)[];
  ensuredDirs: Set<string>;
}

const g = globalThis as unknown as { __aiProxyBodyStore?: BodyStoreState };
const state: BodyStoreState = (g.__aiProxyBodyStore ??= {
  queue: [],
  queueBytes: 0,
  active: 0,
  inFlight: new Map(),
  flushWaiters: [],
  ensuredDirs: new Set(),
});

function inFlightKey(baseDir: string, id: string): string {
  return `${baseDir}\0${id}`;
}

/** 从 26 位 base36 logId 中还原毫秒时间戳（前 12 位为时间戳）。 */
export function parseLogIdTs(id: string): number | null {
  if (!/^[0-9a-z]{26}$/.test(id)) return null;
  const ts = parseInt(id.slice(0, 12), 36);
  return Number.isFinite(ts) && ts > 0 ? ts : null;
}

/** 计算正文压缩文件的绝对路径；若 id 非法或无法定位时间戳则返回 null。 */
export function bodyFilePath(id: string, ts?: number, baseDir = BODY_DIR): string | null {
  if (!SAFE_ID_RE.test(id)) return null;
  const effectiveTs = typeof ts === "number" && Number.isFinite(ts) ? ts : parseLogIdTs(id);
  if (effectiveTs === null) return null;

  const d = new Date(effectiveTs);
  if (!Number.isFinite(d.getTime())) return null;
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  const hh = String(d.getHours()).padStart(2, "0");
  return path.join(baseDir, `${yyyy}-${mm}-${dd}`, hh, `${id}.json.gz`);
}

async function ensureDir(dir: string): Promise<void> {
  if (state.ensuredDirs.has(dir)) return;
  await fs.mkdir(dir, { recursive: true });
  if (state.ensuredDirs.size > 200) state.ensuredDirs.clear();
  state.ensuredDirs.add(dir);
}

async function writeBodyFile(item: QueuedBody): Promise<void> {
  const filePath = bodyFilePath(item.id, item.ts, item.baseDir);
  if (!filePath) return;

  const dir = path.dirname(filePath);
  const tmp = `${filePath}.${process.pid}.tmp`;
  const payload = JSON.stringify({
    req: item.body.req || null,
    resp: item.body.resp || null,
    truncated: Boolean(item.body.truncated),
  });

  try {
    const gz = await gzipAsync(Buffer.from(payload, "utf8"));
    await ensureDir(dir);
    try {
      await fs.writeFile(tmp, gz);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        state.ensuredDirs.delete(dir);
        await ensureDir(dir);
        await fs.writeFile(tmp, gz);
      } else {
        throw err;
      }
    }
    await fs.rename(tmp, filePath);
  } catch (err) {
    await fs.unlink(tmp).catch(() => undefined);
    console.error("[body-store] 写入正文文件失败:", (err as Error).message);
  }
}

function notifyWaitersIfIdle(): void {
  if (state.active === 0 && state.queue.length === 0 && state.flushWaiters.length > 0) {
    const waiters = state.flushWaiters.splice(0);
    for (const resolve of waiters) resolve();
  }
}

function pumpQueue(): void {
  while (state.active < WRITE_CONCURRENCY && state.queue.length > 0) {
    const item = state.queue.shift()!;
    state.queueBytes = Math.max(0, state.queueBytes - item.bytes);
    state.active += 1;
    const key = inFlightKey(item.baseDir, item.id);

    void writeBodyFile(item).finally(() => {
      state.inFlight.delete(key);
      state.active -= 1;
      pumpQueue();
      notifyWaitersIfIdle();
    });
  }
}

/** 将请求/响应正文加入异步写入队列；超出背压上限或路径非法时丢弃并返回 false。 */
export function enqueueBodyWrite(
  id: string,
  ts: number,
  body: TraceBodyInput,
  baseDir = BODY_DIR,
): boolean {
  if (!bodyFilePath(id, ts, baseDir)) return false;

  const bytes = Buffer.byteLength(body.req, "utf8") + Buffer.byteLength(body.resp, "utf8");
  if (state.queueBytes + bytes > MAX_BODY_QUEUE_BYTES) {
    return false;
  }

  state.inFlight.set(inFlightKey(baseDir, id), {
    req: body.req || null,
    resp: body.resp || null,
    truncated: Boolean(body.truncated),
  });
  state.queue.push({ id, ts, body, bytes, baseDir });
  state.queueBytes += bytes;
  pumpQueue();
  return true;
}

/** 等待所有排队和写入中的正文落盘完成。 */
export async function flushBodyWrites(): Promise<void> {
  if (state.active === 0 && state.queue.length === 0) return;
  await new Promise<void>((resolve) => {
    state.flushWaiters.push(resolve);
  });
}

/** 按 logId（及可选时间戳）读取正文；优先命中尚未落盘的内存缓存。 */
export async function readBodyFile(
  id: string,
  ts?: number,
  baseDir = BODY_DIR,
): Promise<StoredBody | null> {
  if (!SAFE_ID_RE.test(id)) return null;

  const cached = state.inFlight.get(inFlightKey(baseDir, id));
  if (cached) return cached;

  const filePath = bodyFilePath(id, ts, baseDir);
  if (!filePath) return null;

  try {
    const gz = await fs.readFile(filePath);
    const raw = await gunzipAsync(gz);
    const parsed = JSON.parse(raw.toString("utf8")) as {
      req?: unknown;
      resp?: unknown;
      truncated?: unknown;
    };
    return {
      req: typeof parsed.req === "string" ? parsed.req : null,
      resp: typeof parsed.resp === "string" ? parsed.resp : null,
      truncated: Boolean(parsed.truncated),
    };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    return null;
  }
}
