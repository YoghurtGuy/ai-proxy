/**
 * 本地模拟上游，用来端到端验证转发、SSE 计量和 429 换号。
 *   bun scripts/mock-upstream.ts [port]
 */
const port = Number(process.argv[2] ?? 8787);
const enc = new TextEncoder();

function sse(chunks: string[], delayMs = 10): ReadableStream<Uint8Array> {
  let i = 0;
  return new ReadableStream({
    async pull(controller) {
      if (i >= chunks.length) {
        controller.close();
        return;
      }
      if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
      controller.enqueue(enc.encode(chunks[i++]));
    },
  });
}

const server = Bun.serve({
  port,
  async fetch(req) {
    const url = new URL(req.url);

    if (url.pathname.endsWith("/api/v1/key")) {
      return Response.json({
        data: { label: "mock-openrouter-key", limit_remaining: 42.5, is_free_tier: false },
      });
    }

    if (url.pathname.endsWith("/models")) {
      const modality = url.searchParams.get("output_modalities");
      if (modality === "decisions") {
        return Response.json({
          object: "list",
          data: [{ id: "typesafe/jev-1.14" }, { id: "typesafe/jev-1.13" }],
        });
      }
      if (modality === "all") {
        return Response.json({
          object: "list",
          data: [
            { id: "mock-model" },
            { id: "mock-stream" },
            { id: "typesafe/jev-1.14" },
            { id: "typesafe/jev-1.13" },
          ],
        });
      }
      return Response.json({ object: "list", data: [{ id: "mock-model" }, { id: "mock-stream" }] });
    }

    if (url.pathname.endsWith("/chat/completions") || url.pathname.endsWith("/completions")) {
      const body = (await req.json()) as { model?: string; stream?: boolean; messages?: unknown[] };
      const model = body.model ?? "";

      // 专门用来测换号的模型
      if (model === "always-429") {
        return Response.json(
          { error: { message: "This model is rate limited" } },
          { status: 429, headers: { "retry-after": "7" } },
        );
      }
      if (model === "always-500") {
        return new Response("<html>boom</html>", { status: 500, headers: { "content-type": "text/html" } });
      }

      if (body.stream) {
        // 故意把 usage 的 JSON 切成两半，验证扫描器的行缓冲
        return new Response(
          sse([
            'data: {"choices":[{"delta":{"content":"你"}}]}\n\n',
            'data: {"choices":[{"delta":{"content":"好"}}]}\n\n',
            'data: {"choices":[{"delta":{}}],"usage":{"prompt_tokens":',
            "12,\"completion_tokens\":34}}\n\n",
            "data: [DONE]\n\n",
          ]),
          { headers: { "content-type": "text/event-stream", "cache-control": "no-cache" } },
        );
      }

      return Response.json({
        id: "mock-1",
        object: "chat.completion",
        model,
        choices: [{ index: 0, message: { role: "assistant", content: `收到 ${body.messages?.length ?? 0} 条消息` } }],
        usage: { prompt_tokens: 5, completion_tokens: 7, total_tokens: 12 },
      });
    }

    const isDecisions = url.pathname.endsWith("/alpha/decisions");
    if (url.pathname.endsWith("/systemone") || isDecisions) {
      if (!isDecisions && req.headers.get("ark-beta-systemone-api") !== "true") {
        return Response.json(
          { error: { message: "Missing header: ark-beta-systemone-api: true", type: "BadRequest", code: "MissingParameter" } },
          { status: 400 },
        );
      }
      const body = (await req.json().catch(() => ({}))) as {
        model?: string;
        state?: unknown;
        questions?: Record<string, { type?: string; criteria?: unknown }>;
      };
      const model = typeof body.model === "string" ? body.model.trim() : "";
      if (!model) {
        return Response.json(
          { error: { message: "Missing required parameter: model", type: "BadRequest", code: "MissingParameter" } },
          { status: 400 },
        );
      }
      if (model === "always-429") {
        return Response.json(
          { error: { message: "This model is rate limited" } },
          { status: 429, headers: { "retry-after": "7" } },
        );
      }
      if (model === "always-500") {
        return new Response("<html>boom</html>", { status: 500, headers: { "content-type": "text/html" } });
      }

      const answers: Record<string, unknown> = {};
      for (const [qid, q] of Object.entries(body.questions ?? {})) {
        if (q?.type === "choice") {
          const keys = q.criteria && typeof q.criteria === "object" && !Array.isArray(q.criteria)
            ? Object.keys(q.criteria as Record<string, unknown>)
            : ["default"];
          const first = keys[0] ?? "default";
          const probabilities: Record<string, number> = {};
          keys.forEach((k, idx) => {
            probabilities[k] = idx === 0 ? 0.92 : Number(((0.08) / Math.max(1, keys.length - 1)).toFixed(4));
          });
          answers[qid] = { type: "choice", choice: first, probabilities, confidence: 0.92 };
        } else if (q?.type === "score") {
          const list = Array.isArray(q.criteria) ? q.criteria : ["低", "高"];
          const legend: Record<string, unknown> = {};
          const probabilities: Record<string, number> = {};
          list.forEach((item, idx) => {
            legend[String(idx)] = item;
            probabilities[String(idx)] = idx === list.length - 1 ? 0.85 : Number((0.15 / Math.max(1, list.length - 1)).toFixed(4));
          });
          answers[qid] = { type: "score", score: Math.max(0, list.length - 1) * 0.85, probabilities, legend, confidence: 0.85 };
        } else if (q?.type === "box") {
          answers[qid] = { type: "box", coordinate: [100, 120, 420, 360], confidence: 0.91 };
        } else {
          answers[qid] = { type: "noul", noul: 0.96 };
        }
      }

      return Response.json({
        answers,
        usage: isDecisions
          ? { input_tokens: 76, output_tokens: 0, cost: 0.00002 }
          : { input_tokens: 76, output_tokens: 0 },
      });
    }

    return Response.json({ error: { message: `mock 不认识这个路径: ${url.pathname}` } }, { status: 404 });
  },
});

console.log(`mock upstream listening on http://127.0.0.1:${server.port}/api/v3`);