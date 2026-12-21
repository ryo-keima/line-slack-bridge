import type { Env } from "./env";
import { handleLineWebhook } from "./line";
import { handleSlackEvents } from "./slack-events";
import { handleSlackInteractions } from "./slack-interactions";

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const { pathname } = new URL(request.url);

    if (request.method === "GET" && pathname === "/health") return new Response("ok");
    if (request.method === "POST" && pathname === "/line/webhook") {
      return handleLineWebhook(request, env, ctx);
    }
    if (request.method === "POST" && pathname === "/slack/events") {
      return handleSlackEvents(request, env, ctx);
    }
    if (request.method === "POST" && pathname === "/slack/interactions") {
      return handleSlackInteractions(request, env, ctx);
    }
    return new Response("not found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
