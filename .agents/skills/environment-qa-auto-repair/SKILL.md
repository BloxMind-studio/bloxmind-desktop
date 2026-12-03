---
name: environment-qa-auto-repair
description: Use after building or editing a 3D environment in Blender. Inspect and repair reversed signage, blocked or interior entrances, building-road intersections, z-fighting, wrong orientation, floating/buried objects and road/sidewalk breaks, then re-validate before export. Blender-first, preserve quality, never simplify or blindly move geometry.
---

# Professional 3D Environment Quality Assurance & Auto-Repair

## Purpose

Eliminate recurring structural, geometric, placement, orientation and visual-quality defects in AI-generated Roblox/Blender environments. This is an **actual technical workflow with validation and repair**, not a prompt that asks for better models.

## Blender-first production pipeline

For complex maps, cities, buildings or detailed environments: prefer **Blender** as primary construction; use **Blender Python API (bpy)** to create, organize, inspect and repair geometry; **export to Roblox** through the existing Blender-to-Roblox pipeline; don't bypass Blender to generate everything in Roblox Studio when the Blender workflow applies. Use **Roblox Studio** for importing, integration, testing and final validation. Reuse existing app systems; don't create duplicate Blender automation. (See `blender-first-tool-routing`.) This skill doesn't change export format; it keeps **Blender-to-Roblox compatibility**.

## Geometry intersection detection & repair

Detect and repair unintended: building↔road/sidewalk/terrain/building intersections, overlapping walls/floors/ceilings, objects buried inside others, floating or ground-penetrating objects, unintended overlapping surfaces. Use **bounding-box checks**, **spatial indexing / BVH**, **ray casting** for ground/surface placement, **mesh intersection checks** where needed, and **minimum clearance/tolerance**. **Not every intersection is wrong** — connected walls, architectural assemblies and intentional overlaps stay. Don't blindly move/separate everything.

## Z-fighting & material separation

Detect duplicate or nearly coplanar faces, overlapping surfaces with different materials, duplicate geometry. Apply **controlled surface offsets**, remove only unnecessary duplicate faces, preserve intended material boundaries and architectural detail. **Geometry-based validation**, not random material changes. See `geometry-z-fighting-fixer` for face-level repairs; this skill adds structural placement. 

## Signage & text orientation validation

Fix signs/text appearing backwards or inward. Examples: hospital sign visible only from behind, building names facing walls, store signs facing interiors, mirrored/invisible decals. Implement **surface-normal**, **object rotation / forward-axis**, **front/back**, **camera-visibility**, **text orientation**, and **SurfaceGui / BillboardGui / Decal / Texture** checks (Roblox). Every sign needs a clear intended viewing direction. Before finalizing:

1. Identify the public-facing entrance / main facade.
2. Determine intended viewing direction.
3. Align the sign's front toward street/viewer.
4. Verify readable from intended position.
5. Verify not embedded in the wall.
6. Verify not mirrored/reversed.

Never assume local forward equals sign direction. In the QA module use `front_normal` + `view_direction`; a dot < −0.5 is `reversed_signage`, a dot < 0.5 is `orientation`, contained-in-wall is `embedded_signage`, missing view is flagged.

## Building entrances & architectural placement

Prevent entrances/doors/windows inside buildings. Detect exterior bounds, intended public facade, door exterior placement, blocked entrances, entrance clearance for Roblox characters, sidewalk connection to entrances, door accessibility, buried entrances. Use **ray casting** and spatial checks. In the module: `buried_entrance`, `blocked_entrance`, `entrance_access`. Repair `move_door_exterior` with `clearance`, never into the wall.

## Road, sidewalk & building integration

Coherent infrastructure. Roads must not pass through buildings; sidewalks connect streets/entrances; buildings sit on foundations; intersections align; curbs/sidewalks don't penetrate; parking connects to roads; street furniture doesn't block pedestrian/vehicle paths. Consistent tolerances and coordinate systems. Module: `building_intersection`, `road_sidewalk`, `overlapping_surface`. Repair `move_min` (minimal horizontal separation, keep on ground), `offset_layer` (tiny z-layer), `drop_to_ground`, `lift_to_ground`.

## Automated scene quality inspection

Before declaring complete, run a validation pass producing a structured report: geometry intersections, z-fighting risks, incorrect orientations, reversed/inaccessible signage, buried/blocked entrances, floating/buried objects, road/sidewalk connectivity, missing architectural components, player accessibility. Severity:

- **critical**: breaks navigation / important geometry unusable
- **high**: visible structural or architectural defects
- **medium**: noticeable alignment/placement problems
- **low**: minor visual imperfections

`report(scene)` returns `issue_count`, `critical`, `high`, `issues`. Sorted by severity.

## Automatic repair loop

1. Inspect. 2. Detect & classify. 3. Find actual cause. 4. Repair affected objects without damaging unrelated geometry. 5. **Re-run** checks. 6. Repeat until critical & high resolved or documented limitation. **Never claim fixed without verifying.** Maintain a **repair log**. `run_repair_loop(scene, max_iterations=4)` returns `(scene, repair_log, final_issues)`. Only safe fixes are applied; ambiguous cases are left and reported.

## Preserve existing quality

Do **not** simplify the environment, delete architectural detail, replace complex buildings with cubes, randomly rotate/reposition, or sacrifice quality for speed. Preserve materials, textures, proportions and architecture. Intentional geometry (`intentional: true`) isn't auto-moved. Don't claim a check you didn't run.

## Technical implementation

Reuse existing Blender integration; don't duplicate. Modular validation & repair. `scripts/environment_qa.py`: `audit`, `apply_repairs`, `run_repair_loop`, `report`, `Scene`, plus `_from_blender` for bpy. Inside Blender, object `qa_kind` / `qa_intentional`. It runs pure without Blender for testing. Checks splittable between Blender and post-import Studio; after import re-validate. Run `python -m unittest discover -s python_tests`. Test scenes in `tests/`.

## Blender-to-Roblox export compatibility

Preserve existing export. Don't reduce geometry to pass checks. Validate after export/import in Studio (`execute_luau`). Re-run QA on imported result; report remaining limitations.

## Final acceptance criteria

1. Reversed signs detected & corrected. 2. Entrances on accessible exterior facades. 3. Building↔road intersections detected & repaired. 4. Z-fighting detected & handled. 5. Alignment & placement checked. 6. Repairs re-verified. 7. Blender-to-Roblox export preserved. 8. Automated tests demonstrate it. **Implement, integrate, demonstrate — don't only document.**
