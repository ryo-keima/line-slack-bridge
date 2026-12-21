import { describe, expect, it } from "vitest";
import worker from "../src/index";
import { makeCtx, makeEnv } from "./helpers";

async function call(method: string, path: string) {
  const { ctx } = makeCtx();
  return worker.fetch(new Request(`https://bridge.example${path}`, { method }), makeEnv(), ctx);
}

describe("routing", () => {
  it("GET /health returns ok", async () => {
    const res = await call("GET", "/health");
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("ok");
  });
  it("returns 404 for unknown paths and methods", async () => {
    expect((await call("GET", "/")).status).toBe(404);
    expect((await call("POST", "/health")).status).toBe(404);
    expect((await call("GET", "/line/webhook")).status).toBe(404);
  });
  it("requires a signature on POST /line/webhook", async () => {
    expect((await call("POST", "/line/webhook")).status).toBe(401);
  });
});
