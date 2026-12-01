import { adminHandler } from "@/lib/admin";
import {
  compareLogRows,
  parseLogSortDir,
  parseLogSortField,
  type LogQueryFilter,
} from "@/lib/log-query";
import { initMysql, isMysqlConfigured, queryMysqlLogs } from "@/lib/mysql";
import { readLogs } from "@/lib/stats";
import { getConfig } from "@/lib/store";
import { calculateModelCost, findModelPricing } from "@/lib/types";

function parseOptionalInt(raw: string | null): number | undefined {
  if (!raw || !raw.trim()) return undefined;
  const n = Number(raw);
  return Number.isFinite(n) ? Math.floor(n) : undefined;
}

export async function GET(req: Request): Promise<Response> {
  return adminHandler(async () => {
    const params = new URL(req.url).searchParams;
    const limit = Math.min(1000, Math.max(1, Number(params.get("limit") ?? 200) || 200));
    const offset = Math.max(0, Math.floor(Number(params.get("offset") ?? 0) || 0));
    const sortBy = parseLogSortField(params.get("sortBy"));
    const sortDir = parseLogSortDir(params.get("sortDir"));

    const streamParam = params.get("stream");
    const retriedParam = params.get("retried");
    const hasBodyParam = params.get("hasBody");
    const minMs = parseOptionalInt(params.get("minMs"));
    const from = parseOptionalInt(params.get("from"));
    const to = parseOptionalInt(params.get("to"));

    const filter: LogQueryFilter = {
      keyId: params.get("keyId") || undefined,
      upId: params.get("upId") || undefined,
      model: params.get("model") || undefined,
      q: params.get("q") || undefined,
      status: params.get("status") || undefined,
      stream: streamParam === "true" || streamParam === "false" ? streamParam : undefined,
      retried: retriedParam === "yes" || retriedParam === "no" ? retriedParam : undefined,
      hasBody: hasBodyParam === "true" || hasBodyParam === "false" ? hasBodyParam : undefined,
      minMs: minMs !== undefined && minMs > 0 ? minMs : undefined,
      from,
      to,
    };

    const config = await getConfig();
    const mysqlEnabled = isMysqlConfigured() && (await initMysql());
    const fetchLogs = mysqlEnabled ? queryMysqlLogs : readLogs;

    let logsWithCost;
    let hasMore = false;

    if (sortBy === "cost") {
      const windowLimit = Math.min(5000, Math.max(1000, offset + limit + 500));
      const rawLogs = await fetchLogs({ limit: windowLimit, offset: 0, filter, sortBy: "ts", sortDir: "desc" });
      const enriched = rawLogs.map((log) => {
        const pricing = findModelPricing(config.modelPrices, log.model);
        const cost = pricing ? calculateModelCost(log.pt, log.ct, log.cachedPt ?? 0, pricing) : null;
        return { ...log, cost };
      });
      enriched.sort((a, b) => compareLogRows(a, b, "cost", sortDir));
      hasMore = enriched.length > offset + limit;
      logsWithCost = enriched.slice(offset, offset + limit);
    } else {
      const rawLogs = await fetchLogs({ limit: limit + 1, offset, filter, sortBy, sortDir });
      hasMore = rawLogs.length > limit;
      logsWithCost = rawLogs.slice(0, limit).map((log) => {
        const pricing = findModelPricing(config.modelPrices, log.model);
        const cost = pricing ? calculateModelCost(log.pt, log.ct, log.cachedPt ?? 0, pricing) : null;
        return { ...log, cost };
      });
    }

    const modelSet = new Set<string>();
    for (const u of config.upstreams) {
      for (const m of u.models) {
        if (m && m !== "*") modelSet.add(m);
      }
      for (const m of Object.keys(u.modelMap)) {
        if (m) modelSet.add(m);
      }
    }
    for (const m of Object.keys(config.modelPrices)) {
      if (m) modelSet.add(m);
    }
    for (const l of logsWithCost) {
      if (l.model) modelSet.add(l.model);
    }

    return Response.json({
      logs: logsWithCost,
      hasMore,
      mysqlEnabled,
      upstreams: config.upstreams.map((u) => ({ id: u.id, name: u.name })),
      keys: config.keys.map((k) => ({ id: k.id, name: k.name })),
      models: [...modelSet].sort((a, b) => a.localeCompare(b)),
    });
  });
}
