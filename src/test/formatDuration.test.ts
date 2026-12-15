import { describe, expect, it } from "vitest";

import { formatDuration } from "@/lib/formatDuration";

describe("formatDuration", () => {
  it("counts in seconds under a minute", () => {
    expect(formatDuration(0)).toBe("0s");
    expect(formatDuration(42)).toBe("42s");
    expect(formatDuration(59)).toBe("59s");
  });

  it("switches to minutes with padded seconds", () => {
    expect(formatDuration(60)).toBe("1m 00s");
    expect(formatDuration(66)).toBe("1m 06s");
    expect(formatDuration(686)).toBe("11m 26s");
    expect(formatDuration(3599)).toBe("59m 59s");
  });

  it("switches to hours after sixty minutes", () => {
    expect(formatDuration(3600)).toBe("1h 00m");
    expect(formatDuration(3661)).toBe("1h 01m");
    expect(formatDuration(7326)).toBe("2h 02m");
  });

  it("never shows a negative or fractional duration", () => {
    expect(formatDuration(-5)).toBe("0s");
    expect(formatDuration(59.9)).toBe("59s");
    expect(formatDuration(Number.NaN)).toBe("0s");
  });
});
