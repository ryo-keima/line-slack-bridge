import type { Env } from "./env";
import { handleLineWebhook } from "./line";

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const { pathname } = new URL(request.url);

    if (request.method === "GET" && pathname === "/health") return new Response("ok");
    if (request.method === "POST" && pathname === "/line/webhook") {
      return handleLineWebhook(request, env, ctx);
    }
    return new Response("not found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
