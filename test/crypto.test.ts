import { describe, expect, it } from "vitest";
import { timingSafeEqual, verifyLineSignature } from "../src/crypto";

// Expected value was computed independently with node:crypto createHmac (sha256, base64).
const BODY = '{"events":[]}';
const SIG = "6dCFOZ3Ge4034ScJlVnC1CRIFALux4OQbjx43td92L0=";

describe("verifyLineSignature", () => {
  it("accepts a valid signature", async () => {
    expect(await verifyLineSignature(BODY, SIG, "secret123")).toBe(true);
  });
  it("rejects an invalid, tampered or missing signature", async () => {
    expect(await verifyLineSignature(BODY, "AAAA", "secret123")).toBe(false);
    expect(await verifyLineSignature('{"events":[1]}', SIG, "secret123")).toBe(false);
    expect(await verifyLineSignature(BODY, null, "secret123")).toBe(false);
    expect(await verifyLineSignature(BODY, "", "secret123")).toBe(false);
  });
  it("rejects a signature made with another secret", async () => {
    expect(await verifyLineSignature(BODY, SIG, "other")).toBe(false);
  });
});

describe("timingSafeEqual", () => {
  it("compares strings", () => {
    expect(timingSafeEqual("abc", "abc")).toBe(true);
    expect(timingSafeEqual("abc", "abd")).toBe(false);
    expect(timingSafeEqual("abc", "abcd")).toBe(false);
  });
});
