import { handleProxy } from "@/lib/forward";
import { isDecisionsOnlyBaseUrl } from "@/lib/types";

export async function POST(req: Request): Promise<Response> {
  return handleProxy(req, {
    path: "/completions",
    filterUpstream: (up) => !isDecisionsOnlyBaseUrl(up.baseUrl),
  });
}