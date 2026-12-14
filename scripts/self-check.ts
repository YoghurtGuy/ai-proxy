/**
 * 断言式自检，不引测试框架。用 bun 跑：
 *   bun scripts/self-check.ts
 *
 * 重点是三块最容易写错、错了又不会立刻报错的东西：
 * 1. 火山 Signature V4（对着官方手册的测试向量核对）
 * 2. 调度器的冷却/并发/粘性
 * 3. SSE 分块里的 usage 提取
 */
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { gunzipSync } from "node:zlib";
import {
  bodyFilePath,
  enqueueBodyWrite,
  flushBodyWrites,
  MAX_BODY_QUEUE_BYTES,
  parseLogIdTs,
  readBodyFile,
} from "../lib/body-store";
import { lineScanner, prepareTraceBody, usageFromJsonBody } from "../lib/stream";
import { compareLogRows, matchesLogFilter } from "../lib/log-query";
import { getLocalLogById, localDateKey, readLogs } from "../lib/stats";
import { generateLogId } from "../lib/mysql";
import {
  buildRequestHeaders,
  formatFetchError,
  handleProxy,
  handleSystemOneProxy,
  injectServiceTier,
  isLocalFetchError,
  parseCooldownMs,
  resolveSystemOneUrl,
  rewriteModelInBody,
  sessionHash,
  shouldFallbackFromFlex,
} from "../lib/forward";
import {
  checkSlopeLimit,
  clearCooldown,
  keyAcquire,
  keyRelease,
  markCooldown,
  peekSlopeLimit,
  releaseUpstream,
  resetSlopeState,
  selectAndAcquire,
  slopeScope,
  upState,
  waitForSlopeSlot,
  waitForUpstreamSlot,
} from "../lib/scheduler";
import {
  calculateModelCost,
  canonicalModelName,
  findModelPricing,
  isDecisionsOnlyBaseUrl,
  isFlexWindowActive,
  isOpenRouterBaseUrl,
  isPayAsYouGoUpstream,
  mergeBuckets,
  normalizeConfig,
  openRouterApiV1Base,
  resolveUpstreamModel,
  upstreamSupportsModel,
} from "../lib/types";
import { formatCost } from "../lib/format";
import { authHint } from "../lib/hints";
import { listUpstreamModels } from "../lib/models";
import { signRequest, fetchVolcengineQuota, listAgentPlanModels } from "../lib/quota/volcengine";
import {
  flushSpans,
  parseTraceparent,
  resetTelemetryForTest,
  resolveOtlpEndpoint,
} from "../lib/telemetry";

// 隔离本地 .env.local 中的 MYSQL_URL 与 OTEL_EXPORTER_OTLP_ENDPOINT，避免跑自检时把测试请求写入线上/本地库或外部 Tempo
delete process.env.MYSQL_URL;
delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT;

let passed = 0;
function check(name: string, fn: () => void) {
  try {
    fn();
    passed += 1;
    console.log(`  ok  ${name}`);
  } catch (err) {
    console.error(`FAIL  ${name}`);
    console.error(`      ${(err as Error).message}`);
    process.exitCode = 1;
  }
}

async function checkAsync(name: string, fn: () => Promise<void>) {
  try {
    await fn();
    passed += 1;
    console.log(`  ok  ${name}`);
  } catch (err) {
    console.error(`FAIL  ${name}`);
    console.error(`      ${(err as Error).message}`);
    process.exitCode = 1;
  }
}

// ---------------------------------------------------------------------------
// 1. Signature V4 —— 用例和期望值直接来自火山引擎《签名方法》文档
// ---------------------------------------------------------------------------

// 用例和期望签名来自火山引擎《签名方法》文档。Access Key ID 只出现在 Authorization
// 字符串里、不参与 HMAC 运算，所以换成占位值不影响签名结果；Secret 必须保留原值
// 才能复现文档给出的期望签名。
const DOC_AK = "doc-example-access-key";
const DOC_SK = "WkRZeE1EQmxPVGhsWWpWak5HVmtNbUUxTXpZeU9UVXlOMlE1TmpZeVlqTQ==";
const DOC_DATE = new Date("2025-03-29T18:09:37Z");

check("SigV4 GET 官方向量", () => {
  const { signature } = signRequest({
    method: "GET",
    host: "billing.volcengineapi.com",
    query: { Action: "QueryBalanceAcct", Version: "2022-01-01" },
    body: "",
    region: "cn-beijing",
    service: "billing",
    accessKey: DOC_AK,
    secretKey: DOC_SK,
    now: DOC_DATE,
    signedHeaders: ["host", "x-date"],
  });
  assert.equal(signature, "1eda9e7e6b1728151a8e8791fdaf67cfbd28bd5c80d0fce2eb208746cf483105");
});

check("SigV4 POST 官方向量", () => {
  const { signature } = signRequest({
    method: "POST",
    host: "billing.volcengineapi.com",
    query: { Action: "ListBill", Version: "2022-01-01" },
    body: '{"Limit":10,"BillPeriod":"2023-08"}',
    region: "cn-beijing",
    service: "billing",
    accessKey: DOC_AK,
    secretKey: DOC_SK,
    now: DOC_DATE,
    signedHeaders: ["host", "x-date"],
  });
  assert.equal(signature, "5e8480ceea12d0000a23c054151c50dd02c1a7dec835004057d19f13d53a7658");
});

check("SigV4 改 body 会改签名", () => {
  const base = {
    method: "POST",
    host: "ark.cn-beijing.volcengineapi.com",
    query: { Action: "GetAFPUsage", Version: "2024-01-01" },
    region: "cn-beijing",
    service: "ark",
    accessKey: DOC_AK,
    secretKey: DOC_SK,
    now: DOC_DATE,
  } as const;
  const a = signRequest({ ...base, body: "{}" }).signature;
  const b = signRequest({ ...base, body: '{"x":1}' }).signature;
  assert.notEqual(a, b);
  assert.match(a, /^[0-9a-f]{64}$/);
});

check("SigV4 Authorization 头结构", () => {
  const { headers } = signRequest({
    method: "POST",
    host: "ark.cn-beijing.volcengineapi.com",
    query: { Action: "GetAFPUsage", Version: "2024-01-01" },
    body: "{}",
    region: "cn-beijing",
    service: "ark",
    accessKey: DOC_AK,
    secretKey: DOC_SK,
    now: DOC_DATE,
  });
  assert.equal(
    headers.Authorization.startsWith(`HMAC-SHA256 Credential=${DOC_AK}/20250329/cn-beijing/ark/request, `),
    true,
  );
  assert.match(headers.Authorization, /SignedHeaders=host;x-content-sha256;x-date, Signature=[0-9a-f]{64}$/);
  assert.equal(headers["X-Date"], "20250329T180937Z");
  assert.equal(headers["X-Content-Sha256"], "44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a"); // sha256("{}")
});

// ---------------------------------------------------------------------------
// 2. 调度器
// ---------------------------------------------------------------------------

function mkConfig(upstreams: unknown[], overrides: Record<string, unknown> = {}) {
  return normalizeConfig({ upstreams, keys: [], settings: overrides });
}

const up = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  name: id,
  baseUrl: "https://example.com/api/v3",
  apiKey: "k",
  models: ["*"],
  concurrency: 2,
  ...extra,
});

check("冷却中的上游被跳过", () => {
  const config = mkConfig([up("cool_a", { priority: 1 }), up("cool_b", { priority: 50 })]);
  markCooldown("cool_a", 60_000, "429");
  const picked = selectAndAcquire(config, "m", "");
  assert.equal(picked.up?.id, "cool_b");
  if (picked.up) releaseUpstream(picked.up.id);
});

check("全部冷却时返回 all_cooling", () => {
  const config = mkConfig([up("cool_c"), up("cool_d")]);
  markCooldown("cool_c", 60_000, "429");
  markCooldown("cool_d", 60_000, "429");
  const picked = selectAndAcquire(config, "m", "");
  assert.equal(picked.up, null);
  assert.equal(picked.reason, "all_cooling");
});

check("并发槽满时返回 all_busy", () => {
  const config = mkConfig([up("busy_a", { concurrency: 1 })]);
  const first = selectAndAcquire(config, "m", "");
  assert.equal(first.up?.id, "busy_a");
  const second = selectAndAcquire(config, "m", "");
  assert.equal(second.up, null);
  assert.equal(second.reason, "all_busy");
  if (first.up) releaseUpstream(first.up.id);
  const third = selectAndAcquire(config, "m", "");
  assert.equal(third.up?.id, "busy_a");
  if (third.up) releaseUpstream(third.up.id);
});

check("模型不匹配返回 no_model", () => {
  const config = mkConfig([up("model_a", { models: ["only-this"] })]);
  const picked = selectAndAcquire(config, "other-model", "");
  assert.equal(picked.up, null);
  assert.equal(picked.reason, "no_model");
});

check("粘性会话稳定命中同一上游", () => {
  const config = mkConfig([up("sticky_a"), up("sticky_b"), up("sticky_c")]);
  const hash = "session-xyz";
  const first = selectAndAcquire(config, "m", hash);
  assert.ok(first.up);
  releaseUpstream(first.up!.id);
  for (let i = 0; i < 8; i++) {
    const again = selectAndAcquire(config, "m", hash);
    assert.equal(again.up?.id, first.up!.id);
    releaseUpstream(again.up!.id);
  }
});

check("排除已失败的 id", () => {
  const config = mkConfig([up("ex_a"), up("ex_b")]);
  const picked = selectAndAcquire(config, "m", "", new Set(["ex_a"]));
  assert.equal(picked.up?.id, "ex_b");
  if (picked.up) releaseUpstream(picked.up.id);
});

check("额度见底的上游被跳过", () => {
  const config = mkConfig([
    up("quota_a", { quota: { provider: "volcengine-afp", accessKey: "a", secretKey: "b", minRemainingPct: 5 } }),
    up("quota_b"),
  ]);
  upState("quota_a").quota = {
    remainingPct: 1,
    windows: { daily: { quota: 100, used: 99, resetTime: 0 } },
    fetchedAt: Date.now(),
  };
  const picked = selectAndAcquire(config, "m", "");
  assert.equal(picked.up?.id, "quota_b");
  if (picked.up) releaseUpstream(picked.up.id);
});

// ---------------------------------------------------------------------------
// 3. 429 冷却时长解析
// ---------------------------------------------------------------------------

const settings = normalizeConfig({}).settings;

check("retry-after 秒", () => {
  const ms = parseCooldownMs(new Headers({ "retry-after": "30" }), "", settings);
  assert.equal(ms, 30_000);
});

check("x-ratelimit-reset-requests 的 6m0s", () => {
  const ms = parseCooldownMs(new Headers({ "x-ratelimit-reset-requests": "6m0s" }), "", settings);
  assert.equal(ms, 360_000);
});

check("OpenAI 文案里的 1.5s", () => {
  const body = '{"error":{"message":"Rate limit reached, please try again in 1.5s."}}';
  assert.equal(parseCooldownMs(new Headers(), body, settings), 1500);
});

check("没有线索时用兜底值并受上限约束", () => {
  assert.equal(parseCooldownMs(new Headers(), "", settings), settings.cooldownDefaultSec * 1000);
  const huge = parseCooldownMs(new Headers({ "retry-after": "999999" }), "", settings);
  assert.equal(huge, settings.cooldownMaxSec * 1000);
});

// ---------------------------------------------------------------------------
// 4. SSE usage 提取（含跨 chunk 截断）
// ---------------------------------------------------------------------------

check("usage 在最后一行正常提取", () => {
  const s = lineScanner();
  s.feed(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"hi"}}]}\n\n'));
  s.feed(new TextEncoder().encode('data: {"usage":{"prompt_tokens":11,"completion_tokens":22}}\n\n'));
  const totals = s.finish();
  assert.deepEqual(totals, { pt: 11, ct: 22, exact: true });
});

check("JSON 被 chunk 边界切断也能提取", () => {
  const s = lineScanner();
  const bytes = new TextEncoder().encode('data: {"usage":{"prompt_tokens":7,"completion_tokens":9}}\n\n');
  const cut = 20;
  s.feed(bytes.slice(0, cut));
  s.feed(bytes.slice(cut));
  assert.deepEqual(s.finish(), { pt: 7, ct: 9, exact: true });
});

check("Anthropic 命名也能识别", () => {
  const s = lineScanner();
  s.feed(new TextEncoder().encode('data: {"usage":{"input_tokens":3,"output_tokens":4}}\n\n'));
  assert.deepEqual(s.finish(), { pt: 3, ct: 4, exact: true });
});

check("没有 usage 时标记为不精确", () => {
  const s = lineScanner();
  s.feed(new TextEncoder().encode('data: {"choices":[]}\n\ndata: [DONE]\n\n'));
  assert.deepEqual(s.finish(), { pt: 0, ct: 0, exact: false });
});

// ---------------------------------------------------------------------------
// 5. 会话指纹
// ---------------------------------------------------------------------------

check("同一对话首条消息 → 同一个指纹", () => {
  const bodyA = { messages: [{ role: "user", content: "帮我写个爬虫" }, { role: "assistant", content: "好的" }] };
  const bodyB = {
    messages: [
      { role: "user", content: "帮我写个爬虫" },
      { role: "assistant", content: "好的" },
      { role: "user", content: "再改一下" },
    ],
  };
  assert.equal(sessionHash("k1", bodyA), sessionHash("k1", bodyB));
  assert.notEqual(sessionHash("k1", bodyA), sessionHash("k2", bodyA));
});

check("多模态 content 数组能取到文本", () => {
  const body = { messages: [{ role: "user", content: [{ type: "text", text: "看图" }, { type: "image_url" }] }] };
  assert.equal(sessionHash("k1", body).length, 32);
});

const AFP_SAMPLE = {
  ResponseMetadata: { RequestId: "x", Action: "GetAFPUsage", Version: "2024-01-01", Service: "ark" },
  Result: {
    PlanType: "Large",
    AFPFiveHour: { Quota: "50", Used: "12.5", SubscribeTime: 1778788800000, ResetTime: 1778806800000 },
    AFPDaily: { Quota: "100", Used: "22.5", SubscribeTime: 1778716800000, ResetTime: 1778803200000 },
    AFPWeekly: { Quota: "500", Used: "150", SubscribeTime: 1778457600000, ResetTime: 1779062400000 },
    AFPMonthly: { Quota: "2000", Used: "850.5", SubscribeTime: 1777939200000, ResetTime: 1780531200000 },
  },
};

async function withStubbedFetch<T>(
  reply: () => Response,
  fn: (captured: { url: string; headers: Record<string, string> }) => Promise<T>,
): Promise<T> {
  const original = globalThis.fetch;
  const captured = { url: "", headers: {} as Record<string, string> };
  globalThis.fetch = (async (input: unknown, init: { headers?: Record<string, string> }) => {
    captured.url = String(input);
    captured.headers = init?.headers ?? {};
    return reply();
  }) as typeof fetch;
  try {
    return await fn(captured);
  } finally {
    globalThis.fetch = original;
  }
}

const QUOTA_CFG = {
  provider: "volcengine-afp" as const,
  region: "cn-beijing",
  accessKey: "demo-ak",
  secretKey: "ZGVtb3NlY3JldA==",
  minRemainingPct: 5,
};

await checkAsync("GetAFPUsage 解析四个窗口并取最小剩余比例", async () => {
  const snapshot = await withStubbedFetch(
    () => new Response(JSON.stringify(AFP_SAMPLE), { status: 200 }),
    async (captured) => {
      const result = await fetchVolcengineQuota(QUOTA_CFG);
      // 端点必须是管控面网关，不能是数据面的 volces.com
      assert.equal(captured.url, "https://ark.cn-beijing.volcengineapi.com/?Action=GetAFPUsage&Version=2024-01-01");
      assert.match(captured.headers.Authorization, /^HMAC-SHA256 Credential=demo-ak\/\d{8}\/cn-beijing\/ark\/request, /);
      return result;
    },
  );

  assert.equal(snapshot.error, undefined);
  assert.equal(snapshot.planType, "Large");
  assert.deepEqual(Object.keys(snapshot.windows).sort(), ["daily", "fiveHour", "monthly", "weekly"]);
  // 字符串金额要能转成数字
  assert.equal(snapshot.windows.fiveHour.quota, 50);
  assert.equal(snapshot.windows.monthly.used, 850.5);
  assert.equal(snapshot.windows.weekly.resetTime, 1779062400000);
  // fiveHour 75% / daily 77.5% / weekly 70% / monthly 57.475% → 取最小
  assert.equal(Math.round(snapshot.remainingPct * 1000) / 1000, 57.475);
});

await checkAsync("GetAFPUsage 业务错误不抛异常，落到 error 字段", async () => {
  const snapshot = await withStubbedFetch(
    () =>
      new Response(
        JSON.stringify({
          ResponseMetadata: { Error: { Code: "InvalidAccessKey", Message: "token is invalid" } },
        }),
        { status: 200 },
      ),
    () => fetchVolcengineQuota(QUOTA_CFG),
  );
  assert.match(snapshot.error ?? "", /InvalidAccessKey/);
  assert.equal(snapshot.remainingPct, 0);
});

await checkAsync("缺少 AK/SK 时不发起请求", async () => {
  let called = false;
  const original = globalThis.fetch;
  globalThis.fetch = (async () => {
    called = true;
    return new Response("{}", { status: 200 });
  }) as unknown as typeof fetch;
  try {
    const snapshot = await fetchVolcengineQuota({ ...QUOTA_CFG, accessKey: "", secretKey: "" });
    assert.equal(called, false);
    assert.match(snapshot.error ?? "", /AK\/SK/);
  } finally {
    globalThis.fetch = original;
  }
});

// ---------------------------------------------------------------------------
// 6. 上游探测的鉴权提示
// ---------------------------------------------------------------------------

const AGENT_PLAN = "https://ark.cn-beijing.volces.com/api/plan/v3";
const CODING_PLAN = "https://ark.cn-beijing.volces.com/api/coding/v3";
const DATA_PLANE = "https://ark.cn-beijing.volces.com/api/v3";

check("套餐 key 打到按量计费入口 → 提示改 /api/plan/v3", () => {
  const hint = authHint(DATA_PLANE, "ark-d6abcdef", 401);
  assert.match(hint, /api\/plan\/v3/);
  assert.match(hint, /套餐 key 在这里无效/);
});

check("套餐 key 用对了入口 → 回退到通用提示", () => {
  const hint = authHint(AGENT_PLAN, "ark-d6abcdef", 401);
  assert.match(hint, /同一个账号和地域/);
});

check("Coding Plan 入口也算套餐入口", () => {
  assert.match(authHint(CODING_PLAN, "ark-d6abcdef", 401), /同一个账号和地域/);
});

check("按量计费 key 打到套餐入口 → 提示 key 类型不对", () => {
  const hint = authHint(AGENT_PLAN, "sk-abcdef", 401);
  assert.match(hint, /只认 Agent Plan/);
});

check("非鉴权错误不给提示", () => {
  assert.equal(authHint(DATA_PLANE, "ark-d6abcdef", 200), "");
  assert.equal(authHint(DATA_PLANE, "ark-d6abcdef", 500), "");
});

check("403 也当鉴权问题处理", () => {
  assert.notEqual(authHint(DATA_PLANE, "ark-d6abcdef", 403), "");
});

// ---------------------------------------------------------------------------
// 7. ListArkAgentPlanModel
// ---------------------------------------------------------------------------

await checkAsync("ListArkAgentPlanModel 解析模型与可用状态", async () => {
  const payload = {
    ResponseMetadata: { RequestId: "x", Action: "ListArkAgentPlanModel", Version: "2024-01-01" },
    Result: {
      Datas: [
        { ModelID: "doubao-seed-2.1-pro", Load: { Status: 1, Level: 2, Score: 2 } },
        { ModelID: "deepseek-v4.1-flash", Load: { Status: 2, Coverage: 0 } },
        { ModelID: "glm-5.3", Load: { Status: 1, Level: 1 } },
        // 没有 Load 的当作可用
        { ModelID: "no-load-model" },
        // 坏数据要跳过而不是崩
        { ModelID: "" },
        "garbage",
      ],
    },
  };

  const result = await withStubbedFetch(
    () => new Response(JSON.stringify(payload), { status: 200 }),
    async (captured) => {
      const r = await listAgentPlanModels({ region: "cn-beijing", accessKey: "demo-ak", secretKey: "ZGVtbw==" });
      assert.match(captured.url, /Action=ListArkAgentPlanModel&Version=2024-01-01/);
      return r;
    },
  );

  assert.equal("error" in result, false);
  const models = (result as { models: { id: string; available: boolean; loadLevel?: number }[] }).models;
  assert.deepEqual(
    models.map((m) => m.id),
    ["doubao-seed-2.1-pro", "deepseek-v4.1-flash", "glm-5.3", "no-load-model"],
  );
  assert.equal(models.find((m) => m.id === "doubao-seed-2.1-pro")?.available, true);
  assert.equal(models.find((m) => m.id === "doubao-seed-2.1-pro")?.loadLevel, 2);
  assert.equal(models.find((m) => m.id === "deepseek-v4.1-flash")?.available, false);
  assert.equal(models.find((m) => m.id === "no-load-model")?.available, true);
});

await checkAsync("ListArkAgentPlanModel 出错时返回 error 而不是抛", async () => {
  const result = await withStubbedFetch(
    () =>
      new Response(
        JSON.stringify({ ResponseMetadata: { Error: { Code: "AccountFlowLimitExceeded", Message: "too fast" } } }),
        { status: 429 },
      ),
    () => listAgentPlanModels({ region: "cn-beijing", accessKey: "AK", secretKey: "SK" }),
  );
  assert.match((result as { error: string }).error, /AccountFlowLimitExceeded/);
});

// ---------------------------------------------------------------------------
// 8. 突发流量排队与斜率保护
// ---------------------------------------------------------------------------

check("normalizeSettings 自动补全 traffic 默认值", () => {
  const cfg = normalizeConfig({});
  assert.equal(cfg.settings.traffic.enabled, true);
  assert.equal(cfg.settings.traffic.burstQueueWaitMs, 3000);
  assert.equal(cfg.settings.traffic.slopeWindowSec, 30);
  assert.equal(cfg.settings.traffic.slopeMaxGrowthRatio, 0.6);
  assert.equal(cfg.settings.traffic.slopeMinBaseline, 200);
  assert.equal(cfg.settings.traffic.slopeQueueWaitMs, 12_000);
  assert.equal(cfg.settings.traffic.slopeQueueMaxSize, 400);
});

check("斜率保护：基线充足时限制超额增速，空窗后重置", () => {
  resetSlopeState("test-slope");
  const traffic = {
    enabled: true,
    burstQueueWaitMs: 0,
    burstQueueMaxSize: 0,
    slopeWindowSec: 60,
    slopeMaxGrowthRatio: 0.5,
    slopeMinBaseline: 10,
    slopeQueueWaitMs: 0,
    slopeQueueMaxSize: 0,
  };
  const baseTs = 1_700_000_040_000; // 对齐到某 60s 窗口内
  const w0 = Math.floor(baseTs / 60_000) * 60_000;
  // 第 0 窗口打入 10 次请求建立基线
  for (let i = 0; i < 10; i++) {
    assert.equal(checkSlopeLimit("test-slope", traffic, w0 + i).allowed, true);
  }
  // 第 1 窗口最多允许 ceil(10 * 1.5) = 15 次
  const w1 = w0 + 60_000;
  for (let i = 0; i < 15; i++) {
    assert.equal(checkSlopeLimit("test-slope", traffic, w1 + i).allowed, true);
  }
  const blocked = checkSlopeLimit("test-slope", traffic, w1 + 100);
  assert.equal(blocked.allowed, false);
  if (!blocked.allowed) {
    assert.equal(blocked.prevCount, 10);
    assert.equal(blocked.maxAllowed, 15);
    assert.ok(blocked.retryAfterSec >= 1);
  }
  // 跳过一个完整空窗到 w3，基线归零不误杀
  const w3 = w0 + 180_000;
  for (let i = 0; i < 20; i++) {
    assert.equal(checkSlopeLimit("test-slope", traffic, w3 + i).allowed, true);
  }
});

await checkAsync("突发排队：上游释放槽位后按模型精准唤醒，超时与队列上限生效", async () => {
  const traffic = {
    enabled: true,
    burstQueueWaitMs: 500,
    burstQueueMaxSize: 1,
    slopeWindowSec: 60,
    slopeMaxGrowthRatio: 0.5,
    slopeMinBaseline: 20,
    slopeQueueWaitMs: 0,
    slopeQueueMaxSize: 0,
  };
  const cfg = mkConfig([
    up("q_up_a", { concurrency: 1, models: ["model-a"] }),
    up("q_up_b", { concurrency: 1, models: ["model-b"] }),
  ]);
  const fa = selectAndAcquire(cfg, "model-a", "");
  const fb = selectAndAcquire(cfg, "model-b", "");
  assert.equal(fa.up?.id, "q_up_a");
  assert.equal(fb.up?.id, "q_up_b");

  const waitA1 = waitForUpstreamSlot("model-a", traffic);
  const waitA2 = waitForUpstreamSlot("model-a", traffic); // 同模型超出 maxSize=1 被拒绝
  const waitB1 = waitForUpstreamSlot("model-b", traffic); // 不同模型独立队列不受影响

  assert.equal(await waitA2, false);
  // 释放 q_up_b 不会错误唤醒 model-a，而是唤醒 model-b
  releaseUpstream("q_up_b");
  assert.equal(await waitB1, true);
  releaseUpstream("q_up_a");
  assert.equal(await waitA1, true);

  const shortWait = await waitForUpstreamSlot("model-a", { ...traffic, burstQueueWaitMs: 30 });
  assert.equal(shortWait, false);
});

check("斜率保护按「上游 × 模型」隔离，超限后自动切到备用上游", () => {
  resetSlopeState();
  const traffic = {
    enabled: true,
    burstQueueWaitMs: 0,
    burstQueueMaxSize: 0,
    slopeWindowSec: 60,
    slopeMaxGrowthRatio: 0.5,
    slopeMinBaseline: 10,
    slopeQueueWaitMs: 0,
    slopeQueueMaxSize: 0,
  };
  const cfg = mkConfig([up("sl_a", { priority: 1 }), up("sl_b", { priority: 50 })], {
    traffic,
    weights: { topK: 1 },
  });
  const w0 = Math.floor(Date.now() / 60_000) * 60_000 - 60_000;
  const w1 = w0 + 60_000;

  // 只把 sl_a + model-x 在上个窗口打满基线 10，且当前窗口打满上限 15
  for (let i = 0; i < 10; i++) {
    assert.equal(checkSlopeLimit(slopeScope("sl_a", "model-x"), traffic, w0 + i).allowed, true);
  }
  for (let i = 0; i < 15; i++) {
    assert.equal(checkSlopeLimit(slopeScope("sl_a", "model-x"), traffic, w1 + i).allowed, true);
  }

  // sl_a 的 model-x 超斜率，应自动分流到 sl_b
  const pickedX = selectAndAcquire(cfg, "model-x", "", new Set(), w1 + 100);
  assert.equal(pickedX.up?.id, "sl_b");
  if (pickedX.up) releaseUpstream(pickedX.up.id);

  // sl_a 的 model-y 不受影响，仍优先选中 sl_a
  const pickedY = selectAndAcquire(cfg, "model-y", "", new Set(), w1 + 100);
  assert.equal(pickedY.up?.id, "sl_a");
  if (pickedY.up) releaseUpstream(pickedY.up.id);

  // 如果排除 sl_b，全部上游都触及斜率上限，返回 all_slope_limited
  const blocked = selectAndAcquire(cfg, "model-x", "", new Set(["sl_b"]), w1 + 100);
  assert.equal(blocked.up, null);
  assert.equal(blocked.reason, "all_slope_limited");
  if (!blocked.up) assert.ok((blocked.retryAfterSec ?? 0) >= 1);
});

// ---------------------------------------------------------------------------
// 9. 模型定价、缓存命中提取与费用计算
// ---------------------------------------------------------------------------

check("usage 提取 cached_tokens 与 cache_read_input_tokens", () => {
  const s1 = lineScanner();
  s1.feed(
    new TextEncoder().encode(
      'data: {"usage":{"prompt_tokens":1000,"completion_tokens":200,"prompt_tokens_details":{"cached_tokens":600}}}\n\n',
    ),
  );
  assert.deepEqual(s1.finish(), { pt: 1000, ct: 200, cachedPt: 600, exact: true });

  const s2 = lineScanner();
  s2.feed(
    new TextEncoder().encode(
      'data: {"usage":{"input_tokens":500,"output_tokens":100,"cache_read_input_tokens":300}}\n\n',
    ),
  );
  assert.deepEqual(s2.finish(), { pt: 500, ct: 100, cachedPt: 300, exact: true });
});

check("normalizeModelPrices 与 calculateModelCost 精确扣减缓存命中", () => {
  const cfg = normalizeConfig({
    modelPrices: {
      "doubao-seed-2.1-lite": { inputPerM: 0.8, cachedInputPerM: 0.16, outputPerM: 2.7 },
    },
  });
  const pricing = cfg.modelPrices["doubao-seed-2.1-lite"];
  assert.ok(pricing);
  // 1M 总输入（含 500k 缓存命中 => 500k 常规输入 * 0.8 + 500k 缓存 * 0.16 = 0.4 + 0.08 = 0.48）+ 1M 输出 * 2.7 = 3.18
  const cost = calculateModelCost(1_000_000, 1_000_000, 500_000, pricing);
  assert.ok(Math.abs(cost - 3.18) < 1e-9);
  assert.equal(calculateModelCost(1000, 1000, 0, null), 0);
  assert.equal(formatCost(0.00123), "¥0.0012");
  assert.equal(formatCost(3.18), "¥3.18");
});

// ---------------------------------------------------------------------------
// 10. 正文捕获、脱敏截断与 MySQL ID 生成
// ---------------------------------------------------------------------------

check("normalizeSettings 自动补全并校验 trace 配置", () => {
  const def = normalizeConfig({}).settings.trace;
  assert.equal(def.enabled, true);
  assert.equal(def.maxBodyKb, 128);
  assert.equal(def.redactBase64, false);
  const clamped = normalizeConfig({
    settings: { trace: { enabled: false, maxBodyKb: 99999, redactBase64: true } },
  }).settings.trace;
  assert.equal(clamped.enabled, false);
  assert.equal(clamped.maxBodyKb, 16384);
  assert.equal(clamped.redactBase64, true);
});

check("prepareTraceBody 按开关脱敏 Base64 并按 UTF-8 字节截断", () => {
  const b64 = "A".repeat(300);
  const raw = JSON.stringify({ url: `data:image/png;base64,${b64}`, text: "你好世界abcdef" });

  // 默认关闭脱敏：保留原始 Base64
  const kept = prepareTraceBody(raw, 1024);
  assert.equal(kept.truncated, false);
  assert.equal(kept.text.includes(b64), true);

  // 开启脱敏：替换为占位符
  const sanitized = prepareTraceBody(raw, 1024, true);
  assert.equal(sanitized.truncated, false);
  assert.match(sanitized.text, /\[base64 omitted: \d+ chars\]/);
  assert.equal(sanitized.text.includes(b64), false);

  const cut = prepareTraceBody("你好世界123456", 7);
  assert.equal(cut.truncated, true);
  assert.ok(Buffer.byteLength(cut.text, "utf8") <= 7);
});

check("lineScanner 流式正文合并（content/reasoning/tool_calls）与截断", () => {
  const s = lineScanner(1024);
  const enc = new TextEncoder();
  s.feed(enc.encode('data: {"choices":[{"delta":{"reasoning_content":"先思"}}]}\n\n'));
  s.feed(enc.encode('data: {"choices":[{"delta":{"reasoning_content":"考一下"}}]}\n\n'));
  s.feed(enc.encode('data: {"choices":[{"delta":{"content":"你好"}}]}\n\n'));
  s.feed(enc.encode('data: {"choices":[{"delta":{"content":"，世界"}}]}\n\n'));
  s.feed(
    enc.encode(
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","type":"function","function":{"name":"get_weather","arguments":"{\\"city\\":"}}]}}]}\n\n',
    ),
  );
  s.feed(
    enc.encode(
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\\"Beijing\\"}"}}]}}]}\n\n',
    ),
  );
  s.feed(enc.encode('data: {"usage":{"prompt_tokens":10,"completion_tokens":20}}\n\n'));
  assert.deepEqual(s.finish(), { pt: 10, ct: 20, exact: true });
  assert.deepEqual(s.captured, {
    content: "你好，世界",
    reasoning: "先思考一下",
    toolCalls: [{ id: "call_1", type: "function", function: { name: "get_weather", arguments: '{"city":"Beijing"}' } }],
    truncated: false,
  });

  const small = lineScanner(6);
  small.feed(enc.encode('data: {"choices":[{"delta":{"content":"1234"}}]}\n\n'));
  small.feed(enc.encode('data: {"choices":[{"delta":{"content":"5678"}}]}\n\n'));
  small.feed(enc.encode('data: {"usage":{"prompt_tokens":5,"completion_tokens":8}}\n\n'));
  assert.deepEqual(small.finish(), { pt: 5, ct: 8, exact: true });
  assert.equal(small.captured?.content, "123456");
  assert.equal(small.captured?.truncated, true);
});

check("generateLogId 生成 26 位按时间单调有序 ID", () => {
  const a = generateLogId(1_700_000_000_000);
  const b = generateLogId(1_700_000_001_000);
  assert.equal(a.length, 26);
  assert.equal(b.length, 26);
  assert.ok(a.slice(0, 12) < b.slice(0, 12));
});

check("canonicalModelName 与 findModelPricing 归并 -六位数字 后缀", () => {
  assert.equal(canonicalModelName("doubao-seed-2-1-lite-260915"), "doubao-seed-2-1-lite");
  assert.equal(canonicalModelName("doubao-seed-2.1-lite"), "doubao-seed-2.1-lite");
  assert.equal(canonicalModelName("glm-5.3"), "glm-5.3");

  const cfg = normalizeConfig({
    modelPrices: {
      "doubao-seed-2-1-lite-260915": { inputPerM: 1, cachedInputPerM: 0.2, outputPerM: 3 },
      "doubao-seed-2-1-lite": { inputPerM: 0.8, cachedInputPerM: 0.16, outputPerM: 2.7 },
    },
  });
  // 优先保留精确前缀定价
  assert.deepEqual(Object.keys(cfg.modelPrices), ["doubao-seed-2-1-lite"]);
  assert.equal(findModelPricing(cfg.modelPrices, "doubao-seed-2-1-lite-260915")?.inputPerM, 0.8);
  assert.equal(findModelPricing(cfg.modelPrices, "doubao-seed-2-1-lite")?.outputPerM, 2.7);
});

check("mergeBuckets 正确累加用量与缓存命中", () => {
  const merged = mergeBuckets(
    { req: 2, err: 0, pt: 100, ct: 50, cachedPt: 40, ttftSum: 200, ttftN: 2, msSum: 500 },
    { req: 3, err: 1, pt: 300, ct: 150, ttftSum: 300, ttftN: 1, msSum: 700 },
  );
  assert.deepEqual(merged, {
    req: 5,
    err: 1,
    pt: 400,
    ct: 200,
    cachedPt: 40,
    ttftSum: 500,
    ttftN: 3,
    msSum: 1200,
  });
});

// ---------------------------------------------------------------------------
// 11. 低优模式（Flex）配置校验、时间窗与自动回退重试
// ---------------------------------------------------------------------------

check("normalizeSettings 补全并校验 flex 配置", () => {
  const def = normalizeConfig({}).settings.flex;
  assert.equal(def.enabled, false);
  assert.equal(def.startTime, "00:00");
  assert.equal(def.endTime, "08:00");
  assert.equal(def.maxWaitTimeoutMs, 60_000);
  assert.equal(def.fallbackToDefault, true);

  const clamped = normalizeConfig({
    settings: {
      flex: {
        enabled: true,
        startTime: "22:30",
        endTime: "07:00",
        maxWaitTimeoutMs: 9_999_999,
        fallbackToDefault: false,
      },
    },
  }).settings.flex;
  assert.equal(clamped.enabled, true);
  assert.equal(clamped.startTime, "22:30");
  assert.equal(clamped.endTime, "07:00");
  assert.equal(clamped.maxWaitTimeoutMs, 1_200_000);
  assert.equal(clamped.fallbackToDefault, false);

  assert.throws(() => normalizeConfig({ settings: { flex: { startTime: "25:00" } } }));
  assert.throws(() => normalizeConfig({ settings: { flex: { endTime: "abc" } } }));
});

check("normalizeUpstream 仅允许按量付费上游开启 flexEnabled", () => {
  const cfg = normalizeConfig({
    upstreams: [
      up("payg", { flexEnabled: true, quota: null }),
      up("plan", {
        flexEnabled: true,
        quota: { provider: "volcengine-afp", accessKey: "a", secretKey: "b", minRemainingPct: 5 },
      }),
    ],
  });
  assert.equal(cfg.upstreams[0].flexEnabled, true);
  assert.equal(cfg.upstreams[1].flexEnabled, false);
});

check("isFlexWindowActive 覆盖关闭、日间、跨午夜与全天", () => {
  const at = (h: number, m: number) => {
    const d = new Date(2026, 10, 26, h, m, 0, 0);
    return d.getTime();
  };
  assert.equal(
    isFlexWindowActive({ enabled: false, startTime: "00:00", endTime: "23:59", maxWaitTimeoutMs: 0, fallbackToDefault: true }, at(12, 0)),
    false,
  );
  // 日间窗口 09:00 ~ 18:00
  const day = { enabled: true, startTime: "09:00", endTime: "18:00", maxWaitTimeoutMs: 0, fallbackToDefault: true };
  assert.equal(isFlexWindowActive(day, at(8, 59)), false);
  assert.equal(isFlexWindowActive(day, at(9, 0)), true);
  assert.equal(isFlexWindowActive(day, at(17, 59)), true);
  assert.equal(isFlexWindowActive(day, at(18, 0)), false);

  // 跨午夜 22:00 ~ 08:00
  const night = { enabled: true, startTime: "22:00", endTime: "08:00", maxWaitTimeoutMs: 0, fallbackToDefault: true };
  assert.equal(isFlexWindowActive(night, at(21, 59)), false);
  assert.equal(isFlexWindowActive(night, at(22, 0)), true);
  assert.equal(isFlexWindowActive(night, at(2, 30)), true);
  assert.equal(isFlexWindowActive(night, at(7, 59)), true);
  assert.equal(isFlexWindowActive(night, at(8, 0)), false);

  // 全天（起止相同或留空）
  assert.equal(
    isFlexWindowActive({ enabled: true, startTime: "00:00", endTime: "00:00", maxWaitTimeoutMs: 0, fallbackToDefault: true }, at(15, 0)),
    true,
  );
  assert.equal(
    isFlexWindowActive({ enabled: true, startTime: "", endTime: "", maxWaitTimeoutMs: 0, fallbackToDefault: true }, at(15, 0)),
    true,
  );
});

check("shouldFallbackFromFlex 准确识别可回退状态码", () => {
  assert.equal(shouldFallbackFromFlex(429, "ServerOverloaded"), true);
  assert.equal(shouldFallbackFromFlex(408, "timeout"), true);
  assert.equal(shouldFallbackFromFlex(503, "overload"), true);
  assert.equal(shouldFallbackFromFlex(500, ""), true);
  assert.equal(shouldFallbackFromFlex(400, "InvalidParameter.UnsupportedParameter: service_tier"), true);
  assert.equal(shouldFallbackFromFlex(401, "invalid key"), false);
  assert.equal(shouldFallbackFromFlex(403, "forbidden"), false);
  assert.equal(shouldFallbackFromFlex(404, "not found"), false);
  assert.equal(shouldFallbackFromFlex(400, "missing messages"), false);
});

await checkAsync("handleProxy 自动注入 Flex 并在 429/408 时同上游回退重试一次", async () => {
  const gStore = globalThis as unknown as { __aiProxyStore?: { config: unknown } };
  const storeObj = gStore.__aiProxyStore;
  assert.ok(storeObj);
  const prevConfig = storeObj.config;
  const prevFetch = globalThis.fetch;

  const testCfg = normalizeConfig({
    settings: {
      maxAttempts: 2,
      trace: { enabled: false, maxBodyKb: 128, redactBase64: false },
      flex: {
        enabled: true,
        startTime: "00:00",
        endTime: "00:00", // 全天生效
        maxWaitTimeoutMs: 45_000,
        fallbackToDefault: true,
      },
    },
    upstreams: [
      up("flex_payg", { flexEnabled: true, quota: null, concurrency: 10 }),
    ],
    keys: [
      { id: "k_flex", name: "flex-test", key: "sk-flex-test", enabled: true },
    ],
  });

  storeObj.config = testCfg;

  try {
    const calls: { headers: Record<string, string>; body: Record<string, unknown> }[] = [];
    let mode: "ok" | "429_then_ok" | "408_then_ok" = "ok";

    globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      const h = new Headers(init?.headers);
      const headersObj: Record<string, string> = {};
      h.forEach((v, k) => {
        headersObj[k.toLowerCase()] = v;
      });
      const bodyObj = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      calls.push({ headers: headersObj, body: bodyObj });

      if (mode === "429_then_ok" && calls.length === 1) {
        return new Response('{"error":{"code":"ServerOverloaded"}}', { status: 429 });
      }
      if (mode === "408_then_ok" && calls.length === 1) {
        return new Response('{"error":{"message":"wait timeout"}}', { status: 408 });
      }
      return Response.json({
        id: "resp_1",
        usage: { prompt_tokens: 10, completion_tokens: 5 },
        choices: [{ message: { role: "assistant", content: "ok" } }],
      });
    }) as typeof fetch;

    const mkReq = (extraBody: Record<string, unknown> = {}) =>
      new Request("http://localhost/v1/chat/completions", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer sk-flex-test" },
        body: JSON.stringify({ model: "doubao-seed-2-1-lite-260915", messages: [{ role: "user", content: "hi" }], ...extraBody }),
      });

    // 1. 正常命中 Flex
    mode = "ok";
    calls.length = 0;
    const res1 = await handleProxy(mkReq(), { path: "/chat/completions" });
    assert.equal(res1.status, 200);
    assert.equal(res1.headers.get("x-ai-proxy-service-tier"), "flex");
    assert.equal(calls.length, 1);
    assert.equal(calls[0].body.service_tier, "flex");
    assert.equal(calls[0].headers["x-ark-max-wait-timeout-ms"], "45000");

    // 2. Flex 返回 429 → 同上游去掉 service_tier 和等待头重试一次，且不触发冷却
    mode = "429_then_ok";
    calls.length = 0;
    const res2 = await handleProxy(mkReq(), { path: "/chat/completions" });
    assert.equal(res2.status, 200);
    assert.equal(res2.headers.get("x-ai-proxy-service-tier"), "default-fallback");
    assert.equal(calls.length, 2);
    assert.equal(calls[0].body.service_tier, "flex");
    assert.equal(calls[0].headers["x-ark-max-wait-timeout-ms"], "45000");
    assert.equal("service_tier" in calls[1].body, false);
    assert.equal(calls[1].headers["x-ark-max-wait-timeout-ms"], undefined);
    assert.equal(upState("flex_payg").cooldownUntil, 0);

    // 3. Flex 返回 408 → 同上游回退重试一次成功
    mode = "408_then_ok";
    calls.length = 0;
    const res3 = await handleProxy(mkReq(), { path: "/chat/completions" });
    assert.equal(res3.status, 200);
    assert.equal(res3.headers.get("x-ai-proxy-service-tier"), "default-fallback");
    assert.equal(calls.length, 2);
    assert.equal("service_tier" in calls[1].body, false);

    // 4. 客户端显式传入 service_tier: "default" 时不覆盖
    mode = "ok";
    calls.length = 0;
    const res4 = await handleProxy(mkReq({ service_tier: "default" }), { path: "/chat/completions" });
    assert.equal(res4.status, 200);
    assert.equal(res4.headers.get("x-ai-proxy-service-tier"), null);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].body.service_tier, "default");
    assert.equal(calls[0].headers["x-ark-max-wait-timeout-ms"], undefined);
  } finally {
    globalThis.fetch = prevFetch;
    storeObj.config = prevConfig;
  }
});

// ---------------------------------------------------------------------------
// 12. 内存优化：零拷贝注入、prepareTraceBody 分段截断、rpm=0 不堆积 hits
// ---------------------------------------------------------------------------

check("injectServiceTier 正确向 JSON 对象追加 service_tier", () => {
  assert.deepEqual(JSON.parse(injectServiceTier('{"model":"m","messages":[]}', "flex")), {
    model: "m",
    messages: [],
    service_tier: "flex",
  });
  assert.deepEqual(JSON.parse(injectServiceTier(' \n {"model":"m"} \t ', "flex")), {
    model: "m",
    service_tier: "flex",
  });
  assert.deepEqual(JSON.parse(injectServiceTier("{}", "flex")), { service_tier: "flex" });
  assert.deepEqual(JSON.parse(injectServiceTier("{   }", "flex")), { service_tier: "flex" });
});

check("prepareTraceBody 快路径、精确边界与 4 字节代理对截断", () => {
  // 短字符串快路径（length * 3 <= maxBytes）
  assert.deepEqual(prepareTraceBody("hello", 30), { text: "hello", truncated: false });

  // 中文多字节刚好踩在上限字节边界（"你好" = 6 字节）
  assert.deepEqual(prepareTraceBody("你好", 6), { text: "你好", truncated: false });
  assert.deepEqual(prepareTraceBody("你好", 5), { text: "你", truncated: true });

  // 4 字节 emoji 代理对截断，不产生孤立代理码元或 \uFFFD
  const emojiCut = prepareTraceBody("😀😀😀", 5);
  assert.equal(emojiCut.text, "😀");
  assert.equal(emojiCut.truncated, true);

  // 超大字符串截断时结果字节不超限且末尾无替换符
  const big = "中a".repeat(2000);
  const bigCut = prepareTraceBody(big, 100);
  assert.equal(bigCut.truncated, true);
  assert.ok(Buffer.byteLength(bigCut.text, "utf8") <= 100);
  assert.equal(bigCut.text.includes("\uFFFD"), false);
});

check("keyAcquire 在 rpm=0 时不堆积 hits，在 rpm>0 时记录时间窗", () => {
  const gRuntime = globalThis as unknown as {
    __aiProxyRuntime?: { keys: Map<string, { inflight: number; hits: number[] }> };
  };
  const noRpmKey = {
    id: "k_no_rpm",
    name: "no-rpm",
    key: "sk-no-rpm",
    enabled: true,
    limits: { rpm: 0, concurrency: 0, dailyRequests: 0, dailyTokens: 0, allowedModels: ["*"], expiresAt: null },
  };
  for (let i = 0; i < 5; i++) {
    assert.equal(keyAcquire(noRpmKey), true);
    keyRelease(noRpmKey.id);
  }
  assert.equal(gRuntime.__aiProxyRuntime?.keys.get("k_no_rpm")?.hits.length, 0);

  const withRpmKey = {
    ...noRpmKey,
    id: "k_with_rpm",
    limits: { ...noRpmKey.limits, rpm: 10 },
  };
  assert.equal(keyAcquire(withRpmKey), true);
  keyRelease(withRpmKey.id);
  assert.equal(gRuntime.__aiProxyRuntime?.keys.get("k_with_rpm")?.hits.length, 1);
});

// ---------------------------------------------------------------------------
// 13. 斜率保护 GCRA 匀速节拍与自动排队
// ---------------------------------------------------------------------------

check("GCRA 匀速节拍：首段突发放行、后续节拍限速、跨窗打满不产生整点尖刺", () => {
  resetSlopeState();
  const traffic = {
    enabled: true,
    burstQueueWaitMs: 0,
    burstQueueMaxSize: 0,
    slopeWindowSec: 10,
    slopeMaxGrowthRatio: 0,
    slopeMinBaseline: 10,
    slopeQueueWaitMs: 15_000,
    slopeQueueMaxSize: 50,
  };
  const scope = "test-gcra";
  const w0 = 1_700_000_000_000;
  // 第 0 窗口建立基线 10；第 1 窗口 maxAllowed=10，interval=1000ms，burstCount=ceil(10*0.2)=2
  for (let i = 0; i < 10; i++) {
    assert.equal(checkSlopeLimit(scope, traffic, w0 + i).allowed, true);
  }

  const w1 = w0 + 10_000;
  assert.equal(checkSlopeLimit(scope, traffic, w1).allowed, true);
  assert.equal(checkSlopeLimit(scope, traffic, w1).allowed, true);
  const third = peekSlopeLimit(scope, traffic, w1);
  assert.equal(third.allowed, false);
  if (!third.allowed) {
    assert.equal(third.reason, "pacing");
    assert.equal(third.retryAfterMs, 1000);
  }

  // 每隔 1000ms 放行一次，直到打满 10 次触发窗口硬上限
  for (let k = 2; k < 10; k++) {
    assert.equal(checkSlopeLimit(scope, traffic, w1 + (k - 1) * 1000).allowed, true);
  }
  const capped = peekSlopeLimit(scope, traffic, w1 + 9500);
  assert.equal(capped.allowed, false);
  if (!capped.allowed) {
    assert.equal(capped.reason, "window");
    assert.equal(capped.retryAfterMs, 500);
  }

  // 跨入第 2 窗口（由于上一窗口打满，跨窗整点仅放行 1 次，第 2 次立刻进入节拍等待，避免尖刺）
  const w2 = w1 + 10_000;
  assert.equal(checkSlopeLimit(scope, traffic, w2).allowed, true);
  const w2Second = peekSlopeLimit(scope, traffic, w2);
  assert.equal(w2Second.allowed, false);
  if (!w2Second.allowed) {
    assert.equal(w2Second.reason, "pacing");
    assert.equal(w2Second.retryAfterMs, 1000);
  }
});

check("开启斜率排队时各上游仍独立计算斜率，超限自动切往空闲上游", () => {
  resetSlopeState();
  const traffic = {
    enabled: true,
    burstQueueWaitMs: 0,
    burstQueueMaxSize: 0,
    slopeWindowSec: 60,
    slopeMaxGrowthRatio: 0.5,
    slopeMinBaseline: 10,
    slopeQueueWaitMs: 10_000,
    slopeQueueMaxSize: 50,
  };
  const cfg = mkConfig([up("pacing_a", { priority: 1 }), up("pacing_b", { priority: 50 })], {
    traffic,
    weights: { topK: 1 },
  });
  const w0 = Math.floor(Date.now() / 60_000) * 60_000 - 60_000;
  const w1 = w0 + 60_000;
  for (let i = 0; i < 10; i++) {
    assert.equal(checkSlopeLimit(slopeScope("pacing_a", "m-indep"), traffic, w0 + i).allowed, true);
  }
  // 打穿 pacing_a 的 20% 初始突发（ceil(15*0.2)=3）
  for (let i = 0; i < 3; i++) {
    assert.equal(checkSlopeLimit(slopeScope("pacing_a", "m-indep"), traffic, w1).allowed, true);
  }
  const picked = selectAndAcquire(cfg, "m-indep", "", new Set(), w1);
  assert.equal(picked.up?.id, "pacing_b");
  if (picked.up) releaseUpstream(picked.up.id);
});

await checkAsync("waitForSlopeSlot 支持队列上限与客户端取消立即退出", async () => {
  resetSlopeState();
  const traffic = {
    enabled: true,
    burstQueueWaitMs: 0,
    burstQueueMaxSize: 0,
    slopeWindowSec: 60,
    slopeMaxGrowthRatio: 0.5,
    slopeMinBaseline: 10,
    slopeQueueWaitMs: 2000,
    slopeQueueMaxSize: 1,
  };
  const ac = new AbortController();
  const q1 = waitForSlopeSlot("m-abort", 1000, traffic, ac.signal);
  const q2 = waitForSlopeSlot("m-abort", 1000, traffic); // 超出 maxSize=1 立刻拒绝
  assert.equal(await q2, false);

  ac.abort();
  assert.equal(await q1, false);
  resetSlopeState();
});

await checkAsync("handleProxy 触发斜率时自动匀速排队放行，不直接返回 429", async () => {
  resetSlopeState();
  // 对齐到 2s 窗口前段，留足余量避免跨窗抖动
  const offset = Date.now() % 2000;
  if (offset > 400) {
    await new Promise((r) => setTimeout(r, 2050 - offset));
  }

  const gStore = globalThis as unknown as { __aiProxyStore?: { config: unknown } };
  const storeObj = gStore.__aiProxyStore;
  assert.ok(storeObj);
  const prevConfig = storeObj.config;
  const prevFetch = globalThis.fetch;

  const testCfg = normalizeConfig({
    settings: {
      maxAttempts: 2,
      trace: { enabled: false, maxBodyKb: 128, redactBase64: false },
      traffic: {
        enabled: true,
        burstQueueWaitMs: 1000,
        burstQueueMaxSize: 20,
        slopeWindowSec: 2,
        slopeMaxGrowthRatio: 0.5,
        slopeMinBaseline: 4,
        slopeQueueWaitMs: 5000,
        slopeQueueMaxSize: 10,
      },
    },
    upstreams: [up("slope_q_up", { concurrency: 20 })],
    keys: [{ id: "k_sq", name: "slope-q-test", key: "sk-slope-q", enabled: true }],
  });
  storeObj.config = testCfg;

  try {
    const now = Date.now();
    const w0 = Math.floor(now / 2000) * 2000 - 2000;
    const scope = slopeScope("slope_q_up", "doubao-seed-2.1-lite");
    for (let i = 0; i < 4; i++) {
      assert.equal(checkSlopeLimit(scope, testCfg.settings.traffic, w0 + i).allowed, true);
    }

    const hitTimes: number[] = [];
    globalThis.fetch = (async () => {
      hitTimes.push(Date.now());
      return Response.json({
        id: "resp_sq",
        usage: { prompt_tokens: 5, completion_tokens: 5 },
        choices: [{ message: { role: "assistant", content: "ok" } }],
      });
    }) as unknown as typeof fetch;

    const mkReq = () =>
      new Request("http://localhost/v1/chat/completions", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer sk-slope-q" },
        body: JSON.stringify({ model: "doubao-seed-2.1-lite", messages: [{ role: "user", content: "hi" }] }),
      });

    // 同时打 5 个请求（当前窗口 maxAllowed=6, burst=2, interval≈333ms）→ 全部排队成功返回 200 且耗时被拉开
    const responses = await Promise.all(Array.from({ length: 5 }, () => handleProxy(mkReq(), { path: "/chat/completions" })));
    for (const r of responses) assert.equal(r.status, 200);
    assert.equal(hitTimes.length, 5);
    assert.ok(hitTimes[4] - hitTimes[0] >= 550, `期望被均匀节拍拉开，实际跨度 ${hitTimes[4] - hitTimes[0]}ms`);

    // 队列上限=1 时超额请求仍返回 429
    const tightCfg = normalizeConfig({
      ...testCfg,
      settings: {
        ...testCfg.settings,
        traffic: { ...testCfg.settings.traffic, slopeQueueMaxSize: 1 },
      },
    });
    storeObj.config = tightCfg;
    const tightRes = await Promise.all(Array.from({ length: 4 }, () => handleProxy(mkReq(), { path: "/chat/completions" })));
    assert.ok(tightRes.some((r) => r.status === 429));
  } finally {
    globalThis.fetch = prevFetch;
    storeObj.config = prevConfig;
    resetSlopeState();
  }
});

// ---------------------------------------------------------------------------
// 14. 上游模型映射（modelMap）与 failover 错误码保留
// ---------------------------------------------------------------------------

check("normalizeUpstream 与 upstreamSupportsModel/resolveUpstreamModel 校验", () => {
  const cfg = normalizeConfig({
    upstreams: [
      up("m_plain"),
      up("m_mapped", {
        models: ["doubao-seed-2-1-lite-260915"],
        modelMap: { " doubao-seed-2.1-lite ": " doubao-seed-2-1-lite-260915 ", "empty": "  " },
      }),
    ],
  });
  assert.deepEqual(cfg.upstreams[0].modelMap, {});
  assert.deepEqual(cfg.upstreams[1].modelMap, { "doubao-seed-2.1-lite": "doubao-seed-2-1-lite-260915" });
  assert.equal(upstreamSupportsModel(cfg.upstreams[1], "doubao-seed-2.1-lite"), true);
  assert.equal(upstreamSupportsModel(cfg.upstreams[1], "doubao-seed-2-1-lite-260915"), true);
  assert.equal(upstreamSupportsModel(cfg.upstreams[1], "unknown"), false);
  assert.equal(resolveUpstreamModel(cfg.upstreams[1], "doubao-seed-2.1-lite"), "doubao-seed-2-1-lite-260915");
  assert.equal(resolveUpstreamModel(cfg.upstreams[1], "other"), "other");
});

check("rewriteModelInBody 仅替换顶层 model 字段且与 injectServiceTier 兼容", () => {
  const input = JSON.stringify({
    messages: [{ role: "user", content: 'nested "model":"should-stay" text' }],
    model: "doubao-seed-2.1-lite",
    temperature: 0.2,
  });
  const rewritten = rewriteModelInBody(input, "doubao-seed-2-1-lite-260915");
  const parsed = JSON.parse(rewritten) as { model: string; messages: { content: string }[]; temperature: number };
  assert.equal(parsed.model, "doubao-seed-2-1-lite-260915");
  assert.equal(parsed.messages[0].content, 'nested "model":"should-stay" text');
  assert.equal(parsed.temperature, 0.2);

  const withFlex = JSON.parse(injectServiceTier(rewritten, "flex")) as { model: string; service_tier: string };
  assert.equal(withFlex.model, "doubao-seed-2-1-lite-260915");
  assert.equal(withFlex.service_tier, "flex");
});

await checkAsync("handleProxy 套餐 429 后经 modelMap 切到按量付费，且无备用时不覆盖错误码", async () => {
  const gStore = globalThis as unknown as { __aiProxyStore?: { config: unknown } };
  const storeObj = gStore.__aiProxyStore;
  assert.ok(storeObj);
  const prevConfig = storeObj.config;
  const prevFetch = globalThis.fetch;

  const mkCfg = (withMapping: boolean) =>
    normalizeConfig({
      settings: {
        maxAttempts: 3,
        trace: { enabled: false, maxBodyKb: 128, redactBase64: false },
        traffic: { enabled: false },
        weights: { priority: 100, load: 0, quota: 0, errorRate: 0, topK: 1 },
      },
      upstreams: [
        up(withMapping ? "map_plan" : "nomodel_plan", {
          priority: 10,
          models: ["doubao-seed-2.1-lite"],
        }),
        up(withMapping ? "map_payg" : "nomodel_other", {
          priority: 100,
          models: ["doubao-seed-2-1-lite-260915"],
          ...(withMapping ? { modelMap: { "doubao-seed-2.1-lite": "doubao-seed-2-1-lite-260915" } } : {}),
        }),
      ],
      keys: [{ id: "k_map", name: "map-test", key: "sk-map-test", enabled: true }],
    });

  try {
    const seen: { url: string; model: string }[] = [];
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const body = JSON.parse(String(init?.body ?? "{}")) as { model?: string };
      seen.push({ url, model: body.model ?? "" });
      if (seen.length === 1) {
        return new Response('{"error":{"message":"plan 429 rate limited"}}', { status: 429 });
      }
      return Response.json({
        id: "resp_mapped",
        usage: { prompt_tokens: 10, completion_tokens: 5 },
        choices: [{ message: { role: "assistant", content: "ok" } }],
      });
    }) as unknown as typeof fetch;

    const mkReq = (modelName = "doubao-seed-2.1-lite") =>
      new Request("http://localhost/v1/chat/completions", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer sk-map-test" },
        body: JSON.stringify({ model: modelName, messages: [{ role: "user", content: "hi" }] }),
      });

    // 1. 主上游 429 → 故障转移到配置了 modelMap 的按量付费上游并改写 model
    storeObj.config = mkCfg(true);
    seen.length = 0;
    const okRes = await handleProxy(mkReq(), { path: "/chat/completions" });
    assert.equal(okRes.status, 200);
    assert.equal(okRes.headers.get("x-ai-proxy-upstream"), "map_payg");
    assert.equal(okRes.headers.get("x-ai-proxy-upstream-model"), "doubao-seed-2-1-lite-260915");
    assert.equal(seen.length, 2);
    assert.equal(seen[0].model, "doubao-seed-2.1-lite");
    assert.equal(seen[1].model, "doubao-seed-2-1-lite-260915");

    // 2. 主上游 429 且无备用匹配上游 → 保留 429 错误码而非覆盖为 503「没有上游提供该模型」
    storeObj.config = mkCfg(false);
    seen.length = 0;
    const errRes = await handleProxy(mkReq(), { path: "/chat/completions" });
    assert.equal(errRes.status, 429);
    const errJson = (await errRes.json()) as { error?: { message?: string } };
    assert.match(errJson.error?.message ?? "", /plan 429 rate limited/);

    // 3. 首次选号就没有任何上游支持该模型 → 仍返回「没有上游提供该模型」
    const noModelRes = await handleProxy(mkReq("non-existent-model"), { path: "/chat/completions" });
    assert.equal(noModelRes.status, 502);
    const noModelJson = (await noModelRes.json()) as { error?: { message?: string } };
    assert.match(noModelJson.error?.message ?? "", /没有上游提供该模型/);
  } finally {
    globalThis.fetch = prevFetch;
    storeObj.config = prevConfig;
  }
});

await checkAsync("客户端取消请求不计入上游失败，也不触发上游冷却", async () => {
  const gStore = globalThis as unknown as { __aiProxyStore?: { config: unknown } };
  const storeObj = gStore.__aiProxyStore;
  assert.ok(storeObj);
  const prevConfig = storeObj.config;
  const prevFetch = globalThis.fetch;

  const upId = "abort_safe_up";
  const testCfg = normalizeConfig({
    settings: {
      maxAttempts: 3,
      trace: { enabled: false, maxBodyKb: 128, redactBase64: false },
      traffic: { enabled: false },
    },
    upstreams: [up(upId, { flexEnabled: false, concurrency: 20 })],
    keys: [{ id: "k_abort", name: "abort-test", key: "sk-abort-test", enabled: true }],
  });
  storeObj.config = testCfg;

  try {
    globalThis.fetch = ((_input: string | URL | Request, init?: RequestInit) => {
      if (init?.signal?.aborted) {
        return Promise.reject(new DOMException("Aborted", "AbortError"));
      }
      return new Promise<Response>((resolve, reject) => {
        const onAbort = () => reject(new DOMException("Aborted", "AbortError"));
        if (init?.signal) {
          init.signal.addEventListener("abort", onAbort, { once: true });
        }
        setTimeout(() => {
          init?.signal?.removeEventListener("abort", onAbort);
          resolve(
            Response.json({
              id: "resp_ok",
              usage: { prompt_tokens: 5, completion_tokens: 5 },
              choices: [{ message: { role: "assistant", content: "ok" } }],
            }),
          );
        }, 30);
      });
    }) as unknown as typeof fetch;

    const controllers = Array.from({ length: 10 }, () => new AbortController());
    const abortedPromises = controllers.map((ac) =>
      handleProxy(
        new Request("http://localhost/v1/chat/completions", {
          method: "POST",
          headers: { "content-type": "application/json", authorization: "Bearer sk-abort-test" },
          body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }] }),
          signal: ac.signal,
        }),
        { path: "/chat/completions" },
      ),
    );
    await new Promise((r) => setTimeout(r, 5));
    for (const ac of controllers) ac.abort();
    const abortedRes = await Promise.all(abortedPromises);
    for (const r of abortedRes) assert.equal(r.status, 502);

    const st = upState(upId);
    assert.equal(st.failTotal, 0);
    assert.equal(st.consecutiveFails, 0);
    assert.equal(st.cooldownUntil, 0);
    assert.equal(st.inflight, 0);

    // 紧接着发起正常请求，仍能立刻命中同一上游返回 200
    const okRes = await handleProxy(
      new Request("http://localhost/v1/chat/completions", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer sk-abort-test" },
        body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }] }),
      }),
      { path: "/chat/completions" },
    );
    assert.equal(okRes.status, 200);
    assert.equal(okRes.headers.get("x-ai-proxy-upstream"), upId);
  } finally {
    globalThis.fetch = prevFetch;
    storeObj.config = prevConfig;
  }
});

// ---------------------------------------------------------------------------
// 15. 请求日志筛选、排序与跨天 JSONL 查询
// ---------------------------------------------------------------------------

check("matchesLogFilter 覆盖时间段、状态分类、模糊模型、关键词、流式、重试、正文与耗时", () => {
  const base = {
    id: "log_abc123",
    ts: 1_796_010_000_000,
    keyId: "k1",
    upId: "u1",
    model: "doubao-seed-2-1-lite-260915",
    status: 429,
    stream: true,
    pt: 120,
    ct: 0,
    ttftMs: 800,
    ms: 3500,
    retries: 2,
    err: "Rate limit exceeded on upstream",
    hasBody: true,
  };

  assert.equal(matchesLogFilter(base, { from: base.ts, to: base.ts }), true);
  assert.equal(matchesLogFilter(base, { from: base.ts + 1 }), false);
  assert.equal(matchesLogFilter(base, { to: base.ts - 1 }), false);

  assert.equal(matchesLogFilter(base, { status: "error" }), true);
  assert.equal(matchesLogFilter(base, { status: "429" }), true);
  assert.equal(matchesLogFilter(base, { status: "4xx" }), true);
  assert.equal(matchesLogFilter(base, { status: "5xx" }), false);
  assert.equal(matchesLogFilter(base, { status: "ok" }), false);

  assert.equal(matchesLogFilter(base, { model: "SEED-2-1" }), true);
  assert.equal(matchesLogFilter(base, { model: "gpt-4" }), false);

  assert.equal(matchesLogFilter(base, { q: "rate limit" }), true);
  assert.equal(matchesLogFilter(base, { q: "abc123" }), true);
  assert.equal(matchesLogFilter(base, { q: "not-found" }), false);

  assert.equal(matchesLogFilter(base, { stream: "true", retried: "yes", hasBody: "true", minMs: 3000 }), true);
  assert.equal(matchesLogFilter(base, { stream: "false" }), false);
  assert.equal(matchesLogFilter(base, { retried: "no" }), false);
  assert.equal(matchesLogFilter(base, { hasBody: "false" }), false);
  assert.equal(matchesLogFilter(base, { minMs: 4000 }), false);
});

check("compareLogRows 按字段排序且 cost 为 null 时始终排在末尾", () => {
  const rows = [
    { id: "1", ts: 100, keyId: "k", upId: "u", model: "b-model", status: 200, stream: false, pt: 10, ct: 5, ttftMs: 100, ms: 300, retries: 0, err: null, cost: 0.01 },
    { id: "2", ts: 200, keyId: "k", upId: "u", model: "a-model", status: 502, stream: true, pt: 50, ct: 20, ttftMs: 500, ms: 1200, retries: 2, err: "bad", cost: null },
    { id: "3", ts: 300, keyId: "k", upId: "u", model: "c-model", status: 200, stream: false, pt: 30, ct: 40, ttftMs: 200, ms: 800, retries: 1, err: null, cost: 0.05 },
  ];

  const byMsDesc = [...rows].sort((a, b) => compareLogRows(a, b, "ms", "desc"));
  assert.deepEqual(byMsDesc.map((r) => r.id), ["2", "3", "1"]);

  const byModelAsc = [...rows].sort((a, b) => compareLogRows(a, b, "model", "asc"));
  assert.deepEqual(byModelAsc.map((r) => r.id), ["2", "1", "3"]);

  const byCostAsc = [...rows].sort((a, b) => compareLogRows(a, b, "cost", "asc"));
  assert.deepEqual(byCostAsc.map((r) => r.id), ["1", "3", "2"]);

  const byCostDesc = [...rows].sort((a, b) => compareLogRows(a, b, "cost", "desc"));
  assert.deepEqual(byCostDesc.map((r) => r.id), ["3", "1", "2"]);
});

await checkAsync("readLogs 支持跨天时间段筛选、按列排序与分页", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "ai-proxy-logs-"));
  try {
    const day1 = new Date(2026, 10, 28, 10, 0, 0).getTime();
    const day2 = new Date(2026, 10, 29, 14, 30, 0).getTime();
    const day3 = new Date(2026, 10, 30, 18, 0, 0).getTime();

    await fs.writeFile(
      path.join(tmpDir, "2026-11-28.jsonl"),
      JSON.stringify({ id: "l1", ts: day1, keyId: "k1", upId: "u1", model: "glm-5.3", status: 200, stream: false, pt: 100, ct: 20, ttftMs: 120, ms: 900, retries: 0, err: null }) + "\n",
      "utf8",
    );
    await fs.writeFile(
      path.join(tmpDir, "2026-11-29.jsonl"),
      [
        JSON.stringify({ id: "l2", ts: day2, keyId: "k1", upId: "u1", model: "doubao-seed-2.1", status: 429, stream: true, pt: 200, ct: 0, ttftMs: 50, ms: 400, retries: 1, err: "429 too fast" }),
        JSON.stringify({ id: "l3", ts: day2 + 60_000, keyId: "k2", upId: "u2", model: "doubao-seed-2.1", status: 200, stream: true, pt: 500, ct: 300, ttftMs: 300, ms: 2500, retries: 0, err: null }),
      ].join("\n") + "\n",
      "utf8",
    );
    await fs.writeFile(
      path.join(tmpDir, "2026-11-30.jsonl"),
      JSON.stringify({ id: "l4", ts: day3, keyId: "k1", upId: "u1", model: "glm-5.3", status: 502, stream: false, pt: 50, ct: 0, ttftMs: 0, ms: 1500, retries: 2, err: "bad gateway" }) + "\n",
      "utf8",
    );

    const rangeRes = await readLogs({ filter: { from: day1, to: day2 + 60_000 }, sortBy: "ms", sortDir: "desc" }, tmpDir);
    assert.deepEqual(rangeRes.map((r) => r.id), ["l3", "l1", "l2"]);

    const page2 = await readLogs({ limit: 1, offset: 1, sortBy: "pt", sortDir: "desc" }, tmpDir);
    assert.deepEqual(page2.map((r) => r.id), ["l2"]);

    const errors = await readLogs({ filter: { status: "error", retried: "yes" } }, tmpDir);
    assert.deepEqual(errors.map((r) => r.id), ["l4", "l2"]);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 16. 严格优先级分层与粘性会话防锁死低优兜底上游
// ---------------------------------------------------------------------------

check("严格优先级分层：高优档位可用时不抽中低优兜底，全部不可用才降级", () => {
  const cfg = mkConfig(
    [
      up("tier_plan_a", {
        priority: 50,
        quota: { provider: "volcengine-afp", accessKey: "a", secretKey: "b", minRemainingPct: 5 },
      }),
      up("tier_plan_b", {
        priority: 50,
        quota: { provider: "volcengine-afp", accessKey: "a", secretKey: "b", minRemainingPct: 5 },
      }),
      up("tier_payg", { priority: 100, quota: null }),
    ],
    {
      weights: { priority: 1, load: 0.1, quota: 1.5, errorRate: 0.8, topK: 3 },
      traffic: { enabled: false },
    },
  );
  upState("tier_plan_a").quota = { remainingPct: 60, windows: {}, fetchedAt: Date.now() };
  upState("tier_plan_b").quota = { remainingPct: 70, windows: {}, fetchedAt: Date.now() };

  let paygHits = 0;
  for (let i = 0; i < 100; i++) {
    const picked = selectAndAcquire(cfg, "m", "");
    assert.ok(picked.up);
    if (picked.up!.id === "tier_payg") paygHits += 1;
    releaseUpstream(picked.up!.id);
  }
  assert.equal(paygHits, 0);

  // 两个高优套餐全部进入冷却后，立刻降级到 tier_payg
  markCooldown("tier_plan_a", 60_000, "429");
  markCooldown("tier_plan_b", 60_000, "429");
  const fallback = selectAndAcquire(cfg, "m", "");
  assert.equal(fallback.up?.id, "tier_payg");
  if (fallback.up) releaseUpstream(fallback.up.id);

  clearCooldown("tier_plan_a");
  clearCooldown("tier_plan_b");
});

check("粘性会话不锁死低优先级兜底上游：高优恢复后立即切回高优", () => {
  const cfg = mkConfig(
    [up("st_plan", { priority: 50 }), up("st_payg", { priority: 100 })],
    { stickyTtlMin: 30, weights: { topK: 3 }, traffic: { enabled: false } },
  );
  const hash = "sess-tier";

  markCooldown("st_plan", 60_000, "429");
  const fellBack = selectAndAcquire(cfg, "m", hash);
  assert.equal(fellBack.up?.id, "st_payg");
  if (fellBack.up) releaseUpstream(fellBack.up.id);

  // 高优恢复后，同一会话立即切回 st_plan，而不是继续粘在 st_payg
  clearCooldown("st_plan");
  const recovered = selectAndAcquire(cfg, "m", hash);
  assert.equal(recovered.up?.id, "st_plan");
  if (recovered.up) {
    assert.equal(recovered.stickyHit, false);
    releaseUpstream(recovered.up.id);
  }
});

// ---------------------------------------------------------------------------
// 17. 请求头剥离、本地 fetch 错误防雪崩与额度/冷却原因区分
// ---------------------------------------------------------------------------

check("buildRequestHeaders 剥离 expect 与 proxy-connection 等 hop-by-hop 头", () => {
  const req = new Request("http://localhost/v1/chat/completions", {
    method: "POST",
    headers: {
      expect: "100-continue",
      "proxy-connection": "keep-alive",
      "content-type": "application/json",
      "x-custom": "1",
      authorization: "Bearer sk-old",
    },
    body: "{}",
  });
  const targetUp = normalizeConfig({ upstreams: [up("hdr_up", { apiKey: "sk-upstream-secret" })] }).upstreams[0];
  const out = buildRequestHeaders(req, targetUp);
  assert.equal(out.has("expect"), false);
  assert.equal(out.has("proxy-connection"), false);
  assert.equal(out.get("content-type"), "application/json");
  assert.equal(out.get("x-custom"), "1");
  assert.equal(out.get("authorization"), "Bearer sk-upstream-secret");
});

check("formatFetchError 与 isLocalFetchError 区分本地不支持错误与真实网络故障", () => {
  const localErr = new TypeError("fetch failed", {
    cause: Object.assign(new Error("expect header not supported"), {
      name: "NotSupportedError",
      code: "UND_ERR_NOT_SUPPORTED",
    }),
  });
  assert.equal(isLocalFetchError(localErr), true);
  const localMsg = formatFetchError(localErr);
  assert.match(localMsg, /UND_ERR_NOT_SUPPORTED/);
  assert.match(localMsg, /expect header not supported/);

  const netErr = new TypeError("fetch failed", {
    cause: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }),
  });
  assert.equal(isLocalFetchError(netErr), false);
  const netMsg = formatFetchError(netErr);
  assert.match(netMsg, /ECONNRESET/);
});

await checkAsync("handleProxy 本地 fetch 校验错误不触发上游冷却雪崩", async () => {
  const prevFetch = globalThis.fetch;
  const gStore = globalThis as unknown as { __aiProxyStore?: { config: unknown } };
  const storeObj = gStore.__aiProxyStore;
  assert.ok(storeObj);
  const prevConfig = storeObj.config;
  const upId = `local_err_${Date.now()}`;
  const testCfg = normalizeConfig({
    settings: {
      maxAttempts: 3,
      trace: { enabled: false, maxBodyKb: 128, redactBase64: false },
      traffic: { enabled: false },
      flex: { enabled: false },
    },
    upstreams: [up(upId, { flexEnabled: false }), up(`${upId}_b`, { flexEnabled: false })],
    keys: [{ id: "k_local_err", name: "local-err-test", key: "sk-local-err-test", enabled: true }],
  });
  storeObj.config = testCfg;

  let fetchCalls = 0;
  try {
    globalThis.fetch = (() => {
      fetchCalls += 1;
      return Promise.reject(
        new TypeError("fetch failed", {
          cause: Object.assign(new Error("expect header not supported"), {
            name: "NotSupportedError",
            code: "UND_ERR_NOT_SUPPORTED",
          }),
        }),
      );
    }) as unknown as typeof fetch;

    const res = await handleProxy(
      new Request("http://localhost/v1/chat/completions", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer sk-local-err-test" },
        body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }] }),
      }),
      { path: "/chat/completions" },
    );
    assert.equal(res.status, 400);
    assert.equal(fetchCalls, 1);

    const st = upState(upId);
    assert.equal(st.failTotal, 0);
    assert.equal(st.consecutiveFails, 0);
    assert.equal(st.cooldownUntil, 0);
    assert.equal(st.inflight, 0);
  } finally {
    globalThis.fetch = prevFetch;
    storeObj.config = prevConfig;
  }
});

check("selectAndAcquire 仅在所有匹配上游额度见底时返回 quota_exhausted，否则返回 all_cooling", () => {
  const uQuota = up("q_empty", {
    priority: 50,
    quota: { provider: "volcengine-afp", accessKey: "a", secretKey: "b", minRemainingPct: 5 },
  });
  const uCooling = up("q_cooling", { priority: 100, quota: null });
  const cfgMixed = mkConfig([uQuota, uCooling], { traffic: { enabled: false } });

  upState("q_empty").quota = { remainingPct: 0, windows: {}, fetchedAt: Date.now() };
  markCooldown("q_cooling", 60_000, "429");
  try {
    const mixedRes = selectAndAcquire(cfgMixed, "m", "");
    assert.equal(mixedRes.up, null);
    assert.equal(mixedRes.reason, "all_cooling");

    const cfgOnlyQuota = mkConfig([uQuota], { traffic: { enabled: false } });
    const quotaRes = selectAndAcquire(cfgOnlyQuota, "m", "");
    assert.equal(quotaRes.up, null);
    assert.equal(quotaRes.reason, "quota_exhausted");
  } finally {
    clearCooldown("q_cooling");
  }
});

// ---------------------------------------------------------------------------
// 18. 火山方舟 System One API（beta）支持
// ---------------------------------------------------------------------------

check("resolveSystemOneUrl 正确映射各类上游 baseUrl", () => {
  assert.equal(
    resolveSystemOneUrl("https://ark.cn-beijing.volces.com/api/v3"),
    "https://ark.cn-beijing.volces.com/api/v1/systemone",
  );
  assert.equal(
    resolveSystemOneUrl("https://ark.cn-beijing.volces.com/api/v3/"),
    "https://ark.cn-beijing.volces.com/api/v1/systemone",
  );
  assert.equal(
    resolveSystemOneUrl("https://ark.cn-beijing.volces.com/api/v1"),
    "https://ark.cn-beijing.volces.com/api/v1/systemone",
  );
  assert.equal(
    resolveSystemOneUrl("https://ark.cn-beijing.volces.com/api/v1/systemone"),
    "https://ark.cn-beijing.volces.com/api/v1/systemone",
  );
  assert.equal(
    resolveSystemOneUrl("http://127.0.0.1:8787/v1"),
    "http://127.0.0.1:8787/v1/systemone",
  );
  assert.equal(
    resolveSystemOneUrl("https://ark.cn-beijing.volces.com/api/plan/v3"),
    "https://ark.cn-beijing.volces.com/api/plan/v1/systemone",
  );
});

check("buildRequestHeaders 支持 defaultHeaders 且不覆盖客户端显式传入值", () => {
  const targetUp = normalizeConfig({ upstreams: [up("sys_hdr_up", { apiKey: "sk-up" })] }).upstreams[0];
  const reqDefault = new Request("http://localhost/v1/systemone", {
    method: "POST",
    headers: { authorization: "Bearer sk-client" },
    body: "{}",
  });
  const outDefault = buildRequestHeaders(reqDefault, targetUp, {
    "ark-beta-systemone-api": "true",
    "content-type": "application/json",
  });
  assert.equal(outDefault.get("ark-beta-systemone-api"), "true");
  assert.equal(outDefault.get("content-type"), "application/json");
  assert.equal(outDefault.get("authorization"), "Bearer sk-up");

  const reqExplicit = new Request("http://localhost/v1/systemone", {
    method: "POST",
    headers: { "ark-beta-systemone-api": "false", "content-type": "application/json" },
    body: "{}",
  });
  const outExplicit = buildRequestHeaders(reqExplicit, targetUp, {
    "ark-beta-systemone-api": "true",
    "content-type": "application/json",
  });
  assert.equal(outExplicit.get("ark-beta-systemone-api"), "false");
});

check("usageFromJsonBody 解析 System One 的 input_tokens / output_tokens / cached_tokens", () => {
  const basic = usageFromJsonBody(
    JSON.stringify({
      answers: { refund_requested_v1: { type: "noul", noul: 0.96 } },
      usage: { input_tokens: 76, output_tokens: 0 },
    }),
  );
  assert.deepEqual(basic, { pt: 76, ct: 0, exact: true });

  const cached = usageFromJsonBody(
    JSON.stringify({
      answers: { routing_team_v1: { type: "choice", choice: "质量", confidence: 0.95 } },
      usage: { input_tokens: 1200, output_tokens: 0, input_tokens_details: { cached_tokens: 800 } },
    }),
  );
  assert.deepEqual(cached, { pt: 1200, ct: 0, cachedPt: 800, exact: true });
});

await checkAsync("handleSystemOneProxy 自动映射 URL、补齐 beta 头、重写模型、禁用 Flex/流式并支持换号", async () => {
  const prevFetch = globalThis.fetch;
  const gStore = globalThis as unknown as { __aiProxyStore?: { config: unknown } };
  const storeObj = gStore.__aiProxyStore;
  assert.ok(storeObj);
  const prevConfig = storeObj.config;

  const ts = Date.now();
  const up1Id = `sys_up1_${ts}`;
  const up2Id = `sys_up2_${ts}`;
  const testCfg = normalizeConfig({
    settings: {
      maxAttempts: 3,
      trace: { enabled: false, maxBodyKb: 128, redactBase64: false },
      traffic: { enabled: false },
      flex: { enabled: true, startTime: "00:00", endTime: "00:00", maxWaitTimeoutMs: 60_000, fallbackToDefault: true },
    },
    upstreams: [
      up(up1Id, {
        baseUrl: "https://ark.cn-beijing.volces.com/api/v3",
        apiKey: "sk-sys-1",
        priority: 10,
        flexEnabled: true,
        modelMap: { "doubao-seed-2.1-lite": "doubao-seed-2-1-lite-260915" },
      }),
      up(up2Id, {
        baseUrl: "https://ark.cn-beijing.volces.com/api/v1",
        apiKey: "sk-sys-2",
        priority: 20,
        flexEnabled: true,
        modelMap: { "doubao-seed-2.1-lite": "doubao-seed-2-1-lite-260915" },
      }),
    ],
    keys: [{ id: "k_sys_test", name: "sys-test", key: "sk-sys-test", enabled: true }],
  });
  storeObj.config = testCfg;

  const calls: { url: string; betaHeader: string | null; body: Record<string, unknown> }[] = [];
  try {
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      const bodyObj = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      calls.push({
        url: String(input),
        betaHeader: headers.get("ark-beta-systemone-api"),
        body: bodyObj,
      });
      if (calls.length === 1) {
        return Response.json({ error: { message: "rate limited" } }, { status: 429, headers: { "retry-after": "1" } });
      }
      return Response.json({
        answers: { refund_requested_v1: { type: "noul", noul: 0.96 } },
        usage: { input_tokens: 76, output_tokens: 0 },
      });
    }) as unknown as typeof fetch;

    const reqPayload = {
      model: "doubao-seed-2.1-lite",
      stream: true,
      state: { ticket_id: "ticket-001", customer_message: "杯子有裂纹，申请退款" },
      questions: {
        refund_requested_v1: {
          type: "noul",
          instructions: "判断客户是否明确提出了退款诉求。",
        },
      },
    };
    const res = await handleSystemOneProxy(
      new Request("http://localhost/api/v1/systemone", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer sk-sys-test" },
        body: JSON.stringify(reqPayload),
      }),
    );
    assert.equal(res.status, 200);
    const json = (await res.json()) as { answers?: Record<string, unknown>; usage?: Record<string, unknown> };
    assert.equal((json.answers?.refund_requested_v1 as { noul?: number })?.noul, 0.96);
    assert.equal(json.usage?.input_tokens, 76);

    assert.equal(calls.length, 2);
    assert.equal(calls[0].url, "https://ark.cn-beijing.volces.com/api/v1/systemone");
    assert.equal(calls[1].url, "https://ark.cn-beijing.volces.com/api/v1/systemone");
    assert.equal(calls[0].betaHeader, "true");
    assert.equal(calls[1].betaHeader, "true");
    for (const c of calls) {
      assert.equal(c.body.model, "doubao-seed-2-1-lite-260915");
      assert.equal(c.body.service_tier, undefined);
      assert.deepEqual(c.body.state, reqPayload.state);
      assert.deepEqual(c.body.questions, reqPayload.questions);
    }
  } finally {
    globalThis.fetch = prevFetch;
    storeObj.config = prevConfig;
    clearCooldown(up1Id);
    clearCooldown(up2Id);
  }
});

check("authHint 对 /api/v1 与 /api/v1/systemone 错用 ark- key 给出提示", () => {
  assert.match(authHint("https://ark.cn-beijing.volces.com/api/v1", "ark-d6abcdef", 401), /套餐 key 在这里无效/);
  assert.match(
    authHint("https://ark.cn-beijing.volces.com/api/v1/systemone", "ark-d6abcdef", 401),
    /套餐 key 在这里无效/,
  );
});

check("isPayAsYouGoUpstream 准确区分按量付费与套餐上游", () => {
  assert.equal(
    isPayAsYouGoUpstream({ quota: null, baseUrl: "https://ark.cn-beijing.volces.com/api/v3", apiKey: "sk-123" }),
    true,
  );
  assert.equal(
    isPayAsYouGoUpstream({
      quota: { provider: "volcengine-afp", region: "cn-beijing", accessKey: "a", secretKey: "b", minRemainingPct: 5 },
      baseUrl: "https://ark.cn-beijing.volces.com/api/v3",
      apiKey: "sk-123",
    }),
    false,
  );
  assert.equal(
    isPayAsYouGoUpstream({ quota: null, baseUrl: "https://ark.cn-beijing.volces.com/api/plan/v3", apiKey: "sk-123" }),
    false,
  );
  assert.equal(
    isPayAsYouGoUpstream({ quota: null, baseUrl: "https://ark.cn-beijing.volces.com/api/coding/v3", apiKey: "sk-123" }),
    false,
  );
  assert.equal(
    isPayAsYouGoUpstream({ quota: null, baseUrl: "https://ark.cn-beijing.volces.com/api/v3", apiKey: "ark-123" }),
    false,
  );
});

await checkAsync("handleSystemOneProxy 仅调度按量付费上游，跳过高优先级套餐上游并在无按量付费上游时拒绝", async () => {
  const prevFetch = globalThis.fetch;
  const gStore = globalThis as unknown as { __aiProxyStore?: { config: unknown } };
  const storeObj = gStore.__aiProxyStore;
  assert.ok(storeObj);
  const prevConfig = storeObj.config;

  const ts = Date.now();
  const planId = `sys_plan_${ts}`;
  const paygId = `sys_payg_${ts}`;
  const calls: string[] = [];

  try {
    globalThis.fetch = (async (input: string | URL | Request) => {
      calls.push(String(input));
      return Response.json({
        answers: { q1: { type: "noul", noul: 0.8 } },
        usage: { input_tokens: 10, output_tokens: 0 },
      });
    }) as unknown as typeof fetch;

    // 1. 高优套餐上游 + 低优按量付费上游：直接命中按量付费上游
    storeObj.config = normalizeConfig({
      settings: {
        maxAttempts: 3,
        trace: { enabled: false, maxBodyKb: 128, redactBase64: false },
        traffic: { enabled: false },
        flex: { enabled: false },
      },
      upstreams: [
        up(planId, {
          baseUrl: "https://ark.cn-beijing.volces.com/api/plan/v3",
          apiKey: "ark-plan-secret",
          priority: 10,
          quota: { provider: "volcengine-afp", accessKey: "a", secretKey: "b", minRemainingPct: 5 },
        }),
        up(paygId, {
          baseUrl: "https://payg.example.com/api/v3",
          apiKey: "sk-payg-secret",
          priority: 100,
        }),
      ],
      keys: [{ id: "k_sys_payg", name: "sys-payg", key: "sk-sys-payg", enabled: true }],
    });

    const okRes = await handleSystemOneProxy(
      new Request("http://localhost/v1/systemone", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer sk-sys-payg" },
        body: JSON.stringify({ model: "m", state: "hi", questions: { q1: { type: "noul" } } }),
      }),
    );
    assert.equal(okRes.status, 200);
    assert.equal(okRes.headers.get("x-ai-proxy-upstream"), paygId);
    assert.deepEqual(calls, ["https://payg.example.com/api/v1/systemone"]);

    // 2. 仅存在套餐上游时，不请求上游直接返回错误提示
    calls.length = 0;
    storeObj.config = normalizeConfig({
      settings: {
        maxAttempts: 3,
        trace: { enabled: false, maxBodyKb: 128, redactBase64: false },
        traffic: { enabled: false },
        flex: { enabled: false },
      },
      upstreams: [
        up(planId, {
          baseUrl: "https://ark.cn-beijing.volces.com/api/plan/v3",
          apiKey: "ark-plan-secret",
          priority: 10,
        }),
      ],
      keys: [{ id: "k_sys_payg", name: "sys-payg", key: "sk-sys-payg", enabled: true }],
    });

    const rejectRes = await handleSystemOneProxy(
      new Request("http://localhost/v1/systemone", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer sk-sys-payg" },
        body: JSON.stringify({ model: "m", state: "hi", questions: { q1: { type: "noul" } } }),
      }),
    );
    assert.equal(rejectRes.status, 502);
    const errJson = (await rejectRes.json()) as { error?: { message?: string } };
    assert.match(errJson.error?.message ?? "", /按量付费/);
    assert.equal(calls.length, 0);
  } finally {
    globalThis.fetch = prevFetch;
    storeObj.config = prevConfig;
    clearCooldown(planId);
    clearCooldown(paygId);
  }
});

// ---------------------------------------------------------------------------
// 19. OpenRouter 上游与决策模型（Decisions API）支持
// ---------------------------------------------------------------------------

check("OpenRouter URL 识别、v1 归一化与 Decisions 端点映射", () => {
  assert.equal(isOpenRouterBaseUrl("https://openrouter.ai/api/v1"), true);
  assert.equal(isOpenRouterBaseUrl("https://openrouter.ai/api/alpha/decisions"), true);
  assert.equal(isOpenRouterBaseUrl("http://127.0.0.1:8787/api/alpha/decisions"), true);
  assert.equal(isOpenRouterBaseUrl("https://ark.cn-beijing.volces.com/api/v3"), false);

  assert.equal(isDecisionsOnlyBaseUrl("https://openrouter.ai/api/alpha/decisions"), true);
  assert.equal(isDecisionsOnlyBaseUrl("https://ark.cn-beijing.volces.com/api/v1/systemone"), true);
  assert.equal(isDecisionsOnlyBaseUrl("https://openrouter.ai/api/v1"), false);

  assert.equal(openRouterApiV1Base("https://openrouter.ai/api/alpha/decisions"), "https://openrouter.ai/api/v1");
  assert.equal(openRouterApiV1Base("https://openrouter.ai/api/v1"), "https://openrouter.ai/api/v1");
  assert.equal(openRouterApiV1Base("https://openrouter.ai"), "https://openrouter.ai/api/v1");

  assert.equal(resolveSystemOneUrl("https://openrouter.ai/api/v1"), "https://openrouter.ai/api/alpha/decisions");
  assert.equal(resolveSystemOneUrl("https://openrouter.ai"), "https://openrouter.ai/api/alpha/decisions");
  assert.equal(
    resolveSystemOneUrl("https://openrouter.ai/api/alpha/decisions"),
    "https://openrouter.ai/api/alpha/decisions",
  );
});

check("buildRequestHeaders 对 OpenRouter 剥离 ark-beta-systemone-api 并补齐 x-title", () => {
  const orUp = normalizeConfig({
    upstreams: [up("or_hdr", { baseUrl: "https://openrouter.ai/api/v1", apiKey: "sk-or-v1-abc" })],
  }).upstreams[0];

  const req1 = new Request("http://localhost/api/alpha/decisions", {
    method: "POST",
    headers: { "ark-beta-systemone-api": "true", authorization: "Bearer sk-client" },
    body: "{}",
  });
  const out1 = buildRequestHeaders(
    req1,
    orUp,
    { "content-type": "application/json", "x-title": "ai-proxy" },
    ["ark-beta-systemone-api"],
  );
  assert.equal(out1.has("ark-beta-systemone-api"), false);
  assert.equal(out1.get("x-title"), "ai-proxy");
  assert.equal(out1.get("authorization"), "Bearer sk-or-v1-abc");

  const req2 = new Request("http://localhost/api/alpha/decisions", {
    method: "POST",
    headers: { "X-Title": "JEV Result Judge", "ark-beta-systemone-api": "true" },
    body: "{}",
  });
  const out2 = buildRequestHeaders(
    req2,
    orUp,
    { "content-type": "application/json", "x-title": "ai-proxy" },
    ["ark-beta-systemone-api"],
  );
  assert.equal(out2.get("x-title"), "JEV Result Judge");
  assert.equal(out2.has("ark-beta-systemone-api"), false);
});

await checkAsync("handleSystemOneProxy 转发到 OpenRouter Decisions、透传多模态、禁用 Flex 并支持 402 换号", async () => {
  const prevFetch = globalThis.fetch;
  const gStore = globalThis as unknown as { __aiProxyStore?: { config: unknown } };
  const storeObj = gStore.__aiProxyStore;
  assert.ok(storeObj);
  const prevConfig = storeObj.config;

  const ts = Date.now();
  const or1Id = `or_dec_1_${ts}`;
  const or2Id = `or_dec_2_${ts}`;
  storeObj.config = normalizeConfig({
    settings: {
      maxAttempts: 3,
      trace: { enabled: false, maxBodyKb: 128, redactBase64: false },
      traffic: { enabled: false },
      flex: { enabled: true, startTime: "00:00", endTime: "00:00", maxWaitTimeoutMs: 60_000, fallbackToDefault: true },
    },
    upstreams: [
      up(or1Id, {
        baseUrl: "https://openrouter.ai/api/v1",
        apiKey: "sk-or-v1-primary",
        priority: 10,
        flexEnabled: true,
        models: ["typesafe/jev-1.14"],
      }),
      up(or2Id, {
        baseUrl: "https://openrouter.ai/api/alpha/decisions",
        apiKey: "sk-or-v1-backup",
        priority: 20,
        flexEnabled: true,
        models: ["typesafe/jev-1.14"],
      }),
    ],
    keys: [{ id: "k_or_test", name: "or-test", key: "sk-or-test", enabled: true }],
  });

  const calls: { url: string; hasArkBeta: boolean; xTitle: string | null; body: Record<string, unknown> }[] = [];
  try {
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      const bodyObj = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      calls.push({
        url: String(input),
        hasArkBeta: headers.has("ark-beta-systemone-api"),
        xTitle: headers.get("x-title"),
        body: bodyObj,
      });
      if (calls.length === 1) {
        return Response.json({ error: { message: "Insufficient credits" } }, { status: 402 });
      }
      return Response.json({
        answers: {
          q1: { type: "noul", noul: 0.91 },
          q2: { type: "box", coordinate: [10, 20, 100, 120], confidence: 0.88 },
        },
        usage: { input_tokens: 475, output_tokens: 74, cost: 0.00001995 },
      });
    }) as unknown as typeof fetch;

    const payload = {
      model: "typesafe/jev-1.14",
      state: ["请判断学生作答", { type: "image_url", image_url: { url: "https://example.com/page1.jpg" } }],
      questions: {
        q1: { type: "noul", instructions: "是否正确" },
      },
    };
    const res = await handleSystemOneProxy(
      new Request("http://localhost/api/alpha/decisions", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer sk-or-test",
          "ark-beta-systemone-api": "true",
        },
        body: JSON.stringify(payload),
      }),
    );

    assert.equal(res.status, 200);
    assert.equal(res.headers.get("x-ai-proxy-upstream"), or2Id);
    const json = (await res.json()) as { answers?: Record<string, unknown>; usage?: Record<string, unknown> };
    assert.equal((json.answers?.q1 as { noul?: number })?.noul, 0.91);
    assert.equal(json.usage?.input_tokens, 475);

    assert.equal(calls.length, 2);
    assert.equal(calls[0].url, "https://openrouter.ai/api/alpha/decisions");
    assert.equal(calls[1].url, "https://openrouter.ai/api/alpha/decisions");
    assert.equal(calls[0].hasArkBeta, false);
    assert.equal(calls[1].hasArkBeta, false);
    assert.equal(calls[0].xTitle, "ai-proxy");
    assert.equal(calls[1].body.service_tier, undefined);
    assert.deepEqual(calls[1].body.state, payload.state);
    assert.ok(upState(or1Id).cooldownUntil > Date.now());
  } finally {
    globalThis.fetch = prevFetch;
    storeObj.config = prevConfig;
    clearCooldown(or1Id);
    clearCooldown(or2Id);
  }
});

await checkAsync("listUpstreamModels 对 OpenRouter 按端点/modality 自动附带 output_modalities 参数", async () => {
  const urls: string[] = [];
  const prevFetch = globalThis.fetch;
  try {
    globalThis.fetch = (async (input: string | URL | Request) => {
      urls.push(String(input));
      return Response.json({ data: [{ id: "typesafe/jev-1.14" }, { id: "openai/gpt-5" }] });
    }) as unknown as typeof fetch;

    const upV1 = normalizeConfig({
      upstreams: [up("or_m_v1", { baseUrl: "https://openrouter.ai/api/v1", apiKey: "sk-or-v1-x" })],
    }).upstreams[0];
    const upDec = normalizeConfig({
      upstreams: [up("or_m_dec", { baseUrl: "https://openrouter.ai/api/alpha/decisions", apiKey: "sk-or-v1-x" })],
    }).upstreams[0];

    const rAll = await listUpstreamModels(upV1, { refresh: true });
    assert.deepEqual(rAll.models, ["typesafe/jev-1.14", "openai/gpt-5"]);

    await listUpstreamModels(upV1, { refresh: true, modality: "decisions" });
    await listUpstreamModels(upDec, { refresh: true });

    assert.deepEqual(urls, [
      "https://openrouter.ai/api/v1/models?output_modalities=all",
      "https://openrouter.ai/api/v1/models?output_modalities=decisions",
      "https://openrouter.ai/api/v1/models?output_modalities=decisions",
    ]);
  } finally {
    globalThis.fetch = prevFetch;
  }
});

check("authHint 对 OpenRouter 401/403 给出专属提示", () => {
  assert.match(authHint("https://openrouter.ai/api/v1", "sk-wrong-prefix", 401), /sk-or-/);
  assert.match(authHint("https://openrouter.ai/api/alpha/decisions", "sk-or-v1-abc", 403), /OpenRouter API Key 鉴权失败/);
});

// ---------------------------------------------------------------------------
// body-store 文件归档与本地日志 ID 检索
// ---------------------------------------------------------------------------

await checkAsync("bodyFilePath 按 YYYY-MM-DD/HH 组织路径并防御路径穿越", async () => {
  const ts = new Date(2026, 11, 14, 9, 30, 0).getTime();
  const id = generateLogId(ts);
  assert.equal(parseLogIdTs(id), ts);

  const p = bodyFilePath(id, undefined, "/tmp/bodies");
  assert.equal(p, path.join("/tmp/bodies", "2026-12-14", "09", `${id}.json.gz`));
  assert.equal(bodyFilePath("../a", ts, "/tmp/bodies"), null);
  assert.equal(bodyFilePath("a/b", ts, "/tmp/bodies"), null);
  assert.equal(bodyFilePath("", ts, "/tmp/bodies"), null);
  assert.equal(bodyFilePath("short-id", undefined, "/tmp/bodies"), null);
});

await checkAsync("enqueueBodyWrite 内存直读、异步 gzip 落盘与背压丢弃", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "ai-proxy-bodies-"));
  try {
    const ts = new Date(2026, 11, 14, 17, 5, 0).getTime();
    const id = generateLogId(ts);
    const payload = { req: '{"model":"gpt-5","messages":[{"role":"user","content":"你好"}]}', resp: "世界", truncated: true };

    assert.equal(enqueueBodyWrite(id, ts, payload, tmpDir), true);

    // 落盘前应可从内存缓存立即读到
    const immediate = await readBodyFile(id, ts, tmpDir);
    assert.deepEqual(immediate, payload);

    await flushBodyWrites();

    const expectedPath = bodyFilePath(id, ts, tmpDir);
    assert.ok(expectedPath);
    const gzBytes = await fs.readFile(expectedPath);
    const unzipped = JSON.parse(gunzipSync(gzBytes).toString("utf8")) as typeof payload;
    assert.deepEqual(unzipped, payload);

    // 落盘后不传 ts 也可通过 logId 时间戳定位从磁盘读取
    const fromDisk = await readBodyFile(id, undefined, tmpDir);
    assert.deepEqual(fromDisk, payload);

    // 超过 MAX_BODY_QUEUE_BYTES 时触发背压丢弃
    const huge = "x".repeat(MAX_BODY_QUEUE_BYTES + 1024);
    const hugeId = generateLogId(ts + 1);
    assert.equal(enqueueBodyWrite(hugeId, ts + 1, { req: huge, resp: "", truncated: true }, tmpDir), false);
    assert.equal(await readBodyFile(hugeId, ts + 1, tmpDir), null);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

await checkAsync("getLocalLogById 能从按天 JSONL 文件精确检索日志", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "ai-proxy-local-logs-"));
  try {
    const ts = Date.now();
    const id = generateLogId(ts);
    const dayFile = path.join(tmpDir, `${localDateKey(new Date(ts))}.jsonl`);
    const sample = {
      id,
      ts,
      keyId: "k1",
      upId: "u1",
      model: "gpt-5",
      status: 200,
      stream: false,
      pt: 10,
      ct: 5,
      ttftMs: 0,
      ms: 120,
      retries: 0,
      err: null,
      hasBody: true,
    };
    await fs.writeFile(dayFile, JSON.stringify(sample) + "\n", "utf8");

    const found = await getLocalLogById(id, tmpDir);
    assert.deepEqual(found, sample);
    assert.equal(await getLocalLogById(generateLogId(ts - 1000), tmpDir), null);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// OTLP 链路追踪（仅被动跟随入站 traceparent）与日志 traceId 关联
// ---------------------------------------------------------------------------

check("parseTraceparent 校验 W3C traceparent 格式与采样标志", () => {
  assert.deepEqual(parseTraceparent("00-0AF7651916CD43DD8448EB211C80319C-B7AD6B7169203331-01"), {
    traceId: "0af7651916cd43dd8448eb211c80319c",
    parentSpanId: "b7ad6b7169203331",
    sampled: true,
  });
  assert.deepEqual(parseTraceparent("00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-00"), {
    traceId: "0af7651916cd43dd8448eb211c80319c",
    parentSpanId: "b7ad6b7169203331",
    sampled: false,
  });
  assert.equal(parseTraceparent(null), null);
  assert.equal(parseTraceparent("ff-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01"), null);
  assert.equal(parseTraceparent("00-00000000000000000000000000000000-b7ad6b7169203331-01"), null);
  assert.equal(parseTraceparent("00-0af7651916cd43dd8448eb211c80319c-0000000000000000-01"), null);
  assert.equal(parseTraceparent("00-short-span-01"), null);
});

check("resolveOtlpEndpoint 自动补齐 /v1/traces 路径", () => {
  const prev = process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
  try {
    delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
    assert.equal(resolveOtlpEndpoint(), null);
    process.env.OTEL_EXPORTER_OTLP_ENDPOINT = "http://tempo:4318/";
    assert.equal(resolveOtlpEndpoint(), "http://tempo:4318/v1/traces");
    process.env.OTEL_EXPORTER_OTLP_ENDPOINT = "http://tempo:4318/v1/traces";
    assert.equal(resolveOtlpEndpoint(), "http://tempo:4318/v1/traces");
  } finally {
    if (prev === undefined) delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
    else process.env.OTEL_EXPORTER_OTLP_ENDPOINT = prev;
  }
});

check("buildRequestHeaders 剥离 traceparent 与 tracestate 防止透传给外部上游", () => {
  const targetUp = normalizeConfig({
    upstreams: [up("u_strip_trace", { baseUrl: "https://ark.cn-beijing.volces.com/api/v3", apiKey: "sk-up" })],
  }).upstreams[0];
  const req = new Request("http://localhost/v1/chat/completions", {
    method: "POST",
    headers: {
      authorization: "Bearer sk-client",
      traceparent: "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01",
      tracestate: "rojo=00f067aa0ba902b7",
      "x-custom-keep": "yes",
    },
    body: "{}",
  });
  const out = buildRequestHeaders(req, targetUp);
  assert.equal(out.has("traceparent"), false);
  assert.equal(out.has("tracestate"), false);
  assert.equal(out.get("x-custom-keep"), "yes");
  assert.equal(out.get("authorization"), "Bearer sk-up");
});

await checkAsync("handleProxy 仅跟随有效 sampled traceparent 上报 Tempo、记录 traceId 并隔离其他项目请求", async () => {
  const prevFetch = globalThis.fetch;
  const prevOtlp = process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
  const gStore = globalThis as unknown as { __aiProxyStore?: { config: unknown } };
  const storeObj = gStore.__aiProxyStore;
  assert.ok(storeObj);
  const prevConfig = storeObj.config;

  const ts = Date.now();
  const up1 = `otel_u1_${ts}`;
  const up2 = `otel_u2_${ts}`;
  storeObj.config = normalizeConfig({
    settings: {
      maxAttempts: 2,
      trace: { enabled: false, maxBodyKb: 128, redactBase64: false },
      traffic: { enabled: false },
      flex: { enabled: false, startTime: "00:00", endTime: "00:00", maxWaitTimeoutMs: 60_000, fallbackToDefault: true },
    },
    upstreams: [
      up(up1, { baseUrl: "https://up1.example/v1", apiKey: "sk-u1", priority: 10, models: ["gpt-5"] }),
      up(up2, { baseUrl: "https://up2.example/v1", apiKey: "sk-u2", priority: 20, models: ["gpt-5"] }),
    ],
    keys: [{ id: "k_otel", name: "kiosk-key", key: "sk-kiosk-otel", enabled: true }],
  });

  type ExportedSpan = {
    traceId: string;
    spanId: string;
    parentSpanId?: string;
    name: string;
    kind: number;
    startTimeUnixNano: string;
    endTimeUnixNano: string;
    attributes: { key: string; value: { stringValue: string } }[];
    status: { code: number; message?: string };
  };
  const otlpPayloads: { resourceSpans: { resource: { attributes: { key: string; value: { stringValue: string } }[] }; scopeSpans: { spans: ExportedSpan[] }[] }[] }[] = [];
  let failOtlpExport = false;
  let upstreamMode: "non_stream" | "stream" | "failover" = "non_stream";
  let failoverCalls = 0;

  try {
    resetTelemetryForTest();
    process.env.OTEL_EXPORTER_OTLP_ENDPOINT = "http://tempo.local:4318";

    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url === "http://tempo.local:4318/v1/traces") {
        if (failOtlpExport) {
          return new Response("down", { status: 503 });
        }
        otlpPayloads.push(JSON.parse(String(init?.body ?? "{}")));
        return Response.json({});
      }
      const hdrs = new Headers(init?.headers);
      assert.equal(hdrs.has("traceparent"), false);

      if (upstreamMode === "non_stream") {
        return Response.json({
          id: "cmpl-1",
          usage: { prompt_tokens: 120, completion_tokens: 30, prompt_tokens_details: { cached_tokens: 80 } },
          choices: [{ message: { role: "assistant", content: "ok" } }],
        });
      }
      if (upstreamMode === "stream") {
        const enc = new TextEncoder();
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(enc.encode('data: {"choices":[{"delta":{"content":"hi"}}]}\n\n'));
            controller.enqueue(
              enc.encode('data: {"choices":[],"usage":{"prompt_tokens":50,"completion_tokens":12}}\n\n'),
            );
            controller.enqueue(enc.encode("data: [DONE]\n\n"));
            controller.close();
          },
        });
        return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
      }
      failoverCalls += 1;
      if (failoverCalls === 1) {
        return Response.json({ error: { message: "rate limited" } }, { status: 429 });
      }
      return Response.json({
        usage: { prompt_tokens: 20, completion_tokens: 5 },
        choices: [{ message: { role: "assistant", content: "recovered" } }],
      });
    }) as unknown as typeof fetch;

    // 1. 其他项目请求：无 traceparent 或 sampled=00 时不上报 Tempo
    const resPlain = await handleProxy(
      new Request("http://localhost/v1/chat/completions", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer sk-kiosk-otel" },
        body: JSON.stringify({ model: "gpt-5", messages: [{ role: "user", content: "other project" }] }),
      }),
      { path: "/chat/completions" },
    );
    assert.equal(resPlain.status, 200);
    assert.ok(resPlain.headers.get("x-ai-proxy-log-id"));

    const resUnsampled = await handleProxy(
      new Request("http://localhost/v1/chat/completions", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer sk-kiosk-otel",
          traceparent: "00-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-bbbbbbbbbbbbbbbb-00",
        },
        body: JSON.stringify({ model: "gpt-5", messages: [{ role: "user", content: "unsampled" }] }),
      }),
      { path: "/chat/completions" },
    );
    assert.equal(resUnsampled.status, 200);
    await flushSpans();
    assert.equal(otlpPayloads.length, 0);

    // 2. SmartEduKiosk 非流式请求：跟随 traceparent 并记录完整属性
    const traceId = "11111111111111111111111111111111";
    const clientSpanId = "2222222222222222";
    const resTraced = await handleProxy(
      new Request("http://localhost/v1/chat/completions", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer sk-kiosk-otel",
          traceparent: `00-${traceId}-${clientSpanId}-01`,
        },
        body: JSON.stringify({ model: "gpt-5", messages: [{ role: "user", content: "kiosk grading" }] }),
      }),
      { path: "/chat/completions" },
    );
    assert.equal(resTraced.status, 200);
    const logId1 = resTraced.headers.get("x-ai-proxy-log-id");
    assert.ok(logId1);
    await flushSpans();
    assert.equal(otlpPayloads.length, 1);

    const rs = otlpPayloads[0].resourceSpans[0];
    assert.equal(rs.resource.attributes[0].key, "service.name");
    assert.equal(rs.resource.attributes[0].value.stringValue, "ai-proxy");
    const spans1 = rs.scopeSpans[0].spans;
    assert.equal(spans1.length, 2);
    const server1 = spans1.find((s) => s.kind === 2);
    const client1 = spans1.find((s) => s.kind === 3);
    assert.ok(server1 && client1);
    assert.equal(server1.traceId, traceId);
    assert.equal(server1.parentSpanId, clientSpanId);
    assert.equal(client1.parentSpanId, server1.spanId);
    const attrMap = (s: ExportedSpan) => Object.fromEntries(s.attributes.map((a) => [a.key, a.value.stringValue]));
    assert.equal(attrMap(server1)["ai_proxy.log_id"], logId1);
    assert.equal(attrMap(server1)["ai_proxy.prompt_tokens"], "120");
    assert.equal(attrMap(server1)["ai_proxy.cached_tokens"], "80");
    assert.equal(
      matchesLogFilter(
        {
          id: logId1!,
          traceId,
          ts: Date.now(),
          keyId: "k_otel",
          upId: up1,
          model: "gpt-5",
          status: 200,
          stream: false,
          pt: 120,
          ct: 30,
          ttftMs: 0,
          ms: 10,
          retries: 0,
          err: null,
        },
        { q: traceId },
      ),
      true,
    );

    // 3. 流式 SSE 请求：消费结束后 span 才闭合，含 ttft_ms 与 token 数
    otlpPayloads.length = 0;
    upstreamMode = "stream";
    const resStream = await handleProxy(
      new Request("http://localhost/v1/chat/completions", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer sk-kiosk-otel",
          traceparent: `00-${traceId}-3333333333333333-01`,
        },
        body: JSON.stringify({ model: "gpt-5", stream: true, messages: [{ role: "user", content: "stream" }] }),
      }),
      { path: "/chat/completions" },
    );
    assert.equal(resStream.status, 200);
    await resStream.text();
    await flushSpans();
    assert.equal(otlpPayloads.length, 1);
    const streamServer = otlpPayloads[0].resourceSpans[0].scopeSpans[0].spans.find((s) => s.kind === 2);
    assert.ok(streamServer);
    assert.equal(attrMap(streamServer)["ai_proxy.stream_completed"], "true");
    assert.equal(attrMap(streamServer)["ai_proxy.prompt_tokens"], "50");

    // 4. 换号重试：第一个 CLIENT span 为 ERROR，第二个 CLIENT span 为 OK
    otlpPayloads.length = 0;
    upstreamMode = "failover";
    failoverCalls = 0;
    const resFailover = await handleProxy(
      new Request("http://localhost/v1/chat/completions", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer sk-kiosk-otel",
          traceparent: `00-${traceId}-4444444444444444-01`,
        },
        body: JSON.stringify({ model: "gpt-5", messages: [{ role: "user", content: "failover" }] }),
      }),
      { path: "/chat/completions" },
    );
    assert.equal(resFailover.status, 200);
    await flushSpans();
    const failoverSpans = otlpPayloads[0].resourceSpans[0].scopeSpans[0].spans;
    const clientSpans = failoverSpans.filter((s) => s.kind === 3);
    assert.equal(clientSpans.length, 2);
    assert.equal(clientSpans[0].status.code, 2);
    assert.equal(clientSpans[1].status.code, 1);

    // 5. Tempo 导出失败时绝不影响主转发响应
    failOtlpExport = true;
    upstreamMode = "non_stream";
    const resWhenTempoDown = await handleProxy(
      new Request("http://localhost/v1/chat/completions", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer sk-kiosk-otel",
          traceparent: `00-${traceId}-5555555555555555-01`,
        },
        body: JSON.stringify({ model: "gpt-5", messages: [{ role: "user", content: "tempo down" }] }),
      }),
      { path: "/chat/completions" },
    );
    assert.equal(resWhenTempoDown.status, 200);
    await flushSpans();
  } finally {
    resetTelemetryForTest();
    globalThis.fetch = prevFetch;
    storeObj.config = prevConfig;
    if (prevOtlp === undefined) delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
    else process.env.OTEL_EXPORTER_OTLP_ENDPOINT = prevOtlp;
    clearCooldown(up1);
    clearCooldown(up2);
  }
});

console.log(`\n${passed} 项通过${process.exitCode ? "，有失败" : ""}`);