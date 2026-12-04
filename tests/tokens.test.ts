import { describe, expect, it } from "vitest";
import { getEnabledTokenTotal } from "../src/shared/tokens.js";

describe("enabled token totals", () => {
  it("excludes disabled tools from per-tool data", () => {
    expect(
      getEnabledTokenTotal({
        toolsData: { read: { tokens: 10 }, delete: { tokens: 20 } },
        disabledTools: ["delete"],
        totalTokens: 30,
      })
    ).toBe(10);
  });

  it("keeps zero, aggregate-only, and unknown totals distinct", () => {
    expect(getEnabledTokenTotal({ toolsData: {} })).toBe(0);
    expect(getEnabledTokenTotal({ totalTokens: 30, disabledTools: ["delete"] })).toBe(30);
    expect(getEnabledTokenTotal({})).toBeNull();
    expect(getEnabledTokenTotal()).toBeNull();
  });
});
