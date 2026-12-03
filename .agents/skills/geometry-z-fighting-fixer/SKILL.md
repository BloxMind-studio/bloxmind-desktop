---
name: geometry-z-fighting-fixer
description: Use proactively whenever creating, generating, extending, importing or repairing 3D geometry in Roblox Studio or Blender. Detects z-fighting, duplicate faces/vertices/objects, unintended intersections, coplanar surfaces, inverted normals, transparency conflicts and floating geometry, then applies only the smallest safe repair and validates it. Not for Luau gameplay code (roblox-game-development), world dressing (roblox-world-boundaries), or character animation (animate-roblox-characters).
---

# 3D Geometry & Z-Fighting Auto-Fixer

## When to load this skill

Load it **before** generating or changing any 3D environment, not only after the user complains about a visual artifact:

- after a Blender mesh is generated, imported or modified
- after a Roblox map is generated, extended or dressed
- before reporting a 3D task complete
- whenever the user mentions flicker, z-fighting, doubled surfaces, strange shading, transparent layers or floating parts

It works alongside the other 3D skills: keep `professional-worldbuilding` for planning and the final quality decision, `roblox-world-boundaries` for the world's sky/backdrop/perimeter, `animate-roblox-characters` for rigs, and this one for the geometry correctness underneath them. Fixing geometry never reduces the scale or completeness that worldbuilding requires.

## Non-negotiables

1. **Find the cause before changing anything.** Never move an object or delete a face just to make an artifact disappear.
2. **Smallest modification that fixes the issue.** Prefer removing an exact duplicate over offsetting a surface; prefer recalculating a normal over rebuilding a mesh.
3. **Preserve intent.** Dimensions, materials, textures, UVs, modifiers, hierarchy, collision settings and named/user-authored structures stay untouched. Mark intentional layered designs with `zfix_intentional` (Blender) or the `ZFixIntentional` attribute (Studio), and they are never auto-removed.
4. **Inspect first, repair second.** Run an inspection call, read the report, choose the issue ids to fix, then call repair. Only `apply=True` (Blender) / `GeometryAudit.apply` (Studio) mutates the scene.
5. **Validate after every repair.** Reinspect the affected geometry. If a new critical issue appears or an intentional object changed, roll back and report the problem instead of guessing again.
6. **Report manual cases honestly.** If no safe automatic repair exists, leave the geometry alone and explain exactly what a human must decide.

## Severity

| Severity | Issue types | Action |
| --- | --- | --- |
| critical | `z_fighting`, inverted `normal` | Repair automatically when a safe rule exists; otherwise stop and report |
| warning | `duplicate_face`, `duplicate_vertex`, `duplicate_object`, `intersection`, `transparency` | Repair only exact, provably redundant geometry; otherwise report |
| info | `coplanar`, `floating` | Preserve by default; mention only when it affects the result |

## Workflow

1. **Inspect the generated scene.** Use an incremental check on just the objects/parts you created or changed; use a full-scene check when the user asks for one or when the artifact's source is unknown.
2. **Detect.** Use the bundled scripts below; do not eyeball a scene with hundreds of faces.
3. **Classify** each issue with the severity table.
4. **Choose the strategy.** Read `repairs` and `manual`; never approve a repair whose reason you cannot explain.
5. **Apply** only the chosen repairs.
6. **Validate** with the returned `validation` block; require `passed: true` before saying the scene is clean.
7. **Report** using the template at the end.

## Blender

Resolve the installed skill directory at runtime; never paste a developer's absolute path. Use the Blender MCP tool that executes Python in the open, interactive Blender process (commonly `execute_blender_code`; discover the tool rather than hard-coding a name). Do not use `--background` or a disposable Blender process.

```python
import sys
sys.path.insert(0, SKILL_SCRIPTS_DIRECTORY)
from blender_geometry_audit import audit

__result__ = audit(object_names=["Tree_1", "Tree_2"])   # inspect only
# After reviewing __result__["issues"] and the repair ids:
__result__ = audit(apply=True, issue_ids=[i["id"] for i in chosen])
```

`scripts/blender_geometry_audit.py` uses bmesh and `BVHTree` for spatial intersection tests. It detects:

- duplicate vertices and faces, coincident/coplanar overlapping faces
- z-fighting between surfaces that compete for depth
- mesh intersections between separate objects
- inverted normals
- overlapping transparent materials
- floating objects disconnected from the ground and from other geometry

Automatic repairs are limited to removing an exact duplicate face, merging duplicate vertices, recalculating flipped normals, separating a deliberately layered face by 0.001 units, and deleting a byte-identical duplicate object with no children or constraints. Anything else returns `manual`. UV layers, materials, modifiers and object hierarchy are not rewritten. If validation fails, the module restores the pre-repair snapshot and returns `rolled_back: true`.

Useful object/face custom properties: `zfix_intentional` (bool, object) and `zfix_layer` (int, face or object) for deliberate overlays.

## Roblox Studio

Discover Studios, select by Studio ID + Place ID, and pass `studio_id` on every tool call. Use `execute_luau` with `datamodel_type: "Edit"` (fall back to Server/Client only while a playtest is running), and never call `set_active_studio`.

Paste `assets/geometry_audit.luau` into the script, then:

```lua
local GeometryAudit = (module source)
local parts = GeometryAudit.collectParts(workspace)
local report = GeometryAudit.audit(parts)
return report
```

After reviewing `report.issues`, apply only chosen repairs:

```lua
local applied = GeometryAudit.apply(parts, chosenRepairs)
return { applied = applied, validation = GeometryAudit.validate(beforeParts, GeometryAudit.collectParts(workspace), issues) }
```

The Studio module checks CFrame, Size, orientation, material and transparency for exact duplicates; compares AABBs with rotation applied for coplanar exterior faces and intersections; flags transparency overlaps and floating parts; and honours explicit normal data when supplied. It respects anchored parts, `CanCollide`, children and the `ZFixIntentional` attribute. Only exact duplicate parts and explicitly layered (via `ZFixLayer`) overlays are repaired automatically; faces cannot be deleted from a Roblox Part, so those cases are reported as manual.

## Performance

- Default to `object_names` / a filtered part list for geometry you just created. Do not rescan the whole scene after every minor operation.
- Run a full-scene `audit()` when requested, after a bulk import, or once before final handoff.
- Blender uses BVH overlap tests; Studio uses AABB prefilters before detailed comparisons. Keep the filtered list small.

## Report format

Return a short block with: number of issues, issue types, affected objects, repairs performed, remaining issues, and whether validation passed. Example:

```
Geometry audit: 4 issues (z_fighting, duplicate_face, floating).
Fixed: removed 2 duplicate faces on Oak_1; recalculated 1 inverted normal on Trunk_3.
Manual: Tree_7 floats 3 studs above ground — reposition by hand.
Validation: passed (no new critical issues, intentional parts unchanged).
```
