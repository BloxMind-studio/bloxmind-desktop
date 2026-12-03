import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { beforeAll, describe, expect, it } from "vitest";

interface Plan {
  dimensions: { width: number; depth: number; area: number };
  scale: { characterHeight: number; doorHeight: number; roadWidth: number };
  zones: Array<{ id: string; connectedTo: string[] }>;
  landmarks: number;
  warnings: string[];
  stages: string[];
  materials: { emissiveAllowed: boolean };
  lighting: { bloom: boolean };
}

interface Quality {
  passed: boolean;
  score: number;
  issues: Array<{ category: string; severity: string }>;
  categories: string[];
}

interface PlannerModule {
  planEnvironment: (brief: Record<string, unknown>) => Plan;
  evaluateQuality: (brief: Record<string, unknown>, scene: Record<string, unknown>) => Quality;
}

const relativeScript =
  "../../.agents/skills/professional-worldbuilding/scripts/environment_plan.mjs";
const scriptPath = resolve(
  process.cwd(),
  ".agents/skills/professional-worldbuilding/scripts/environment_plan.mjs",
);
let planner: PlannerModule;

beforeAll(async () => {
  // A variable path keeps TypeScript from trying to resolve the skill's plain JS module.
  planner = (await import(relativeScript)) as unknown as PlannerModule;
});

const coherentScene = {
  zones: [
    { id: "a", filled: true, objects: 12, landmarks: 1 },
    { id: "b", filled: true, objects: 9, landmarks: 1 },
    { id: "c", filled: true, objects: 7, landmarks: 1 },
  ],
  objects: [
    { id: "hall", type: "mesh", structural: true, playerScale: 2.4, emissive: false },
    { id: "tree", type: "mesh", structural: true, playerScale: 3, emissive: false },
    { id: "bench", type: "mesh", structural: false, playerScale: 0.9, emissive: false },
  ],
  materials: ["Stone", "Wood", "Plaster", "Grass"],
  lighting: { bloom: false, directional: true },
  playable: true,
  geometry: { unresolvedCritical: 0 },
};

describe("professional worldbuilding planner", () => {
  it("derives scale and dimensions from gameplay instead of arbitrary sizes", () => {
    const plan = planner.planEnvironment({
      environment: "city",
      gameplay: "exploration",
      playerCount: 12,
    });

    expect(plan.dimensions.width).toBeGreaterThanOrEqual(600);
    expect(plan.dimensions.area).toBeGreaterThanOrEqual(12 * 2600);
    expect(plan.scale.characterHeight).toBe(5);
    expect(plan.scale.doorHeight).toBe(7);
    expect(plan.zones.length).toBeGreaterThanOrEqual(5);
    expect(plan.landmarks).toBeGreaterThanOrEqual(4);
    expect(plan.stages).toHaveLength(7);
    expect(plan.zones.every((zone, index) => index === 0 || zone.connectedTo.length > 0)).toBe(
      true,
    );
  });

  it("grows with player count and rejects an undersized request", () => {
    const small = planner.planEnvironment({ environment: "city", playerCount: 2 });
    const large = planner.planEnvironment({ environment: "city", playerCount: 40 });
    expect(large.dimensions.area).toBeGreaterThan(small.dimensions.area);

    const forced = planner.planEnvironment({
      environment: "open_world",
      playerCount: 20,
      requestedSize: { width: 100, depth: 100 },
    });
    expect(forced.warnings.some((warning) => warning.includes("too small"))).toBe(true);
    expect(forced.dimensions.width).toBeGreaterThan(100);
  });

  it("does not default to neon or generic sci-fi styling", () => {
    const unspecified = planner.planEnvironment({ environment: "village" });
    expect(unspecified.warnings.join(" ")).toContain("do not default to neon");
    expect(unspecified.materials.emissiveAllowed).toBe(false);
    expect(unspecified.lighting.bloom).toBe(false);

    const requested = planner.planEnvironment({ environment: "city", style: "Neon noir" });
    expect(requested.materials.emissiveAllowed).toBe(true);
    expect(requested.lighting.bloom).toBe(true);
    expect(requested.warnings.some((warning) => warning.includes("generic AI default"))).toBe(
      false,
    );
  });
});

describe("professional worldbuilding quality gate", () => {
  it("passes a coherent, complete, playable scene", () => {
    const result = planner.evaluateQuality({ style: "Village" }, coherentScene);
    expect(result.passed).toBe(true);
    expect(result.score).toBeGreaterThanOrEqual(70);
    expect(result.issues).toEqual([]);
  });

  it("rejects generic emissive decoration and bloom without a style", () => {
    const result = planner.evaluateQuality(
      {},
      {
        ...coherentScene,
        objects: Array.from({ length: 10 }, (_, index) => ({
          id: `glow_${index}`,
          type: "part",
          emissive: true,
          playerScale: 2,
        })),
        materials: ["Neon Blue", "Neon Pink"],
        lighting: { bloom: true },
      },
    );

    expect(result.passed).toBe(false);
    expect(result.categories).toContain("generic_aesthetic");
    expect(result.categories).toContain("lighting");
  });

  it("flags empty zones, undersized structures and unresolved geometry", () => {
    const result = planner.evaluateQuality(
      { style: "Village" },
      {
        ...coherentScene,
        zones: [{ id: "empty", filled: false, objects: 0, landmarks: 0 }],
        objects: [
          ...coherentScene.objects,
          { id: "tiny", type: "mesh", structural: true, playerScale: 0.4 },
        ],
        geometry: { unresolvedCritical: 2 },
      },
    );

    expect(result.passed).toBe(false);
    for (const category of ["unfinished_area", "scale", "geometry"]) {
      expect(result.categories).toContain(category);
    }
  });

  it("is runnable as a CLI with dependency-free JSON output", () => {
    const output = execFileSync(
      process.execPath,
      [scriptPath, "plan", '{"environment":"forest","playerCount":8}'],
      {
        encoding: "utf8",
      },
    );
    const plan = JSON.parse(output) as Plan;
    expect(plan.dimensions.width).toBeGreaterThanOrEqual(800);
    expect(plan.stages).toHaveLength(7);
  });
});

describe("professional-worldbuilding skill integration", () => {
  const root = join(process.cwd(), ".agents", "skills", "professional-worldbuilding");
  const skill = readFileSync(join(root, "SKILL.md"), "utf8");

  it("is a persistent, discoverable skill with the full standard", () => {
    expect(skill).toContain("name: professional-worldbuilding");
    expect(skill).toContain("## 1. Eliminate generic AI aesthetics");
    expect(skill).toContain("## 4. Quality-first generation pipeline");
    expect(skill).toContain("## 8. Mandatory quality gate");
    expect(skill).toContain("geometry-z-fighting-fixer");
    expect(skill).toContain("roblox-world-boundaries");
  });

  it("is advertised to the agent alongside the geometry fixer", () => {
    const config = readFileSync(join(process.cwd(), "electron", "opencodeConfig.ts"), "utf8");
    const instructions = readFileSync(
      join(process.cwd(), "electron", "instructionFiles.ts"),
      "utf8",
    );
    expect(config).toContain("professional-worldbuilding");
    expect(instructions).toContain("professional-worldbuilding");
  });
});
