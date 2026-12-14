import crypto from "node:crypto";
import {
  keyAcquire,
  keyRelease,
  keyRpmWait,
  markCooldown,
  markFailure,
  markSuccess,
  releaseUpstream,
  selectAndAcquire,
  waitForSlopeSlot,
  waitForUpstreamSlot,
} from "./scheduler";
import type { TraceBodyInput } from "./body-store";
import { generateLogId } from "./mysql";
import { recordRequest, usedToday } from "./stats";
import { getConfig } from "./store";
import { prepareTraceBody, tapStream, usageFromJsonBody, type UsageTotals } from "./stream";
import {
  isOtlpTracingEnabled,
  parseTraceparent,
  SpanKind,
  startSpan,
  type ActiveSpan,
} from "./telemetry";
import {
  isFlexWindowActive,
  isOpenRouterBaseUrl,
  isPayAsYouGoUpstream,
  modelAllowed,
  resolveUpstreamModel,
  type Config,
  type DownstreamKey,
  type Settings,
  type Upstream,
} from "./types";

/**
 * 转发核心：鉴权 → 限流 → 选号 → 转发 → 失败换号 → 记账。
 *
 * 只有在「还没往客户端吐任何字节」时才能换号，所以流式请求一旦开始返回就锁定了上游。
 */

const HOP_BY_HOP = new Set([
  "host",
  "connection",
  "content-length",
  "authorization",
  "x-api-key",
  "accept-encoding",
  "transfer-encoding",
  "keep-alive",
  "upgrade",
  "proxy-authorization",
  "te",
  "trailer",
  "expect",
  "proxy-connection",
  "traceparent",
  "tracestate",
]);

const LOCAL_FETCH_ERROR_CODES = new Set([
  "UND_ERR_NOT_SUPPORTED",
  "UND_ERR_INVALID_ARG",
  "ERR_INVALID_URL",
  "ERR_INVALID_CHAR",
]);

/** 提取 fetch 异常的根因摘要（包含 undici cause 的 code 与 message）。 */
export function formatFetchError(err: unknown): string {
  const e = err && typeof err === "object" ? (err as { message?: unknown; cause?: unknown }) : null;
  const msg = typeof e?.message === "string" && e.message ? e.message : "未知错误";
  const c = e?.cause && typeof e.cause === "object" ? (e.cause as { code?: unknown; message?: unknown }) : null;
  if (!c) return msg;
  const parts: string[] = [];
  if (typeof c.code === "string" && c.code) parts.push(c.code);
  if (typeof c.message === "string" && c.message && c.message !== msg) parts.push(c.message);
  return parts.length > 0 ? `${msg} (${parts.join(": ")})` : msg;
}

/** 判断 fetch 异常是否为本地构造请求/参数错误（如非法头或非法 URL），避免把下游错误算到上游冷却头上。 */
export function isLocalFetchError(err: unknown): boolean {
  const checkOne = (target: unknown): boolean => {
    if (!target || typeof target !== "object") return false;
    const obj = target as { code?: unknown; name?: unknown };
    if (typeof obj.code === "string" && LOCAL_FETCH_ERROR_CODES.has(obj.code)) return true;
    if (obj.name === "NotSupportedError") return true;
    return false;
  };
  if (checkOne(err)) return true;
  const cause = err && typeof err === "object" ? (err as { cause?: unknown }).cause : undefined;
  return checkOne(cause);
}

function jsonError(status: number, message: string, code = "proxy_error", extra?: Record<string, string>): Response {
  return Response.json(
    { error: { message, type: "proxy_error", code } },
    { status, headers: { "cache-control": "no-store", ...extra } },
  );
}

export function extractKey(req: Request): string | null {
  const auth = req.headers.get("authorization");
  if (auth && auth.toLowerCase().startsWith("bearer ")) return auth.slice(7).trim();
  const xApiKey = req.headers.get("x-api-key");
  if (xApiKey) return xApiKey.trim();
  return null;
}

export function findKey(config: Config, candidate: string): DownstreamKey | null {
  for (const k of config.keys) {
    if (k.key === candidate) return k;
  }
  return null;
}

function contentToText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part;
        if (part && typeof part === "object") {
          const p = part as Record<string, unknown>;
          if (typeof p.text === "string") return p.text;
        }
        return "";
      })
      .join("");
  }
  return "";
}

/** 用「下游 key + 首条 user 消息」做会话指纹，保证多轮对话落同一个上游吃 KV cache。 */
export function sessionHash(keyId: string, body: unknown): string {
  if (!body || typeof body !== "object") return "";
  const obj = body as Record<string, unknown>;
  let seed = "";
  if (Array.isArray(obj.messages)) {
    const firstUser = (obj.messages as unknown[]).find(
      (m) => m && typeof m === "object" && (m as Record<string, unknown>).role === "user",
    );
    if (firstUser) seed = contentToText((firstUser as Record<string, unknown>).content);
  } else if (typeof obj.prompt === "string") {
    seed = obj.prompt;
  }
  if (!seed) return "";
  return crypto.createHash("sha256").update(`${keyId}\u0000${seed.slice(0, 400)}`).digest("hex").slice(0, 32);
}

function clampCooldown(ms: number, settings: Settings): number {
  const max = settings.cooldownMaxSec * 1000;
  if (!Number.isFinite(ms)) return settings.cooldownDefaultSec * 1000;
  return Math.min(max, Math.max(1000, ms));
}

/** 解析 "1m30s" / "1.5s" / "800ms" / "6m0s" 这类时长；纯数字按秒处理。 */
export function parseDurationMs(raw: string): number | null {
  const s = raw.trim();
  if (!s) return null;
  if (/^\d+(\.\d+)?$/.test(s)) return Number(s) * 1000;
  const re = /(\d+(?:\.\d+)?)(ms|h|m|s)/g;
  let total = 0;
  let matched = false;
  let m: RegExpExecArray | null;
  while ((m = re.exec(s)) !== null) {
    matched = true;
    const value = Number(m[1]);
    if (!Number.isFinite(value)) return null;
    total += value * (m[2] === "ms" ? 1 : m[2] === "s" ? 1000 : m[2] === "m" ? 60_000 : 3_600_000);
  }
  return matched ? total : null;
}

/** 尽量从响应头/响应体里抠出该冷却多久。抠不到就用兜底值。 */
export function parseCooldownMs(headers: Headers, body: string, settings: Settings): number {
  const retryAfter = headers.get("retry-after");
  if (retryAfter) {
    const secs = Number(retryAfter);
    if (Number.isFinite(secs)) return clampCooldown(secs * 1000, settings);
    const at = Date.parse(retryAfter);
    if (Number.isFinite(at)) return clampCooldown(at - Date.now(), settings);
  }

  for (const name of [
    "x-ratelimit-reset-requests",
    "x-ratelimit-reset-tokens",
    "x-ratelimit-reset",
    "anthropic-ratelimit-unified-reset",
  ]) {
    const value = headers.get(name);
    if (!value) continue;
    // 先看是不是秒级时间戳，再按时长解析
    const numeric = Number(value);
    if (Number.isFinite(numeric) && numeric > 1e9) return clampCooldown(numeric * 1000 - Date.now(), settings);
    const parsed = parseDurationMs(value);
    if (parsed !== null) return clampCooldown(parsed, settings);
  }

  const bodyMatch = body.match(/try again in ([\d.]+)\s*(ms|s|m|h)/i);
  if (bodyMatch) {
    const ms = parseDurationMs(`${bodyMatch[1]}${bodyMatch[2]}`);
    if (ms) return clampCooldown(ms, settings);
  }

  return clampCooldown(settings.cooldownDefaultSec * 1000, settings);
}

function backoffMs(consecutiveFails: number, settings: Settings): number {
  const base = 10_000;
  return clampCooldown(base * 2 ** Math.min(Math.max(consecutiveFails - 1, 0), 5), settings);
}

/** 这些状态码说明「这个上游现在不行」，值得换一个再试。 */
function shouldFailover(status: number): boolean {
  return (
    status === 401 ||
    status === 402 ||
    status === 403 ||
    status === 404 ||
    status === 408 ||
    status === 409 ||
    status === 429 ||
    status >= 500
  );
}

/** Flex 模式下遇到限流、过载、超时或不支持 service_tier 时，直接在同上游回退到常规模式重试。 */
export function shouldFallbackFromFlex(status: number, bodyText: string): boolean {
  if (status === 429 || status === 408 || status >= 500) return true;
  if (status === 400 && /service_tier|flex/i.test(bodyText)) return true;
  return false;
}

function upstreamUrl(up: Upstream, path: string): string {
  return `${up.baseUrl.replace(/\/+$/, "")}${path}`;
}

/** 将配置的上游 baseUrl（火山方舟 / OpenRouter / 通用兼容）解析为决策模型完整端点 URL。 */
export function resolveSystemOneUrl(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, "");
  if (/\/api\/alpha\/decisions$/i.test(trimmed)) return trimmed;
  if (/\/systemone$/i.test(trimmed)) return trimmed;
  if (isOpenRouterBaseUrl(trimmed)) {
    if (/\/api\/v1$/i.test(trimmed)) return trimmed.replace(/\/api\/v1$/i, "/api/alpha/decisions");
    if (/\/v1$/i.test(trimmed)) return trimmed.replace(/\/v1$/i, "/api/alpha/decisions");
    return `${trimmed}/api/alpha/decisions`;
  }
  if (/\/v3$/i.test(trimmed)) return trimmed.replace(/\/v3$/i, "/v1/systemone");
  return `${trimmed}/systemone`;
}

export function buildRequestHeaders(
  req: Request,
  up: Upstream,
  defaultHeaders?: Record<string, string>,
  stripHeaders?: string[],
): Headers {
  const headers = new Headers();
  const blocked = stripHeaders && stripHeaders.length > 0 ? new Set(stripHeaders.map((h) => h.toLowerCase())) : null;
  req.headers.forEach((value, name) => {
    const lower = name.toLowerCase();
    if (!HOP_BY_HOP.has(lower) && (!blocked || !blocked.has(lower))) {
      headers.set(name, value);
    }
  });
  if (defaultHeaders) {
    for (const [name, value] of Object.entries(defaultHeaders)) {
      if (!headers.has(name)) headers.set(name, value);
    }
  }
  headers.set("authorization", `Bearer ${up.apiKey}`);
  return headers;
}

function responseHeaders(
  up: Upstream,
  upstreamRes: Response,
  serviceTier?: "flex" | "default-fallback" | null,
  upstreamModel?: string,
  requestedModel?: string,
  logId?: string,
): Headers {
  const headers = new Headers();
  const contentType = upstreamRes.headers.get("content-type");
  if (contentType) headers.set("content-type", contentType);
  headers.set("cache-control", "no-cache, no-transform");
  headers.set("x-accel-buffering", "no");
  headers.set("x-ai-proxy-upstream", up.id);
  if (logId) headers.set("x-ai-proxy-log-id", logId);
  if (serviceTier) headers.set("x-ai-proxy-service-tier", serviceTier);
  if (upstreamModel && requestedModel && upstreamModel !== requestedModel) {
    headers.set("x-ai-proxy-upstream-model", upstreamModel);
  }
  return headers;
}

function reasonMessage(reason: string): string {
  switch (reason) {
    case "no_model":
      return "没有上游提供该模型";
    case "all_cooling":
      return "所有上游都在限流冷却中，请稍后重试";
    case "all_busy":
      return "所有上游并发已满，请稍后重试";
    case "quota_exhausted":
      return "所有上游套餐额度已用尽";
    case "all_slope_limited":
      return "该模型所有上游均触发斜率保护，请放缓增速后重试";
    default:
      return "没有可用的上游";
  }
}

export interface ProxyOptions {
  /** 上游相对路径，例如 /chat/completions */
  path: string;
  /** 请求体和模型是否必须存在 */
  requireModel?: boolean;
  /** 自定义上游 URL 解析函数（默认拼接 up.baseUrl + options.path） */
  resolveUrl?: (up: Upstream) => string;
  /** 客户端未传时默认补齐的请求头（支持按上游动态生成） */
  defaultHeaders?: Record<string, string> | ((up: Upstream) => Record<string, string>);
  /** 转发前需剥离的请求头名称（支持按上游动态生成） */
  stripHeaders?: string[] | ((up: Upstream) => string[]);
  /** 是否允许自动注入 service_tier: "flex"（默认 true） */
  allowFlex?: boolean;
  /** 是否允许按流式响应处理（默认 true） */
  allowStream?: boolean;
  /** 可选的上游过滤条件（返回 false 的上游不参与本次调度） */
  filterUpstream?: (up: Upstream) => boolean;
  /** 无任何符合条件的上游时的自定义错误文案 */
  noUpstreamMessage?: string;
}

interface RequestMeta {
  model: string;
  stream: boolean;
  hash: string;
  canInjectFlex: boolean;
}

/** 在已校验为 JSON 对象的请求体末尾安全追加 service_tier 字段，避免大请求体（如 Base64 图片）二次 parse/stringify。 */
export function injectServiceTier(rawBody: string, tier: string): string {
  const trimmed = rawBody.trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return rawBody;
  const field = `"service_tier":${JSON.stringify(tier)}`;
  if (/^\{\s*\}$/.test(trimmed)) return `{${field}}`;
  return `${trimmed.slice(0, -1)},${field}}`;
}

function scanJsonStringEnd(s: string, openQuote: number): number {
  for (let i = openQuote + 1; i < s.length; i++) {
    const ch = s.charCodeAt(i);
    if (ch === 92) {
      i += 1;
      continue;
    }
    if (ch === 34) return i;
  }
  return -1;
}

function skipWs(s: string, from: number): number {
  let i = from;
  while (i < s.length) {
    const ch = s.charCodeAt(i);
    if (ch === 32 || ch === 9 || ch === 10 || ch === 13) i += 1;
    else break;
  }
  return i;
}

function findTopLevelModelValueSpan(rawBody: string): { start: number; end: number } | null {
  let depth = 0;
  for (let i = 0; i < rawBody.length; i++) {
    const ch = rawBody.charCodeAt(i);
    if (ch === 34) {
      const strEnd = scanJsonStringEnd(rawBody, i);
      if (strEnd < 0) return null;
      if (depth === 1) {
        const colonIdx = skipWs(rawBody, strEnd + 1);
        if (colonIdx < rawBody.length && rawBody.charCodeAt(colonIdx) === 58) {
          let isModelKey = strEnd - i === 6 && rawBody.startsWith('"model"', i);
          if (!isModelKey && rawBody.indexOf("\\", i) > i && rawBody.indexOf("\\", i) < strEnd) {
            try {
              isModelKey = JSON.parse(rawBody.slice(i, strEnd + 1)) === "model";
            } catch {
              isModelKey = false;
            }
          }
          if (isModelKey) {
            const valStart = skipWs(rawBody, colonIdx + 1);
            if (valStart < rawBody.length && rawBody.charCodeAt(valStart) === 34) {
              const valEnd = scanJsonStringEnd(rawBody, valStart);
              return valEnd >= 0 ? { start: valStart, end: valEnd } : null;
            }
            return null;
          }
        }
      }
      i = strEnd;
    } else if (ch === 123 || ch === 91) {
      depth += 1;
    } else if (ch === 125 || ch === 93) {
      depth -= 1;
    }
  }
  return null;
}

/** 将请求体顶层的 "model" 字段替换为上游实际模型名，避免对含大 Base64 图片的请求体做二次 parse/stringify。 */
export function rewriteModelInBody(rawBody: string, toModel: string): string {
  if (!rawBody || !toModel) return rawBody;
  const span = findTopLevelModelValueSpan(rawBody);
  if (span) {
    return `${rawBody.slice(0, span.start)}${JSON.stringify(toModel)}${rawBody.slice(span.end + 1)}`;
  }
  try {
    const parsed = JSON.parse(rawBody);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      (parsed as Record<string, unknown>).model = toModel;
      return JSON.stringify(parsed);
    }
  } catch {
    // 非法 JSON 原样返回
  }
  return rawBody;
}

/** 在独立作用域内解析并提取请求元数据，确保解析出的大 JSON 对象（含 Base64 图片）立刻可被新生代 GC 回收。 */
function extractRequestMeta(rawBody: string, keyId: string): RequestMeta | null {
  if (!rawBody) {
    return { model: "", stream: false, hash: "", canInjectFlex: false };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    return null;
  }
  const isPlainObject = parsed !== null && typeof parsed === "object" && !Array.isArray(parsed);
  const obj = isPlainObject ? (parsed as Record<string, unknown>) : null;
  const model = obj && typeof obj.model === "string" ? obj.model.trim() : "";
  const stream = Boolean(obj && obj.stream);
  const hash = model ? sessionHash(keyId, parsed) : "";
  const canInjectFlex = Boolean(obj && obj.service_tier === undefined);
  return { model, stream, hash, canInjectFlex };
}

function buildTraceBody(
  reqBodyText: string,
  respText: string,
  respTruncated: boolean,
  maxBodyBytes: number,
  redactBase64: boolean,
): TraceBodyInput | null {
  const reqPrep = reqBodyText ? prepareTraceBody(reqBodyText, maxBodyBytes, redactBase64) : { text: "", truncated: false };
  if (!reqPrep.text && !respText) return null;
  return { req: reqPrep.text, resp: respText, truncated: reqPrep.truncated || respTruncated };
}

export async function handleProxy(req: Request, options: ProxyOptions): Promise<Response> {
  const traceCtx = parseTraceparent(req.headers.get("traceparent"));
  const serverSpan: ActiveSpan | null =
    traceCtx && traceCtx.sampled && isOtlpTracingEnabled()
      ? startSpan(traceCtx.traceId, traceCtx.parentSpanId, `${req.method} ${options.path}`, SpanKind.SERVER, {
          "http.method": req.method,
          "http.route": options.path,
        })
      : null;

  const earlyError = (status: number, message: string, code = "proxy_error", extra?: Record<string, string>): Response => {
    if (serverSpan) {
      serverSpan.setAttr("http.status_code", status);
      serverSpan.setAttr("ai_proxy.error_code", code);
      serverSpan.setError(message);
      serverSpan.end();
    }
    return jsonError(status, message, code, extra);
  };

  const config = await getConfig();
  const settings = config.settings;

  const presented = extractKey(req);
  if (!presented) return earlyError(401, "缺少 API key，请用 Authorization: Bearer <key>", "missing_api_key");

  const key = findKey(config, presented);
  if (!key) return earlyError(401, "API key 无效", "invalid_api_key");
  if (!key.enabled) return earlyError(403, "该 API key 已被停用", "key_disabled");
  if (key.limits.expiresAt) {
    const exp = Date.parse(key.limits.expiresAt);
    if (Number.isFinite(exp) && exp <= Date.now()) return earlyError(403, "该 API key 已过期", "key_expired");
  }

  let rawBody: string | null = req.method === "GET" || req.method === "HEAD" ? "" : await req.text();
  const meta = extractRequestMeta(rawBody, key.id);
  if (!meta) {
    return earlyError(400, "请求体不是合法 JSON", "invalid_body");
  }

  const { model, stream: metaStream, hash, canInjectFlex } = meta;
  const streamRequested = options.allowStream === false ? false : metaStream;

  if (options.requireModel !== false && !model) {
    return earlyError(400, "请求体缺少 model 字段", "missing_model");
  }

  if (model && !modelAllowed(key.limits.allowedModels, model)) {
    return earlyError(403, `该 key 不允许访问模型 ${model}`, "model_not_allowed");
  }

  // 日限额
  const used = usedToday(`key:${key.id}`);
  if (key.limits.dailyRequests && used.req >= key.limits.dailyRequests) {
    return earlyError(429, "该 key 已达到今日请求数上限", "daily_requests_exceeded");
  }
  if (key.limits.dailyTokens && used.tokens >= key.limits.dailyTokens) {
    return earlyError(429, "该 key 已达到今日 token 上限", "daily_tokens_exceeded");
  }

  // 每分钟请求数
  const rpmWait = keyRpmWait(key);
  if (rpmWait !== null) {
    return earlyError(429, "该 key 触发每分钟请求数限制", "rate_limited", {
      "retry-after": String(Math.ceil(rpmWait / 1000)),
    });
  }

  if (!keyAcquire(key)) {
    return earlyError(429, "该 key 并发数已满", "concurrency_limited");
  }

  const excluded = new Set<string>();
  const startedAt = Date.now();
  const logId = generateLogId(startedAt);

  if (serverSpan) {
    serverSpan.setAttr("ai_proxy.log_id", logId);
    serverSpan.setAttr("ai_proxy.key_id", key.id);
    serverSpan.setAttr("ai_proxy.key_name", key.name);
    serverSpan.setAttr("ai_proxy.model", model);
    serverSpan.setAttr("ai_proxy.stream", streamRequested);
  }

  let keyHeld = true;
  const releaseKeyOnce = () => {
    if (keyHeld) {
      keyHeld = false;
      keyRelease(key.id);
    }
  };

  const traceEnabled = settings.trace.enabled;
  const maxBodyBytes = settings.trace.maxBodyKb * 1024;
  const redactBase64 = settings.trace.redactBase64;

  const record = (
    upId: string,
    status: number,
    usage: UsageTotals,
    ttftMs: number,
    retries: number,
    err: string | null,
    traceBody?: TraceBodyInput | null,
  ) => {
    recordRequest(
      {
        id: logId,
        ts: Date.now(),
        keyId: key.id,
        upId,
        model,
        status,
        stream: streamRequested,
        pt: usage.pt,
        ct: usage.ct,
        ...(usage.cachedPt ? { cachedPt: usage.cachedPt } : {}),
        ttftMs,
        ms: Date.now() - startedAt,
        retries,
        err,
        ...(traceCtx ? { traceId: traceCtx.traceId } : {}),
      },
      traceBody,
    );
  };

  let lastError = "";
  let lastStatus = 503;
  let lastUpId = "";
  let slopeRetryAfterSec: number | undefined;
  let flexFallbacks = 0;

  for (let attempt = 0; attempt < settings.maxAttempts; attempt++) {
    let picked = selectAndAcquire(config, model, hash, excluded, Date.now(), options.filterUpstream);
    if (
      !picked.up &&
      settings.traffic.enabled &&
      (picked.reason === "all_busy" || picked.reason === "all_slope_limited")
    ) {
      const waitSpan = serverSpan
        ? startSpan(traceCtx!.traceId, serverSpan.spanId, "scheduler.wait", SpanKind.INTERNAL, {
            "ai_proxy.wait_reason": picked.reason,
            "ai_proxy.attempt": attempt + 1,
          })
        : null;
      const busyDeadline = Date.now() + settings.traffic.burstQueueWaitMs;
      const slopeDeadline = Date.now() + settings.traffic.slopeQueueWaitMs;
      let slopeRequeue = false;
      while (!picked.up && !req.signal.aborted) {
        if (picked.reason === "all_busy") {
          const remain = busyDeadline - Date.now();
          if (remain <= 0 || settings.traffic.burstQueueMaxSize <= 0) break;
          const woken = await waitForUpstreamSlot(model, settings.traffic, req.signal, remain);
          if (!woken) break;
          picked = selectAndAcquire(config, model, hash, excluded, Date.now(), options.filterUpstream);
        } else if (picked.reason === "all_slope_limited") {
          const remain = slopeDeadline - Date.now();
          if (remain <= 0 || settings.traffic.slopeQueueMaxSize <= 0) break;
          const delayMs = picked.retryAfterMs ?? (picked.retryAfterSec ?? 1) * 1000;
          const woken = await waitForSlopeSlot(model, delayMs, settings.traffic, req.signal, remain, slopeRequeue);
          if (!woken) break;
          slopeRequeue = true;
          picked = selectAndAcquire(config, model, hash, excluded, Date.now(), options.filterUpstream);
        } else {
          break;
        }
      }
      if (waitSpan) {
        waitSpan.setAttr("ai_proxy.wait_acquired", Boolean(picked.up));
        if (!picked.up) {
          waitSpan.setError(req.signal.aborted ? "客户端取消请求" : reasonMessage(picked.reason));
        }
        waitSpan.end();
      }
    }
    if (!picked.up) {
      if (req.signal.aborted) {
        lastStatus = 499;
        lastError = "客户端取消请求";
        break;
      }
      // 前面已有上游尝试失败（如 429/5xx/网络错），重试排除后没有其他匹配上游时，
      // 保留前一次真实的上游错误码与错误信息，不覆盖成 503「没有上游提供该模型」。
      if (excluded.size > 0 && (picked.reason === "no_model" || picked.reason === "no_upstream")) {
        break;
      }
      lastError =
        picked.reason === "no_upstream" && options.noUpstreamMessage
          ? options.noUpstreamMessage
          : reasonMessage(picked.reason);
      if (picked.reason === "all_slope_limited") {
        lastStatus = 429;
        slopeRetryAfterSec = picked.retryAfterSec;
      } else {
        lastStatus = picked.reason === "all_cooling" || picked.reason === "quota_exhausted" ? 429 : 503;
      }
      break;
    }

    const up = picked.up;
    lastUpId = up.id;
    const url = options.resolveUrl ? options.resolveUrl(up) : upstreamUrl(up, options.path);
    const hasBody = Boolean(rawBody && req.method !== "GET" && req.method !== "HEAD");
    const upstreamModel = model ? resolveUpstreamModel(up, model) : "";
    const baseBody =
      hasBody && upstreamModel && upstreamModel !== model
        ? rewriteModelInBody(rawBody ?? "", upstreamModel)
        : (rawBody ?? "");
    const canAutoFlex =
      options.allowFlex !== false &&
      !isOpenRouterBaseUrl(up.baseUrl) &&
      !up.quota &&
      up.flexEnabled &&
      isFlexWindowActive(settings.flex) &&
      hasBody &&
      canInjectFlex;

    const resolvedDefaultHeaders =
      typeof options.defaultHeaders === "function" ? options.defaultHeaders(up) : options.defaultHeaders;
    const resolvedStripHeaders =
      typeof options.stripHeaders === "function" ? options.stripHeaders(up) : options.stripHeaders;

    let sentBody: string | null = baseBody;
    let usedTier: "flex" | "default-fallback" | null = null;
    let upstreamRes: Response | null = null;
    let prefetchedErrText: string | null = null;
    let netErr: Error | null = null;
    let needFallback = false;
    let activeUpSpan: ActiveSpan | null = null;

    if (canAutoFlex) {
      const flexSpan = serverSpan
        ? startSpan(traceCtx!.traceId, serverSpan.spanId, "upstream.flex_attempt", SpanKind.CLIENT, {
            "ai_proxy.upstream_id": up.id,
            "ai_proxy.upstream_name": up.name,
            "ai_proxy.model": model,
            "ai_proxy.upstream_model": upstreamModel || model,
            "ai_proxy.attempt": attempt + 1,
            "ai_proxy.service_tier": "flex",
          })
        : null;
      const flexBody = injectServiceTier(baseBody, "flex");
      const flexHeaders = buildRequestHeaders(req, up, resolvedDefaultHeaders, resolvedStripHeaders);
      if (settings.flex.maxWaitTimeoutMs > 0 && !flexHeaders.has("x-ark-max-wait-timeout-ms")) {
        flexHeaders.set("X-Ark-Max-Wait-Timeout-Ms", String(settings.flex.maxWaitTimeoutMs));
      }
      const flexSignal =
        settings.flex.maxWaitTimeoutMs > 0
          ? AbortSignal.any([req.signal, AbortSignal.timeout(settings.flex.maxWaitTimeoutMs + 60_000)])
          : req.signal;
      try {
        const res = await fetch(url, {
          method: req.method,
          headers: flexHeaders,
          body: flexBody,
          signal: flexSignal,
        });
        if (!res.ok) {
          const errText = await res.text().catch(() => "");
          if (settings.flex.fallbackToDefault && shouldFallbackFromFlex(res.status, errText)) {
            needFallback = true;
            if (flexSpan) {
              flexSpan.setAttr("http.status_code", res.status);
              flexSpan.setAttr("ai_proxy.fallback", true);
              flexSpan.setError(`Flex fallback HTTP ${res.status}`);
              flexSpan.end();
            }
          } else {
            upstreamRes = res;
            prefetchedErrText = errText;
            activeUpSpan = flexSpan;
          }
        } else {
          upstreamRes = res;
          usedTier = "flex";
          sentBody = flexBody;
          activeUpSpan = flexSpan;
        }
      } catch (err) {
        if (req.signal.aborted) {
          if (flexSpan) {
            flexSpan.setAttr("http.status_code", 499);
            flexSpan.setError("客户端取消请求");
            flexSpan.end();
          }
          releaseUpstream(up.id);
          lastStatus = 499;
          lastError = "客户端取消请求";
          break;
        }
        if (isLocalFetchError(err)) {
          netErr = err as Error;
          activeUpSpan = flexSpan;
        } else if (settings.flex.fallbackToDefault) {
          needFallback = true;
          if (flexSpan) {
            flexSpan.setAttr("ai_proxy.fallback", true);
            flexSpan.setError(`Flex fallback: ${formatFetchError(err)}`);
            flexSpan.end();
          }
        } else {
          netErr = err as Error;
          activeUpSpan = flexSpan;
        }
      }
    }

    if (!canAutoFlex || needFallback) {
      if (needFallback) {
        flexFallbacks += 1;
        usedTier = "default-fallback";
      }
      activeUpSpan = serverSpan
        ? startSpan(traceCtx!.traceId, serverSpan.spanId, "upstream.attempt", SpanKind.CLIENT, {
            "ai_proxy.upstream_id": up.id,
            "ai_proxy.upstream_name": up.name,
            "ai_proxy.model": model,
            "ai_proxy.upstream_model": upstreamModel || model,
            "ai_proxy.attempt": attempt + 1,
            "ai_proxy.service_tier": needFallback ? "default-fallback" : "default",
          })
        : null;
      sentBody = baseBody;
      const headers = buildRequestHeaders(req, up, resolvedDefaultHeaders, resolvedStripHeaders);
      try {
        upstreamRes = await fetch(url, {
          method: req.method,
          headers,
          body: hasBody ? baseBody : undefined,
          signal: req.signal,
        });
      } catch (err) {
        netErr = err as Error;
      }
    }

    if (!upstreamRes) {
      if (req.signal.aborted) {
        if (activeUpSpan) {
          activeUpSpan.setAttr("http.status_code", 499);
          activeUpSpan.setError("客户端取消请求");
          activeUpSpan.end();
        }
        releaseUpstream(up.id);
        lastStatus = 499;
        lastError = "客户端取消请求";
        break;
      }
      if (isLocalFetchError(netErr)) {
        if (activeUpSpan) {
          activeUpSpan.setAttr("http.status_code", 400);
          activeUpSpan.setError(formatFetchError(netErr));
          activeUpSpan.end();
        }
        releaseUpstream(up.id);
        lastStatus = 400;
        lastError = `请求无法转发: ${formatFetchError(netErr)}`;
        break;
      }
      const fails = markFailure(up.id, 0);
      markCooldown(up.id, backoffMs(fails, settings), "network");
      if (activeUpSpan) {
        activeUpSpan.setAttr("http.status_code", 502);
        activeUpSpan.setAttr("ai_proxy.failover", true);
        activeUpSpan.setAttr("ai_proxy.cooldown_reason", "network");
        activeUpSpan.setError(`上游网络错误: ${formatFetchError(netErr)}`);
        activeUpSpan.end();
      }
      releaseUpstream(up.id);
      excluded.add(up.id);
      lastStatus = 502;
      lastError = `上游网络错误: ${formatFetchError(netErr)}`;
      continue;
    }

    if (shouldFailover(upstreamRes.status)) {
      const text = prefetchedErrText ?? (await upstreamRes.text().catch(() => ""));
      const fails = markFailure(up.id, upstreamRes.status);
      let cooldownReason = "";
      if (upstreamRes.status === 401 || upstreamRes.status === 403) {
        cooldownReason = `HTTP ${upstreamRes.status} 疑似密钥失效`;
        markCooldown(up.id, 60 * 60_000, cooldownReason);
      } else if (upstreamRes.status === 402) {
        cooldownReason = "HTTP 402 上游余额不足";
        markCooldown(up.id, 10 * 60_000, cooldownReason);
      } else if (upstreamRes.status === 429) {
        const isBurst = /RequestBurstTooFast|ServerOverloaded/i.test(text);
        cooldownReason = isBurst ? "429 突发流量保护" : "429 限流";
        markCooldown(
          up.id,
          parseCooldownMs(upstreamRes.headers, text, settings),
          cooldownReason,
        );
      } else if (upstreamRes.status >= 500) {
        cooldownReason = `HTTP ${upstreamRes.status}`;
        markCooldown(up.id, backoffMs(fails, settings), cooldownReason);
      }
      if (activeUpSpan) {
        activeUpSpan.setAttr("http.status_code", upstreamRes.status);
        activeUpSpan.setAttr("ai_proxy.failover", true);
        if (cooldownReason) activeUpSpan.setAttr("ai_proxy.cooldown_reason", cooldownReason);
        activeUpSpan.setError(text.slice(0, 300) || `HTTP ${upstreamRes.status}`);
        activeUpSpan.end();
      }
      releaseUpstream(up.id);
      excluded.add(up.id);
      lastStatus = upstreamRes.status;
      lastError = text.slice(0, 300) || `上游返回 ${upstreamRes.status}`;
      continue;
    }

    // 走到这里说明这次请求有结果了：成功或者是一个不该重试的 4xx。
    const headersOut = responseHeaders(up, upstreamRes, usedTier, upstreamModel, model, logId);
    const okStatus = upstreamRes.status;

    if (!streamRequested || !upstreamRes.body || prefetchedErrText !== null) {
      const text = prefetchedErrText ?? (await upstreamRes.text().catch(() => ""));
      const usage = okStatus < 400 ? usageFromJsonBody(text) : { pt: 0, ct: 0, exact: false };
      releaseUpstream(up.id);
      releaseKeyOnce();
      if (okStatus < 400) markSuccess(up.id, Date.now() - startedAt);
      const respPrep = traceEnabled ? prepareTraceBody(text, maxBodyBytes, redactBase64) : null;
      const traceBody = respPrep
        ? buildTraceBody(sentBody ?? "", respPrep.text, respPrep.truncated, maxBodyBytes, redactBase64)
        : null;
      rawBody = null;
      sentBody = null;
      const retries = attempt + flexFallbacks;
      const errMsg = okStatus >= 400 ? text.slice(0, 200) : null;
      if (activeUpSpan) {
        activeUpSpan.setAttr("http.status_code", okStatus);
        if (errMsg) activeUpSpan.setError(errMsg);
        activeUpSpan.end();
      }
      if (serverSpan) {
        serverSpan.setAttr("http.status_code", okStatus);
        serverSpan.setAttr("ai_proxy.upstream_id", up.id);
        serverSpan.setAttr("ai_proxy.upstream_name", up.name);
        serverSpan.setAttr("ai_proxy.retries", retries);
        serverSpan.setAttr("ai_proxy.prompt_tokens", usage.pt);
        serverSpan.setAttr("ai_proxy.completion_tokens", usage.ct);
        if (usage.cachedPt) serverSpan.setAttr("ai_proxy.cached_tokens", usage.cachedPt);
        if (errMsg) serverSpan.setError(errMsg);
        serverSpan.end();
      }
      record(
        up.id,
        okStatus,
        usage,
        0,
        retries,
        errMsg,
        traceBody,
      );
      return new Response(text, { status: okStatus, headers: headersOut });
    }

    // 流式响应前提前截断/脱敏请求体并立即释放原始大字符串，避免整个流期间常驻内存
    const reqTrace = traceEnabled && sentBody ? prepareTraceBody(sentBody, maxBodyBytes, redactBase64) : null;
    rawBody = null;
    sentBody = null;

    let firstByteAt = 0;
    const tapped = tapStream(upstreamRes.body, {
      captureMaxBytes: traceEnabled ? maxBodyBytes : 0,
      onFirstByte: () => {
        firstByteAt = Date.now();
      },
      onDone: (usage, completed, captured) => {
        releaseUpstream(up.id);
        releaseKeyOnce();
        if (completed && okStatus < 400) markSuccess(up.id, Date.now() - startedAt);
        const respText = captured ? JSON.stringify(captured) : "";
        const traceBody =
          traceEnabled && (reqTrace?.text || respText)
            ? {
                req: reqTrace?.text ?? "",
                resp: respText,
                truncated: Boolean(reqTrace?.truncated || captured?.truncated),
              }
            : null;
        const ttftMs = firstByteAt ? firstByteAt - startedAt : 0;
        const retries = attempt + flexFallbacks;
        const errMsg = completed ? null : "客户端提前断开";
        if (activeUpSpan) {
          activeUpSpan.setAttr("http.status_code", okStatus);
          activeUpSpan.setAttr("ai_proxy.ttft_ms", ttftMs);
          activeUpSpan.setAttr("ai_proxy.stream_completed", completed);
          if (!completed || okStatus >= 400) activeUpSpan.setError(errMsg ?? `HTTP ${okStatus}`);
          activeUpSpan.end();
        }
        if (serverSpan) {
          serverSpan.setAttr("http.status_code", okStatus);
          serverSpan.setAttr("ai_proxy.upstream_id", up.id);
          serverSpan.setAttr("ai_proxy.upstream_name", up.name);
          serverSpan.setAttr("ai_proxy.retries", retries);
          serverSpan.setAttr("ai_proxy.ttft_ms", ttftMs);
          serverSpan.setAttr("ai_proxy.stream_completed", completed);
          serverSpan.setAttr("ai_proxy.prompt_tokens", usage.pt);
          serverSpan.setAttr("ai_proxy.completion_tokens", usage.ct);
          if (usage.cachedPt) serverSpan.setAttr("ai_proxy.cached_tokens", usage.cachedPt);
          if (!completed || okStatus >= 400) serverSpan.setError(errMsg ?? `HTTP ${okStatus}`);
          serverSpan.end();
        }
        record(
          up.id,
          okStatus,
          usage,
          ttftMs,
          retries,
          errMsg,
          traceBody,
        );
      },
    });
    return new Response(tapped, { status: okStatus, headers: headersOut });
  }

  releaseKeyOnce();
  const errPrep = traceEnabled && lastError ? prepareTraceBody(lastError, maxBodyBytes, redactBase64) : null;
  const traceBody = traceEnabled
    ? buildTraceBody(rawBody ?? "", errPrep?.text ?? "", Boolean(errPrep?.truncated), maxBodyBytes, redactBase64)
    : null;
  rawBody = null;
  const finalStatus =
    slopeRetryAfterSec !== undefined
      ? 429
      : lastStatus === 400 || lastStatus === 429
        ? lastStatus
        : 502;
  const totalRetries = settings.maxAttempts + flexFallbacks;
  if (serverSpan) {
    serverSpan.setAttr("http.status_code", finalStatus);
    if (lastUpId) serverSpan.setAttr("ai_proxy.upstream_id", lastUpId);
    serverSpan.setAttr("ai_proxy.retries", totalRetries);
    serverSpan.setError(lastError || "所有上游都失败了");
    serverSpan.end();
  }
  record(
    lastUpId,
    lastStatus,
    { pt: 0, ct: 0, exact: false },
    0,
    totalRetries,
    lastError,
    traceBody,
  );
  if (slopeRetryAfterSec !== undefined) {
    return jsonError(429, lastError, "slope_limited", { "retry-after": String(slopeRetryAfterSec) });
  }
  const errCode = lastStatus === 400 ? "invalid_request" : "upstream_failed";
  return jsonError(finalStatus, lastError || "所有上游都失败了", errCode);
}

/** 决策模型（火山方舟 System One / OpenRouter Decisions）专用转发入口：仅调度按量付费上游，自动匹配端点与请求头并禁用 flex 与流式。 */
export function handleSystemOneProxy(req: Request): Promise<Response> {
  return handleProxy(req, {
    path: "/systemone",
    resolveUrl: (up) => resolveSystemOneUrl(up.baseUrl),
    defaultHeaders: (up): Record<string, string> =>
      isOpenRouterBaseUrl(up.baseUrl)
        ? {
            "content-type": "application/json",
            "x-title": "ai-proxy",
          }
        : {
            "ark-beta-systemone-api": "true",
            "content-type": "application/json",
          },
    stripHeaders: (up) => (isOpenRouterBaseUrl(up.baseUrl) ? ["ark-beta-systemone-api"] : []),
    allowFlex: false,
    allowStream: false,
    filterUpstream: isPayAsYouGoUpstream,
    noUpstreamMessage: "没有可用的按量付费上游（System One / Decisions API 仅支持按量付费上游）",
  });
}