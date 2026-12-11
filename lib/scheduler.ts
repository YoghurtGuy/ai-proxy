import type { Config, DownstreamKey, QuotaSnapshot, TrafficSettings, Upstream } from "./types";
import { modelAllowed, resolveUpstreamModel, upstreamSupportsModel } from "./types";

/**
 * 调度器。全部状态在内存里，Node 单线程执行，所以「选号 + 占槽」是原子的。
 *
 * 打分思路借鉴 sub2api：优先级 / 负载 / 额度余量 / 错误率四项加权，
 * 再对粘性会话加分，最后在 topK 里加权随机，避免所有请求同时打向同一个上游。
 */

export interface UpstreamState {
  inflight: number;
  cooldownUntil: number;
  cooldownReason: string;
  /** 错误率 EWMA，0-1 */
  errEwma: number;
  consecutiveFails: number;
  successTotal: number;
  failTotal: number;
  lastStatus: number;
  lastLatencyMs: number;
  quota: QuotaSnapshot | null;
  /** 最近一次选号时记录的支持模型列表，用于精准唤醒同模型等待队列 */
  models?: string[];
}

export interface KeyState {
  inflight: number;
  /** 最近一分钟的请求时间戳，用于 rpm 滑窗 */
  hits: number[];
}

export interface SlopeState {
  bucket: number;
  count: number;
  prevCount: number;
  /** 匀速节拍虚拟到达时间（GCRA TAT，毫秒时间戳） */
  tat: number;
  /** 当前/上一窗口是否打满限额（跨窗边界时取消突发配额，防止整点尖刺） */
  saturated: boolean;
}

type Waiter = {
  resolve: (acquired: boolean) => void;
};

type SlopeQueue = {
  waiters: Waiter[];
  timer: ReturnType<typeof setTimeout> | null;
  nextWakeAt: number;
};

type Runtime = {
  upstreams: Map<string, UpstreamState>;
  keys: Map<string, KeyState>;
  sticky: Map<string, { upId: string; at: number }>;
  slope: Map<string, SlopeState>;
  modelWaiters: Map<string, Waiter[]>;
  slopeWaiters: Map<string, SlopeQueue>;
};

const g = globalThis as unknown as { __aiProxyRuntime?: Runtime };
const runtime: Runtime = (g.__aiProxyRuntime ??= {
  upstreams: new Map(),
  keys: new Map(),
  sticky: new Map(),
  slope: new Map(),
  modelWaiters: new Map(),
  slopeWaiters: new Map(),
});
// 兼容热更新或旧全局对象：确保新增字段存在
runtime.slope ??= new Map();
runtime.modelWaiters ??= new Map();
runtime.slopeWaiters ??= new Map();

const STICKY_MAX_ENTRIES = 50_000;

function freshUpstreamState(): UpstreamState {
  return {
    inflight: 0,
    cooldownUntil: 0,
    cooldownReason: "",
    errEwma: 0,
    consecutiveFails: 0,
    successTotal: 0,
    failTotal: 0,
    lastStatus: 0,
    lastLatencyMs: 0,
    quota: null,
  };
}

export function upState(id: string): UpstreamState {
  let s = runtime.upstreams.get(id);
  if (!s) {
    s = freshUpstreamState();
    runtime.upstreams.set(id, s);
  }
  return s;
}

function keyState(id: string): KeyState {
  let s = runtime.keys.get(id);
  if (!s) {
    s = { inflight: 0, hits: [] };
    runtime.keys.set(id, s);
  }
  return s;
}

// ---------------------------------------------------------------------------
// 冷却与健康度
// ---------------------------------------------------------------------------

export function markCooldown(upId: string, durationMs: number, reason: string, now = Date.now()): void {
  const s = upState(upId);
  const until = now + Math.max(0, durationMs);
  // 已有更长的冷却就不缩短
  if (until > s.cooldownUntil) {
    s.cooldownUntil = until;
    s.cooldownReason = reason;
  }
}

export function markSuccess(upId: string, latencyMs: number, now = Date.now()): void {
  const s = upState(upId);
  s.successTotal += 1;
  s.consecutiveFails = 0;
  s.errEwma = s.errEwma * 0.7;
  s.lastLatencyMs = latencyMs;
  s.lastStatus = 200;
  if (s.cooldownUntil && s.cooldownUntil <= now) {
    s.cooldownUntil = 0;
    s.cooldownReason = "";
  }
}

export function markFailure(upId: string, status: number): number {
  const s = upState(upId);
  s.failTotal += 1;
  s.consecutiveFails += 1;
  s.errEwma = Math.min(1, s.errEwma * 0.7 + 0.3);
  s.lastStatus = status;
  return s.consecutiveFails;
}

export function setQuota(upId: string, snapshot: QuotaSnapshot): void {
  upState(upId).quota = snapshot;
}

export function clearCooldown(upId: string): void {
  const s = upState(upId);
  s.cooldownUntil = 0;
  s.cooldownReason = "";
  s.consecutiveFails = 0;
  s.errEwma = 0;
}

// ---------------------------------------------------------------------------
// 粘性会话
// ---------------------------------------------------------------------------

export function stickyGet(hash: string, ttlMin: number, now = Date.now()): string | null {
  if (!hash || ttlMin <= 0) return null;
  const hit = runtime.sticky.get(hash);
  if (!hit) return null;
  if (now - hit.at > ttlMin * 60_000) {
    runtime.sticky.delete(hash);
    return null;
  }
  return hit.upId;
}

export function stickySet(hash: string, upId: string, now = Date.now()): void {
  if (!hash) return;
  if (runtime.sticky.size > STICKY_MAX_ENTRIES) {
    // 简单粗暴地清掉最早的 10%，避免无界增长
    const drop = Math.floor(STICKY_MAX_ENTRIES * 0.1);
    let i = 0;
    for (const k of runtime.sticky.keys()) {
      runtime.sticky.delete(k);
      if (++i >= drop) break;
    }
  }
  runtime.sticky.set(hash, { upId, at: now });
}

// ---------------------------------------------------------------------------
// 下游 key 限流
// ---------------------------------------------------------------------------

/** rpm 滑窗检查。返回 null 表示放行，否则返回剩余需要等待的毫秒数。 */
export function keyRpmWait(key: DownstreamKey, now = Date.now()): number | null {
  const rpm = key.limits.rpm;
  if (!rpm) return null;
  const s = keyState(key.id);
  const cutoff = now - 60_000;
  s.hits = s.hits.filter((t) => t > cutoff);
  if (s.hits.length < rpm) return null;
  const oldest = s.hits[0];
  return Math.max(1, oldest + 60_000 - now);
}

export function keyAcquire(key: DownstreamKey): boolean {
  const limit = key.limits.concurrency;
  const s = keyState(key.id);
  if (limit && s.inflight >= limit) return false;
  s.inflight += 1;
  if (key.limits.rpm > 0) s.hits.push(Date.now());
  return true;
}

export function keyRelease(keyId: string): void {
  const s = keyState(keyId);
  s.inflight = Math.max(0, s.inflight - 1);
}

export function keyInflight(keyId: string): number {
  return runtime.keys.get(keyId)?.inflight ?? 0;
}

// ---------------------------------------------------------------------------
// 上游突发流量排队与「上游 × 模型」斜率保护
// ---------------------------------------------------------------------------

function enqueueWaiter(
  queue: Waiter[],
  maxSize: number,
  waitMs: number,
  signal?: AbortSignal,
  options?: { front?: boolean; onEmpty?: () => void },
): Promise<boolean> {
  const front = options?.front ?? false;
  if (waitMs <= 0 || maxSize <= 0 || (!front && queue.length >= maxSize) || signal?.aborted) {
    return Promise.resolve(false);
  }
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const waiter: Waiter = {
      resolve: (acquired) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        resolve(acquired);
      },
    };
    const removeFromQueue = () => {
      const idx = queue.indexOf(waiter);
      if (idx !== -1) queue.splice(idx, 1);
      if (queue.length === 0) options?.onEmpty?.();
    };
    const onAbort = () => {
      removeFromQueue();
      waiter.resolve(false);
    };
    const timer = setTimeout(() => {
      removeFromQueue();
      waiter.resolve(false);
    }, waitMs);

    signal?.addEventListener("abort", onAbort, { once: true });
    if (front) queue.unshift(waiter);
    else queue.push(waiter);
  });
}

function notifyNextWaiter(queue: Waiter[]): boolean {
  const next = queue.shift();
  if (!next) return false;
  next.resolve(true);
  return true;
}

/** 按请求模型进入上游并发等待队列。 */
export function waitForUpstreamSlot(
  model: string,
  traffic: TrafficSettings,
  signal?: AbortSignal,
  maxWaitMs?: number,
): Promise<boolean> {
  if (!traffic.enabled) return Promise.resolve(false);
  const waitMs = Math.min(traffic.burstQueueWaitMs, maxWaitMs ?? traffic.burstQueueWaitMs);
  if (waitMs <= 0 || traffic.burstQueueMaxSize <= 0 || signal?.aborted) return Promise.resolve(false);
  const key = model || "_global";
  let queue = runtime.modelWaiters.get(key);
  if (!queue) {
    queue = [];
    runtime.modelWaiters.set(key, queue);
  }
  return enqueueWaiter(queue, traffic.burstQueueMaxSize, waitMs, signal);
}

function pumpSlopeQueue(key: string, sq: SlopeQueue): void {
  if (sq.waiters.length === 0) {
    runtime.slopeWaiters.delete(key);
    return;
  }
  const next = sq.waiters.shift()!;
  next.resolve(true);
  // 若被唤醒的请求成功占槽（或转走），sq.timer 仍为空，则继续唤醒下一位检查其他上游或重装节拍定时器
  queueMicrotask(() => {
    if (!sq.timer && sq.waiters.length > 0) {
      pumpSlopeQueue(key, sq);
    } else if (!sq.timer && sq.waiters.length === 0) {
      runtime.slopeWaiters.delete(key);
    }
  });
}

function armSlopeTimer(key: string, sq: SlopeQueue, delayMs: number): void {
  const safeDelay = Math.max(1, Math.ceil(delayMs));
  const wakeAt = Date.now() + safeDelay;
  if (sq.timer && sq.nextWakeAt <= wakeAt) return;
  if (sq.timer) clearTimeout(sq.timer);
  sq.nextWakeAt = wakeAt;
  sq.timer = setTimeout(() => {
    sq.timer = null;
    sq.nextWakeAt = 0;
    pumpSlopeQueue(key, sq);
  }, safeDelay);
  sq.timer.unref?.();
}

/** 触发斜率保护时按模型进入 FIFO 节拍等待队列。 */
export function waitForSlopeSlot(
  model: string,
  retryAfterMs: number,
  traffic: TrafficSettings,
  signal?: AbortSignal,
  maxWaitMs?: number,
  front = false,
): Promise<boolean> {
  if (!traffic.enabled || traffic.slopeQueueWaitMs <= 0 || traffic.slopeQueueMaxSize <= 0 || signal?.aborted) {
    return Promise.resolve(false);
  }
  const effectiveWaitMs = Math.min(traffic.slopeQueueWaitMs, maxWaitMs ?? traffic.slopeQueueWaitMs);
  if (effectiveWaitMs <= 0) return Promise.resolve(false);

  const key = model || "_global";
  let sq = runtime.slopeWaiters.get(key);
  if (!front && sq && sq.waiters.length >= traffic.slopeQueueMaxSize) {
    return Promise.resolve(false);
  }
  if (!sq) {
    sq = { waiters: [], timer: null, nextWakeAt: 0 };
    runtime.slopeWaiters.set(key, sq);
  }

  const targetSq = sq;
  const promise = enqueueWaiter(targetSq.waiters, traffic.slopeQueueMaxSize, effectiveWaitMs, signal, {
    front,
    onEmpty: () => {
      if (targetSq.timer) {
        clearTimeout(targetSq.timer);
        targetSq.timer = null;
        targetSq.nextWakeAt = 0;
      }
      runtime.slopeWaiters.delete(key);
    },
  });

  if (targetSq.waiters.length > 0) {
    armSlopeTimer(key, targetSq, retryAfterMs);
  }
  return promise;
}

export type SlopeCheckResult =
  | { allowed: true }
  | {
      allowed: false;
      retryAfterMs: number;
      retryAfterSec: number;
      currentCount: number;
      prevCount: number;
      maxAllowed: number;
      reason: "window" | "pacing";
    };

export function slopeScope(upId: string, model: string): string {
  return `upstream:${upId}:model:${model || "_global"}`;
}

function isSlopePacingEnabled(traffic: TrafficSettings): boolean {
  return traffic.slopeQueueWaitMs > 0 && traffic.slopeQueueMaxSize > 0;
}

function slopePacingParams(maxAllowed: number, windowMs: number): { intervalMs: number; burstToleranceMs: number } {
  const intervalMs = windowMs / Math.max(1, maxAllowed);
  const burstCount = Math.min(maxAllowed, Math.max(1, Math.ceil(maxAllowed * 0.2)));
  return {
    intervalMs,
    burstToleranceMs: (burstCount - 1) * intervalMs,
  };
}

function syncSlopeBucket(scope: string, windowMs: number, now: number): SlopeState {
  const bucket = Math.floor(now / windowMs);
  let s = runtime.slope.get(scope);
  if (!s) {
    s = { bucket, count: 0, prevCount: 0, tat: 0, saturated: false };
    runtime.slope.set(scope, s);
    return s;
  }
  if (bucket > s.bucket) {
    const contiguous = bucket === s.bucket + 1;
    s.prevCount = contiguous ? s.count : 0;
    s.count = 0;
    s.bucket = bucket;
    if (!contiguous) {
      s.tat = 0;
      s.saturated = false;
    }
  }
  return s;
}

/** 只读检查斜率是否超限（不递增计数），用于选号阶段过滤候选上游。 */
export function peekSlopeLimit(
  scope: string,
  traffic: TrafficSettings,
  now = Date.now(),
): SlopeCheckResult {
  if (!traffic.enabled || traffic.slopeWindowSec <= 0) return { allowed: true };
  const windowMs = traffic.slopeWindowSec * 1000;
  const s = syncSlopeBucket(scope, windowMs, now);
  if (s.prevCount >= traffic.slopeMinBaseline) {
    const maxAllowed = Math.ceil(s.prevCount * (1 + traffic.slopeMaxGrowthRatio));
    if (s.count >= maxAllowed) {
      const retryAfterMs = Math.max(1, (s.bucket + 1) * windowMs - now);
      return {
        allowed: false,
        retryAfterMs,
        retryAfterSec: Math.max(1, Math.ceil(retryAfterMs / 1000)),
        currentCount: s.count,
        prevCount: s.prevCount,
        maxAllowed,
        reason: "window",
      };
    }
    if (isSlopePacingEnabled(traffic)) {
      const { burstToleranceMs } = slopePacingParams(maxAllowed, windowMs);
      const windowStart = s.bucket * windowMs;
      // 上一窗口打满时跨窗首条不保留突发额度，避免整点集中放行冲击上游
      const effectiveTat = s.count === 0 && s.saturated ? Math.max(s.tat, windowStart + burstToleranceMs) : s.tat;
      const allowAt = effectiveTat - burstToleranceMs;
      if (now < allowAt) {
        const retryAfterMs = Math.max(1, Math.ceil(allowAt - now));
        return {
          allowed: false,
          retryAfterMs,
          retryAfterSec: Math.max(1, Math.ceil(retryAfterMs / 1000)),
          currentCount: s.count,
          prevCount: s.prevCount,
          maxAllowed,
          reason: "pacing",
        };
      }
    }
  }
  return { allowed: true };
}

/** 选定上游后记录一次斜率窗口计数；也可作为独立检查+计数使用。 */
export function checkSlopeLimit(
  scope: string,
  traffic: TrafficSettings,
  now = Date.now(),
): SlopeCheckResult {
  const res = peekSlopeLimit(scope, traffic, now);
  if (!res.allowed) return res;
  if (traffic.enabled && traffic.slopeWindowSec > 0) {
    const windowMs = traffic.slopeWindowSec * 1000;
    const s = syncSlopeBucket(scope, windowMs, now);
    if (s.prevCount >= traffic.slopeMinBaseline) {
      const maxAllowed = Math.ceil(s.prevCount * (1 + traffic.slopeMaxGrowthRatio));
      if (isSlopePacingEnabled(traffic)) {
        const { intervalMs, burstToleranceMs } = slopePacingParams(maxAllowed, windowMs);
        const windowStart = s.bucket * windowMs;
        const baseTat = s.count === 0 && s.saturated ? Math.max(s.tat, windowStart + burstToleranceMs) : s.tat;
        s.tat = Math.max(baseTat, now) + intervalMs;
      }
      s.count += 1;
      s.saturated = s.count >= maxAllowed;
    } else {
      s.count += 1;
      s.saturated = false;
    }
  }
  return { allowed: true };
}

export function resetSlopeState(scope?: string): void {
  if (scope) {
    runtime.slope.delete(scope);
    return;
  }
  runtime.slope.clear();
  for (const sq of runtime.slopeWaiters.values()) {
    if (sq.timer) clearTimeout(sq.timer);
  }
  runtime.slopeWaiters.clear();
}

// ---------------------------------------------------------------------------
// 选号
// ---------------------------------------------------------------------------

export type PickResult =
  | { up: Upstream; state: UpstreamState; stickyHit: boolean }
  | {
      up: null;
      reason: "no_upstream" | "no_model" | "all_cooling" | "all_busy" | "quota_exhausted" | "all_slope_limited";
      retryAfterMs?: number;
      retryAfterSec?: number;
    };

function quotaBlocks(up: Upstream, s: UpstreamState): boolean {
  if (!up.quota || !s.quota) return false;
  if (s.quota.error) return false;
  return s.quota.remainingPct < up.quota.minRemainingPct;
}

function quotaFactor(up: Upstream, s: UpstreamState): number {
  if (!up.quota) return 1;
  if (!s.quota) return 1; // 还没拉到数据，按满额处理
  if (s.quota.error) return 1;
  return Math.max(0, Math.min(1, s.quota.remainingPct / 100));
}

function weightedPick(candidates: { up: Upstream; state: UpstreamState; score: number }[]) {
  const total = candidates.reduce((sum, c) => sum + Math.max(0.01, c.score), 0);
  let r = Math.random() * total;
  for (const c of candidates) {
    r -= Math.max(0.01, c.score);
    if (r <= 0) return c;
  }
  return candidates[candidates.length - 1];
}

/**
 * 选出上游并占用一个并发槽。调用方必须在结束后 releaseUpstream。
 * exclude 用于重试时排除已经失败过的上游。
 */
export function selectAndAcquire(
  config: Config,
  model: string,
  sessionHash: string,
  exclude: ReadonlySet<string> = new Set(),
  now = Date.now(),
  filterUpstream?: (up: Upstream) => boolean,
): PickResult {
  const { weights, stickyTtlMin, traffic } = config.settings;
  const stickyUpId = stickyGet(sessionHash, stickyTtlMin, now);

  const enabled = config.upstreams.filter(
    (u) => u.enabled && !exclude.has(u.id) && (!filterUpstream || filterUpstream(u)),
  );
  if (enabled.length === 0) {
    return { up: null, reason: config.upstreams.length === 0 ? "no_upstream" : "no_upstream" };
  }

  const forModel = enabled.filter((u) => upstreamSupportsModel(u, model));
  if (forModel.length === 0) return { up: null, reason: "no_model" };

  for (const u of forModel) {
    const aliases = Object.keys(u.modelMap ?? {});
    upState(u.id).models = aliases.length > 0 ? [...u.models, ...aliases] : u.models;
  }

  let minSlopeRetryMs = Infinity;
  let anyOnlyBusy = false;
  const available = forModel.filter((u) => {
    const s = upState(u.id);
    if (s.cooldownUntil > now || quotaBlocks(u, s)) return false;
    const slope = peekSlopeLimit(slopeScope(u.id, resolveUpstreamModel(u, model)), traffic, now);
    if (s.inflight >= u.concurrency) {
      if (slope.allowed) anyOnlyBusy = true;
      else minSlopeRetryMs = Math.min(minSlopeRetryMs, slope.retryAfterMs);
      return false;
    }
    if (!slope.allowed) {
      minSlopeRetryMs = Math.min(minSlopeRetryMs, slope.retryAfterMs);
      return false;
    }
    return true;
  });
  if (available.length === 0) {
    if (anyOnlyBusy) return { up: null, reason: "all_busy" };
    if (Number.isFinite(minSlopeRetryMs)) {
      return {
        up: null,
        reason: "all_slope_limited",
        retryAfterMs: minSlopeRetryMs,
        retryAfterSec: Math.max(1, Math.ceil(minSlopeRetryMs / 1000)),
      };
    }
    const allQuota = forModel.every((u) => quotaBlocks(u, upState(u.id)));
    if (allQuota) return { up: null, reason: "quota_exhausted" };
    const anyCooling = forModel.some((u) => upState(u.id).cooldownUntil > now);
    if (anyCooling) return { up: null, reason: "all_cooling" };
    return { up: null, reason: "all_busy" };
  }

  // 严格优先级分层：只在当前可用上游里优先级最高（priority 最小）的一档内部调度，
  // 只有该档位全部冷却、并发满、额度见底或超斜率时才降级到下一档（如按量付费兜底）。
  const pMin = Math.min(...available.map((u) => u.priority));
  const tierCandidates = available.filter((u) => u.priority === pMin);

  // 粘性会话只在最高可用档位内匹配：即使此前临时兜底到了低优先级上游，
  // 只要高优先级套餐恢复可用，立刻切回套餐，避免被兜底上游吸住。
  if (stickyUpId) {
    const stickyCandidate = tierCandidates.find((u) => u.id === stickyUpId);
    if (stickyCandidate) {
      const s = upState(stickyCandidate.id);
      s.inflight += 1;
      checkSlopeLimit(slopeScope(stickyCandidate.id, resolveUpstreamModel(stickyCandidate, model)), traffic, now);
      stickySet(sessionHash, stickyCandidate.id, now);
      return { up: stickyCandidate, state: s, stickyHit: true };
    }
  }

  const scored = tierCandidates.map((u) => {
    const s = upState(u.id);
    const loadFactor = 1 - Math.min(1, s.inflight / u.concurrency);
    const score =
      weights.load * loadFactor +
      weights.quota * quotaFactor(u, s) +
      weights.errorRate * (1 - s.errEwma);
    return { up: u, state: s, score };
  });

  scored.sort((a, b) => b.score - a.score);
  const topK = Math.max(1, Math.min(weights.topK, scored.length));
  const chosen = weightedPick(scored.slice(0, topK));

  chosen.state.inflight += 1;
  checkSlopeLimit(slopeScope(chosen.up.id, resolveUpstreamModel(chosen.up, model)), traffic, now);
  if (sessionHash) stickySet(sessionHash, chosen.up.id, now);
  return { up: chosen.up, state: chosen.state, stickyHit: false };
}

export function releaseUpstream(upId: string): void {
  const s = runtime.upstreams.get(upId);
  if (s) s.inflight = Math.max(0, s.inflight - 1);
  if (runtime.modelWaiters.size === 0) return;

  const supported = s?.models;
  for (const [modelKey, queue] of runtime.modelWaiters) {
    if (queue.length === 0) {
      runtime.modelWaiters.delete(modelKey);
      continue;
    }
    if (!supported || modelAllowed(supported, modelKey)) {
      notifyNextWaiter(queue);
      if (queue.length === 0) runtime.modelWaiters.delete(modelKey);
      break;
    }
  }
}

/** 给管理端用的运行时快照。 */
export function upstreamSnapshot(): Record<string, Omit<UpstreamState, "quota"> & { quota: QuotaSnapshot | null }> {
  const out: Record<string, UpstreamState> = {};
  for (const [id, s] of runtime.upstreams) out[id] = { ...s, quota: s.quota };
  return out;
}

/** 配置重载后清掉已经不存在的上游的运行时状态。 */
export function pruneRuntime(config: Config): void {
  const ids = new Set(config.upstreams.map((u) => u.id));
  for (const id of runtime.upstreams.keys()) if (!ids.has(id)) runtime.upstreams.delete(id);
  const keyIds = new Set(config.keys.map((k) => k.id));
  for (const id of runtime.keys.keys()) if (!keyIds.has(id)) runtime.keys.delete(id);
}