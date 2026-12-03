import { describe, expect, it } from "vitest";
import {
  applyRepairs,
  auditAndRepair,
  detectGeometryIssues,
  type Face,
  type GeometryObject,
  type Issue,
  planRepairs,
  type Scene,
  validateRepairs,
} from "../lib/geometryAudit";

const quad = (
  id: string,
  y: number,
  x0 = 0,
  x1 = 4,
  z0 = 0,
  z1 = 4,
  extra: Partial<Face> = {},
): Face => ({
  id,
  vertices: [
    { x: x0, y, z: z0 },
    { x: x0, y, z: z1 },
    { x: x1, y, z: z1 },
    { x: x1, y, z: z0 },
  ],
  ...extra,
});

const object = (
  id: string,
  faces: Face[],
  extra: Partial<GeometryObject> = {},
): GeometryObject => ({
  id,
  kind: "part",
  position: { x: 0, y: 0, z: 0 },
  size: { x: 4, y: 0, z: 4 },
  faces,
  ...extra,
});

const ofType = (issues: readonly Issue[], type: Issue["type"]) =>
  issues.filter((issue) => issue.type === type);

describe("geometry audit detection", () => {
  it("finds coplanar overlapping faces that will z-fight", () => {
    const scene: Scene = {
      objects: [
        object("floor", [quad("f1", 0, 0, 4, 0, 4)]),
        object("overlay", [quad("f2", 0, 2, 6, 2, 6)]),
      ],
    };

    const issues = detectGeometryIssues(scene);
    expect(ofType(issues, "z_fighting")).toHaveLength(1);
    expect(ofType(issues, "z_fighting")[0].severity).toBe("critical");
    expect(ofType(issues, "z_fighting")[0].faces).toEqual(["f1", "f2"]);
  });

  it("finds duplicate faces and duplicate objects separately", () => {
    const face = quad("f1", 0);
    const other = quad("f3", 0, 10, 14, 10, 14);
    const scene: Scene = {
      objects: [
        object("a", [face, { ...face, id: "f2" }]),
        object("b", [other, { ...other, id: "f4" }]),
      ],
    };

    const issues = detectGeometryIssues(scene);
    expect(ofType(issues, "duplicate_face").length).toBeGreaterThanOrEqual(1);
    expect(ofType(issues, "duplicate_object")).toHaveLength(1);
  });

  it("finds inverted normals without treating correct ones as errors", () => {
    const scene: Scene = {
      objects: [
        object("a", [quad("good", 0, 0, 2, 0, 2, { normal: { x: 0, y: 1, z: 0 } })]),
        object("b", [quad("bad", 0, 4, 6, 4, 6, { normal: { x: 0, y: -1, z: 0 } })]),
      ],
    };

    const issues = ofType(detectGeometryIssues(scene), "normal");
    expect(issues).toHaveLength(1);
    expect(issues[0].faces).toEqual(["bad"]);
  });

  it("flags transparency overlaps as warnings, not critical z-fighting", () => {
    const scene: Scene = {
      objects: [
        object("glass", [quad("g", 0, 0, 2, 0, 2, { transparency: 0.5 })]),
        object("base", [quad("b", 0, 1, 3, 1, 3)]),
      ],
    };

    const issues = detectGeometryIssues(scene);
    expect(ofType(issues, "transparency")).toHaveLength(1);
    expect(ofType(issues, "z_fighting")).toHaveLength(0);
  });

  it("finds intersecting and floating geometry", () => {
    const scene: Scene = {
      objects: [
        object("ground", [quad("g", 0), quad("g2", 3)]),
        object("inside", [quad("i", 1, 1, 2, 1, 2), quad("i2", 2, 1, 2, 1, 2)], {
          position: { x: 1, y: 0, z: 1 },
          size: { x: 2, y: 2, z: 2 },
        }),
        object("float", [quad("f", 9, 20, 22, 20, 22)]),
      ],
    };

    const issues = detectGeometryIssues(scene);
    expect(ofType(issues, "intersection").some((issue) => issue.objects.includes("inside"))).toBe(
      true,
    );
    expect(ofType(issues, "floating").map((issue) => issue.objects[0])).toContain("float");
  });

  it("leaves intentional layered designs alone", () => {
    const scene: Scene = {
      objects: [
        object("floor", [quad("f", 0, 0, 4, 0, 4)], { intentional: true }),
        object("rug", [quad("r", 0, 1, 3, 1, 3)], { intentional: true }),
      ],
    };

    const issues = detectGeometryIssues(scene);
    expect(ofType(issues, "z_fighting")).toHaveLength(0);
    expect(ofType(issues, "coplanar")).toHaveLength(1);
  });
});

describe("geometry audit repair", () => {
  it("removes one duplicate face and keeps the other", () => {
    const face = quad("f1", 0);
    const scene: Scene = { objects: [object("a", [face, { ...face, id: "f2" }])] };
    const issues = detectGeometryIssues(scene);
    const repairs = planRepairs(scene, issues);
    const after = applyRepairs(scene, repairs);

    expect(repairs).toContainEqual(
      expect.objectContaining({ type: "remove_duplicate_face", faceID: "f2" }),
    );
    expect(after.objects[0].faces).toHaveLength(1);
    expect(after.objects[0].faces[0].id).toBe("f1");
  });

  it("merges an exact duplicate object but never an intentional one", () => {
    const scene: Scene = {
      objects: [
        object("keep", [quad("a", 0)], { material: "Stone" }),
        object("copy", [quad("b", 0)], { material: "Stone" }),
        object("deliberate", [quad("c", 0)], { material: "Stone", intentional: true }),
      ],
    };
    const issues = detectGeometryIssues(scene);
    const repairs = planRepairs(scene, issues);
    const after = applyRepairs(scene, repairs);

    expect(
      repairs.some((repair) => repair.type === "manual" && repair.objectID === "deliberate"),
    ).toBe(true);
    expect(after.objects.map((entry) => entry.id)).toEqual(["keep", "deliberate"]);
  });

  it("recalculates an inverted normal using the geometric one", () => {
    const scene: Scene = {
      objects: [object("a", [quad("f", 0, 0, 2, 0, 2, { normal: { x: 0, y: -1, z: 0 } })])],
    };
    const repairs = planRepairs(scene, detectGeometryIssues(scene));
    const after = applyRepairs(scene, repairs);

    expect(repairs[0].type).toBe("recalculate_normal");
    expect(after.objects[0].faces[0].normal).toEqual({ x: 0, y: 1, z: 0 });
  });

  it("separates a layered overlay by the smallest safe distance", () => {
    const scene: Scene = {
      objects: [
        object("base", [quad("base", 0, 0, 2, 0, 2)]),
        object("decal", [quad("decal", 0, 0.5, 1.5, 0.5, 1.5, { layer: 1 })]),
      ],
    };
    const issues = detectGeometryIssues(scene);
    const repairs = planRepairs(scene, issues);
    const after = applyRepairs(scene, repairs);

    expect(repairs[0].type).toBe("offset_layer");
    expect(repairs[0].faceID).toBe("decal");
    expect(after.objects[0].faces[0].vertices[0].y).toBe(0);
    expect(after.objects[1].faces[0].vertices[0].y).toBeCloseTo(0.001);
  });

  it("leaves geometry untouched when a safe repair is impossible", () => {
    const scene: Scene = {
      objects: [
        object("a", [quad("a", 0, 0, 2, 0, 2, { transparency: 0.4 })]),
        object("b", [quad("b", 0, 1, 3, 1, 3)]),
      ],
    };
    const repairs = planRepairs(scene, detectGeometryIssues(scene));
    const after = applyRepairs(scene, repairs);

    expect(repairs.every((repair) => repair.type === "manual")).toBe(true);
    expect(after).toEqual(scene);
  });
});

describe("geometry audit validation", () => {
  it("passes after a clean repair and preserves materials and intentional objects", () => {
    const face = quad("f1", 0, 0, 2, 0, 2, { material: "Grass" });
    const scene: Scene = {
      objects: [
        object("a", [face, { ...face, id: "f2" }], { material: "Grass", intentional: true }),
      ],
    };
    const result = auditAndRepair(scene);

    expect(result.repairs[0].type).toBe("manual");
    expect(result.validation.preservedMaterials).toBe(true);
    expect(result.validation.preservedIntentional).toBe(true);
    expect(result.validation.introduced).toEqual([]);
  });

  it("does not introduce a new artifact while fixing a duplicate", () => {
    const face = quad("f1", 0, 0, 2, 0, 2);
    const scene: Scene = { objects: [object("a", [face, { ...face, id: "f2" }])] };
    const issues = detectGeometryIssues(scene);
    const repairs = planRepairs(scene, issues);
    const after = applyRepairs(scene, repairs);
    const validation = validateRepairs(scene, after, issues);

    expect(validation.passed).toBe(true);
    expect(validation.remaining).toEqual([]);
    expect(validation.introduced).toEqual([]);
  });

  it("keeps intentional geometry byte-for-byte through a repair", () => {
    const intentional = object("wall", [quad("w", 0, 0, 2, 0, 2, { material: "Brick" })], {
      intentional: true,
      material: "Brick",
    });
    const face = quad("d1", 0, 4, 6, 4, 6);
    const scene: Scene = {
      objects: [intentional, object("decor", [face, { ...face, id: "d2" }])],
    };
    const result = auditAndRepair(scene);

    expect(result.scene.objects.find((entry) => entry.id === "wall")).toEqual(intentional);
    expect(result.validation.preservedIntentional).toBe(true);
  });
});
