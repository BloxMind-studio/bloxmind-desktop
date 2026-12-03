import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

const root = join(process.cwd(), ".agents", "skills", "geometry-z-fighting-fixer");
const skill = readFileSync(join(root, "SKILL.md"), "utf8");
const blender = readFileSync(join(root, "scripts", "blender_geometry_audit.py"), "utf8");
const luau = readFileSync(join(root, "assets", "geometry_audit.luau"), "utf8");

describe("geometry-z-fighting-fixer skill", () => {
  it("is packaged where OpenCode discovers skills", () => {
    expect(existsSync(join(process.cwd(), ".agents", "skills"))).toBe(true);
    expect(skill).toContain("name: geometry-z-fighting-fixer");
    expect(skill).toMatch(/^description: Use proactively/m);
  });

  it("covers every detection category in the brief", () => {
    for (const term of [
      "z-fighting",
      "duplicate",
      "intersection",
      "coplanar",
      "normal",
      "transparency",
      "floating",
    ]) {
      expect(skill.toLowerCase()).toContain(term.toLowerCase());
    }
    expect(skill).toContain("## Non-negotiables");
    expect(skill).toContain("## Workflow");
    expect(skill).toContain("## Report format");
  });

  it("states the smallest-safe-repair rule before any repair step", () => {
    const safety = skill.indexOf(
      "Never move an object or delete a face just to make an artifact disappear",
    );
    const repair = skill.indexOf("## Workflow");
    expect(safety).toBeGreaterThan(-1);
    expect(safety).toBeLessThan(repair);
    expect(skill.toLowerCase()).toContain("smallest modification");
    expect(skill.toLowerCase()).toContain("preserve intent");
    expect(skill.toLowerCase()).toContain("no safe automatic repair");
  });

  it("ships a working Blender bmesh/BVH inspector with guarded repairs", () => {
    for (const name of [
      "def audit(",
      "def _detect(",
      "def _plan(",
      "def _apply(",
      "def _validate(",
      "BVHTree.FromBMesh",
      "bmesh.ops.recalc_face_normals",
      "bmesh.ops.remove_doubles",
      "object_names",
      "rolled_back",
    ]) {
      expect(blender).toContain(name);
    }
    expect(blender).not.toContain("bpy.ops.object.delete");
    expect(blender).not.toContain("quit_blender");
  });

  it("ships a Studio module that audits, plans, applies and validates", () => {
    for (const name of [
      "function GeometryAudit.collectParts",
      "function GeometryAudit.audit",
      "function GeometryAudit.plan",
      "function GeometryAudit.apply",
      "function GeometryAudit.validate",
      "ZFixIntentional",
      "ZFixLayer",
      "Anchored",
      "return GeometryAudit",
    ]) {
      expect(luau).toContain(name);
    }
    // Destroy is only for an exact duplicate part, never a general cleanup.
    expect(luau.match(/Destroy\(\)/g)).toHaveLength(1);
    expect(luau).toContain("merge_duplicate_object");
  });

  it("is advertised to the agent", () => {
    const config = readFileSync(join(process.cwd(), "electron", "opencodeConfig.ts"), "utf8");
    const instructions = readFileSync(
      join(process.cwd(), "electron", "instructionFiles.ts"),
      "utf8",
    );
    expect(config).toContain("geometry-z-fighting-fixer");
    expect(instructions).toContain("geometry-z-fighting-fixer");
  });
});
