import { describe, expect, it } from "vitest";

import { isDesktopOnlyError } from "@/providers/StudioTargetProvider";

describe("isDesktopOnlyError", () => {
  it("recognises failures that only the desktop bridge can fix", () => {
    expect(
      isDesktopOnlyError(new Error("Studio targets are only available in the desktop app.")),
    ).toBe(true);
    expect(isDesktopOnlyError("Checkpointing requires the desktop app.")).toBe(true);
  });

  it("leaves real Studio and engine failures to the normal repair path", () => {
    expect(isDesktopOnlyError(new Error("No Roblox Studio is open."))).toBe(false);
    expect(isDesktopOnlyError(new Error("The local agent is not ready"))).toBe(false);
    expect(isDesktopOnlyError(undefined)).toBe(false);
  });
});
