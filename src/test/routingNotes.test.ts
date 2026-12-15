import { describe, expect, it } from "vitest";
import { routingMarkFor } from "../lib/routingNotes";

describe("routing marks", () => {
  it("marks Blender-only work without claiming a Roblox export", () => {
    const mark = routingMarkFor(["blender_execute_blender_code", "read"]);

    expect(mark?.label).toBe("Blender modeling");
    expect(mark?.title).toContain("Blender");
  });

  it("marks Studio-only work", () => {
    expect(routingMarkFor(["roblox-studio_execute_luau"])?.label).toBe("Roblox Studio");
  });

  it("marks work that used both environments", () => {
    const mark = routingMarkFor(["blender_execute_blender_code", "roblox-studio_execute_luau"]);

    expect(mark?.label).toBe("Blender → Roblox Studio");
  });

  it("shows no mark when the AI used no Blender or Studio tools", () => {
    expect(routingMarkFor(["read", "edit", "bash"])).toBeNull();
    expect(routingMarkFor([])).toBeNull();
  });
});
