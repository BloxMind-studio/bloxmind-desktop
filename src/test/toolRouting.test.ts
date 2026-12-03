import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { route3DRequest } from "../lib/toolRouting";

describe("3D tool routing", () => {
  it("routes a detailed open-world city to Blender first, then Roblox export", () => {
    const d = route3DRequest("Create a detailed open-world city with districts and landmarks");
    expect(d.modelingEnvironment).toBe("blender");
    expect(d.exportDestination).toBe("roblox_studio");
    expect(d.executionPlan.join(" ")).toContain("bloxmind_open_blender");
    expect(d.executionPlan.join(" ")).toContain("bpy");
    expect(d.validationSteps).toContain("validate import in Roblox Studio");
    expect(d.openBlenderTool).toBe("bloxmind_open_blender");
  });

  it("routes a complex medieval castle to Blender modeling then Roblox export", () => {
    const d = route3DRequest("Create a complex medieval castle with detailed architecture");
    expect(d.modelingEnvironment).toBe("blender");
    expect(d.exportDestination).toBe("roblox_studio");
  });

  it("routes a Roblox currency and player-data system to Studio scripting", () => {
    const d = route3DRequest("Create a Roblox currency and player-data system");
    expect(d.modelingEnvironment).toBe("roblox_studio");
    expect(d.exportDestination).toBe("none");
    expect(d.executionPlan.join(" ")).toContain("Luau");
  });

  it("uses Blender for environment and Studio for gameplay on a mixed request", () => {
    const d = route3DRequest(
      "Create a detailed city with working traffic lights and interactive doors",
    );
    expect(d.modelingEnvironment).toBe("both");
    expect(d.exportDestination).toBe("roblox_studio");
    expect(d.useStudioFor).toContain("gameplay and interactions");
  });

  it("never silently switches to Roblox Studio when Blender is unavailable", () => {
    const d = route3DRequest("Create a large open-world map", { blenderAvailable: false });
    expect(d.modelingEnvironment).toBe("blender");
    expect(d.reasons.join(" ")).toContain("never silently");
    expect(d.reasons.join(" ")).toContain("authorized");
  });
});

describe("new skills are wired into the agent", () => {
  const read = (...parts: string[]) => readFileSync(join(process.cwd(), ...parts), "utf8");

  it("ships both skills", () => {
    expect(read(".agents", "skills", "blender-first-tool-routing", "SKILL.md")).toContain(
      "name: blender-first-tool-routing",
    );
    expect(read(".agents", "skills", "environment-qa-auto-repair", "SKILL.md")).toContain(
      "name: environment-qa-auto-repair",
    );
    expect(
      read(".agents", "skills", "environment-qa-auto-repair", "scripts", "environment_qa.py"),
    ).toContain("def audit(");
  });

  it("advertises them in the prompt and global instructions without breaking existing skills", () => {
    const config = read("electron", "opencodeConfig.ts");
    const instructions = read("electron", "instructionFiles.ts");
    for (const name of ["blender-first-tool-routing", "environment-qa-auto-repair"]) {
      expect(config).toContain(name);
      expect(instructions).toContain(name);
    }
    for (const existing of [
      "roblox-world-boundaries",
      "geometry-z-fighting-fixer",
      "professional-worldbuilding",
    ]) {
      expect(config).toContain(existing);
    }
    expect(config).toContain("bloxmind_open_blender");
  });
});
