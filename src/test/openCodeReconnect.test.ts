import { describe, expect, it } from "vitest";

import { isDifferentEngine } from "@/providers/OpenCodeClientProvider";

const engine = (port: number, authorization = `Basic ${port}`) => ({ authorization, port });

describe("engine replacement detection", () => {
  it("keeps the client when the engine is the same process", () => {
    expect(isDifferentEngine(engine(4100), engine(4100))).toBe(false);
  });

  it("follows a restarted engine on a new port", () => {
    expect(isDifferentEngine(engine(4100), engine(4200))).toBe(true);
  });

  it("follows a restart that reused the same port with new credentials", () => {
    expect(isDifferentEngine(engine(4100, "Basic old"), engine(4100, "Basic new"))).toBe(true);
  });
});
