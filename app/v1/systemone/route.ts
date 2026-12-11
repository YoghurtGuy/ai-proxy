import { handleSystemOneProxy } from "@/lib/forward";

export async function POST(req: Request): Promise<Response> {
  return handleSystemOneProxy(req);
}
