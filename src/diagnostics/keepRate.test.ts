import { describe, expect, it } from "vitest";
import { keepRateCheck } from "./keepRate.js";

describe("keepRateCheck", () => {
  it("says nothing until there are enough sessions to judge", () => {
    expect(keepRateCheck({ kept: 3, notKept: 9 })).toBeNull();
  });
  it("reports a normal rate", () => {
    expect(keepRateCheck({ kept: 30, notKept: 10 })).toMatchObject({ status: "ok", detail: expect.stringContaining("10 of 40 (25%)") });
  });
  it("warns when half or more are dropped", () => {
    expect(keepRateCheck({ kept: 20, notKept: 20 })?.status).toBe("warn");
  });
});
