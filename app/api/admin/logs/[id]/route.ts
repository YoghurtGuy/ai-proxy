import { adminHandler } from "@/lib/admin";
import { readBodyFile } from "@/lib/body-store";
import { getMysqlLogBody, isMysqlConfigured, type LogDetail } from "@/lib/mysql";
import { getLocalLogById } from "@/lib/stats";

export async function GET(
  _req: Request,
  context: { params: Promise<{ id: string }> },
): Promise<Response> {
  return adminHandler(async () => {
    const { id } = await context.params;
    const trimmed = id.trim();
    if (!trimmed) {
      return Response.json({ error: "缺少日志 ID" }, { status: 400 });
    }

    let detail: LogDetail | null = null;
    if (isMysqlConfigured()) {
      detail = await getMysqlLogBody(trimmed);
    } else {
      const log = await getLocalLogById(trimmed);
      if (log) {
        const body = await readBodyFile(log.id ?? trimmed, log.ts);
        detail = {
          log,
          req: body?.req ?? null,
          resp: body?.resp ?? null,
          truncated: body?.truncated ?? false,
        };
      }
    }

    if (!detail) {
      return Response.json({ error: "日志不存在" }, { status: 404 });
    }
    return Response.json({ detail });
  });
}
