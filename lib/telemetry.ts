import crypto from "node:crypto";

/**
 * 轻量级 OTLP/HTTP JSON 链路追踪导出器（零外部 SDK 依赖）。
 *
 * 仅在满足以下两个条件时采集并异步上报 span：
 * 1. 配置了 `OTEL_EXPORTER_OTLP_ENDPOINT`；
 * 2. 入站请求携带有效且 sampled=true（flags & 1 === 1）的 W3C `traceparent` 头。
 *
 * 未携带 `traceparent` 的其他项目请求零分配、零上报；导出使用有界内存队列 + 短超时
 * fire-and-forget，任何故障静默丢弃，绝不阻塞主转发链路。
 */

export const SpanKind = {
  INTERNAL: 1,
  SERVER: 2,
  CLIENT: 3,
} as const;

export type SpanKindValue = (typeof SpanKind)[keyof typeof SpanKind];

export const SpanStatus = {
  UNSET: 0,
  OK: 1,
  ERROR: 2,
} as const;

export type SpanStatusValue = (typeof SpanStatus)[keyof typeof SpanStatus];

export interface TraceContext {
  traceId: string;
  parentSpanId: string;
  sampled: boolean;
}

export type SpanAttrValue = string | number | boolean | null | undefined;

export interface ActiveSpan {
  readonly spanId: string;
  setAttr(key: string, value: SpanAttrValue): void;
  setError(message?: string): void;
  end(): void;
}

interface RecordedSpan {
  traceId: string;
  spanId: string;
  parentSpanId: string;
  name: string;
  kind: SpanKindValue;
  startTimeUnixNano: string;
  endTimeUnixNano: string;
  attributes: { key: string; value: { stringValue: string } }[];
  status: { code: SpanStatusValue; message?: string };
}

interface TelemetryState {
  queue: RecordedSpan[];
  timer: ReturnType<typeof setTimeout> | null;
  flushing: Promise<void> | null;
}

const MAX_QUEUE_SPANS = 500;
const FLUSH_BATCH_SIZE = 50;
const FLUSH_INTERVAL_MS = 1500;
const EXPORT_TIMEOUT_MS = 2000;

const g = globalThis as unknown as { __aiProxyTelemetry?: TelemetryState };
const state: TelemetryState = (g.__aiProxyTelemetry ??= {
  queue: [],
  timer: null,
  flushing: null,
});

const HEX_RE = /^[0-9a-f]+$/;
const ALL_ZERO_32 = "0".repeat(32);
const ALL_ZERO_16 = "0".repeat(16);
const NS_PER_MS = BigInt(1_000_000);
const ZERO_NS = BigInt(0);

export function resolveOtlpEndpoint(): string | null {
  const raw = process.env.OTEL_EXPORTER_OTLP_ENDPOINT?.trim();
  if (!raw) return null;
  const cleaned = raw.replace(/\/+$/, "");
  if (!cleaned) return null;
  return cleaned.endsWith("/v1/traces") ? cleaned : `${cleaned}/v1/traces`;
}

export function isOtlpTracingEnabled(): boolean {
  return resolveOtlpEndpoint() !== null;
}

function serviceName(): string {
  return process.env.OTEL_SERVICE_NAME?.trim() || "ai-proxy";
}

/**
 * 解析 W3C `traceparent` 头（例如 `00-<32hex>-<16hex>-01`）。
 * 忽略非法格式、version=`ff`、全零 traceId 或全零 parentSpanId。
 */
export function parseTraceparent(raw: string | null | undefined): TraceContext | null {
  if (!raw) return null;
  const parts = raw.trim().toLowerCase().split("-");
  if (parts.length < 4) return null;

  const [version, traceId, parentSpanId, flags] = parts;
  if (version.length !== 2 || !HEX_RE.test(version) || version === "ff") return null;
  if (version === "00" && parts.length !== 4) return null;
  if (traceId.length !== 32 || !HEX_RE.test(traceId) || traceId === ALL_ZERO_32) return null;
  if (parentSpanId.length !== 16 || !HEX_RE.test(parentSpanId) || parentSpanId === ALL_ZERO_16) return null;
  if (flags.length !== 2 || !HEX_RE.test(flags)) return null;

  return {
    traceId,
    parentSpanId,
    sampled: (Number.parseInt(flags, 16) & 1) === 1,
  };
}

function newSpanId(): string {
  let buf = crypto.randomBytes(8);
  while (buf.every((b) => b === 0)) {
    buf = crypto.randomBytes(8);
  }
  return buf.toString("hex");
}

function scheduleFlush(): void {
  if (state.timer) return;
  state.timer = setTimeout(() => {
    state.timer = null;
    void flushSpans();
  }, FLUSH_INTERVAL_MS);
  state.timer.unref?.();
}

function enqueueSpan(span: RecordedSpan): void {
  if (!isOtlpTracingEnabled()) return;
  if (state.queue.length >= MAX_QUEUE_SPANS) {
    state.queue.shift();
  }
  state.queue.push(span);
  if (state.queue.length >= FLUSH_BATCH_SIZE) {
    if (state.timer) {
      clearTimeout(state.timer);
      state.timer = null;
    }
    void flushSpans();
  } else {
    scheduleFlush();
  }
}

export function startSpan(
  traceId: string,
  parentSpanId: string,
  name: string,
  kind: SpanKindValue,
  initialAttrs?: Record<string, SpanAttrValue>,
): ActiveSpan {
  const spanId = newSpanId();
  const startEpochNs = BigInt(Date.now()) * NS_PER_MS;
  const startMonoNs = process.hrtime.bigint();
  const attrs = new Map<string, string>();
  let status: SpanStatusValue = SpanStatus.UNSET;
  let statusMessage: string | undefined;
  let ended = false;

  const setAttr = (key: string, value: SpanAttrValue) => {
    if (!key || value === null || value === undefined) return;
    attrs.set(key, String(value));
  };

  if (initialAttrs) {
    for (const [k, v] of Object.entries(initialAttrs)) {
      setAttr(k, v);
    }
  }

  return {
    spanId,
    setAttr,
    setError(message?: string) {
      status = SpanStatus.ERROR;
      if (message) statusMessage = message.slice(0, 512);
    },
    end() {
      if (ended) return;
      ended = true;
      const delta = process.hrtime.bigint() - startMonoNs;
      const endEpochNs = startEpochNs + (delta > ZERO_NS ? delta : ZERO_NS);
      const attrList: { key: string; value: { stringValue: string } }[] = [];
      for (const [key, value] of attrs.entries()) {
        attrList.push({ key, value: { stringValue: value } });
      }
      enqueueSpan({
        traceId,
        spanId,
        parentSpanId,
        name,
        kind,
        startTimeUnixNano: startEpochNs.toString(),
        endTimeUnixNano: endEpochNs.toString(),
        attributes: attrList,
        status: {
          code: status === SpanStatus.UNSET ? SpanStatus.OK : status,
          ...(statusMessage ? { message: statusMessage } : {}),
        },
      });
    },
  };
}

async function flushOnce(): Promise<void> {
  const endpoint = resolveOtlpEndpoint();
  if (!endpoint) {
    state.queue = [];
    return;
  }

  const svc = serviceName();
  while (state.queue.length > 0) {
    const batch = state.queue.splice(0, FLUSH_BATCH_SIZE);
    const payload = {
      resourceSpans: [
        {
          resource: {
            attributes: [{ key: "service.name", value: { stringValue: svc } }],
          },
          scopeSpans: [
            {
              scope: { name: svc },
              spans: batch.map((s) => ({
                traceId: s.traceId,
                spanId: s.spanId,
                ...(s.parentSpanId ? { parentSpanId: s.parentSpanId } : {}),
                name: s.name,
                kind: s.kind,
                startTimeUnixNano: s.startTimeUnixNano,
                endTimeUnixNano: s.endTimeUnixNano,
                attributes: s.attributes,
                status: s.status,
              })),
            },
          ],
        },
      ],
    };

    try {
      await fetch(endpoint, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(EXPORT_TIMEOUT_MS),
      });
    } catch {
      // 导出失败静默丢弃，不影响网关转发性能与稳定性
    }
  }
}

export async function flushSpans(): Promise<void> {
  if (state.flushing) return state.flushing;
  state.flushing = flushOnce().finally(() => {
    state.flushing = null;
  });
  return state.flushing;
}

export function resetTelemetryForTest(): void {
  if (state.timer) {
    clearTimeout(state.timer);
    state.timer = null;
  }
  state.queue = [];
  state.flushing = null;
}
