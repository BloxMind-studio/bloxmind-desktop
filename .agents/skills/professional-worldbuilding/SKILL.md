---
name: professional-worldbuilding
description: Use by default whenever creating, generating, extending or substantially modifying a Roblox map, Blender environment, level, town, city, forest, arena or simulator. Establishes professional environment-art standards: coherent visual direction, gameplay-derived scale, complete layouts, deliberate composition, materials and lighting, a staged quality-first pipeline, and a mandatory quality gate before reporting completion. Works alongside geometry-z-fighting-fixer for geometry correctness.
---

# Professional 3D Worldbuilding & Environment Quality Standard

## When this skill is active

Load it **before** planning any environment, not after the scene is already built. It applies to every substantially new or modified 3D environment in Roblox Studio or Blender. It does not replace `geometry-z-fighting-fixer` (run that for overlaps and normals) or `roblox-world-boundaries` (run that for sky, backdrop and sealed perimeters); follow all three when they apply, and treat this one as the planning and quality authority.

**Quality, scale, detail, coherence and playability outrank generation speed.** Never rush a scene to finish early.

## 1. Eliminate generic AI aesthetics

Never default to excessive neon lighting, random glowing outlines, unnecessary RGB colours, cyberpunk or sci-fi styling, floating geometric decorations, repeated cubes, empty platforms with scattered props, or emissive materials used as decoration.

- **User gave a style:** study and follow its architecture, materials, lighting, colour palette and composition. Introduce nothing from an unrelated aesthetic.
- **User gave no style:** derive a coherent direction from the environment's purpose (see `references/scale-and-style.md`). Make a deliberate design decision.
- Neon/emissive/bloom are permitted **only** when they serve the requested direction — signage, lamps, magical effects — never as a substitute for design.

## 2. Large-scale worldbuilding

Determine before drawing anything: player count, gameplay type, required playable area, movement speed, exploration distance, number of important locations, structures/landmarks, traversal routes and future expansion.

Scale comes from the player and the gameplay, never from an arbitrary number. The Roblox R15 character is ~5 studs tall; doors ~7 studs, corridors ~8, main roads 18–24, steps 1 stud. See `references/scale-and-style.md`.

A complete environment has depth: a city needs multiple streets, districts and landmarks; a forest needs terrain, paths, clearings and points of interest; a simulator needs multiple functional stations and room to move. A map should feel like a place, not a demonstration scene.

Use the planner to compute dimensions:

```bash
node SKILL_SCRIPTS/environment_plan.mjs plan '{"environment":"city","gameplay":"exploration","playerCount":12}'
```

The output carries derived width/depth, zones, landmarks, traversal, scale table, palette limits and warnings about undersized requests or generic styles. Follow it instead of picking round numbers.

## 3. Professional environment design

- **Composition:** visual hierarchy, focal points, balanced detail, natural transitions between zones, meaningful landmarks.
- **Architecture:** one coherent language, believable structural proportions, varied silhouettes, real structural elements instead of stacked primitives.
- **Materials:** intentional, consistent relationships; a controlled palette (at most 5 primary + 2 accents); surface detail for depth instead of material variety for its own sake.
- **Lighting:** deliberate direction, appropriate ambient, natural shadows, controlled contrast, no excessive bloom.
- **Details:** ground variation, vegetation where appropriate, props that tell a story, secondary architectural details, natural material transitions. Details support the environment; they are never random decoration.

## 4. Quality-first generation pipeline

Work through all seven stages, in order:

1. **Planning** — environment type, visual direction, world scale, gameplay requirements, locations, architectural language, constraints.
2. **Layout** — boundaries, zones, structures, player routes, landmarks, distances. No asset generation yet.
3. **Structural generation** — major architecture, terrain, roads and environment geometry at player scale.
4. **Detail generation** — secondary geometry, props, storytelling, materials and surface detail.
5. **Visual refinement** — composition, lighting, material quality, proportions, consistency.
6. **Quality inspection** — empty/unfinished areas, repetition, poor proportions, inconsistent architecture, weak composition, unnecessary decoration, missing gameplay spaces, performance.
7. **Final refinement** — fix every important issue, then inspect again.

Do not skip stages 2, 6 or 7 to finish faster.

## 5. Player-centric design

Validate at gameplay level, not just from above: character-to-building proportions, door/stair dimensions, road widths, walkable surfaces, jump distances, camera visibility, circulation, multiplayer congestion and access to important areas. Use the scale table from the planner and the reference file. If a space only works from a bird's-eye view, it is not finished.

## 6. Quality vs performance

Optimise intelligently, not destructively: reuse and instance assets, control mesh complexity, use LOD where supported, use efficient collision geometry, avoid redundant objects/scripts. Preserve visual detail where it matters. Respect Roblox rendering, memory and streaming constraints, but never simplify a scene blindly to hit an object count or a generation deadline.

## 7. Adaptive generation depth

A simple request does not license a simplistic result. "Simple village" means simple architecture with a complete, coherent village — not three huts on a plate. Distinguish simple *style*, small *footprint* and low geometric *complexity* from low *quality*. With no size or detail constraint, use professional production defaults appropriate to the environment.

## 8. Mandatory quality gate

Before declaring any environment complete, run the gate:

```bash
node SKILL_SCRIPTS/environment_plan.mjs quality '{"brief":{...},"scene":{"zones":[...],"objects":[...],"materials":[...],"lighting":{...},"playable":true,"geometry":{"unresolvedCritical":0}}}'
```

The scene description should reflect what was actually generated. The gate scores generic aesthetics, floating decoration, primitive repetition, player scale, empty zones, landmark composition, material palette, lighting, playability and unresolved geometry issues. Require `passed: true` and `score >= 70`. Any critical finding must be fixed and rechecked before reporting completion.

Then answer these ten questions explicitly to yourself:

1. Does it match the requested visual direction?
2. Does it avoid generic AI aesthetics?
3. Is the scale appropriate?
4. Are player proportions correct?
5. Is the layout complete and coherent?
6. Does it contain meaningful environmental details?
7. Are materials and lighting intentional?
8. Are there unfinished or empty areas?
9. Is it playable at player level?
10. Is performance considered without sacrificing needed quality?

If an important answer is no, return to stage 7 before reporting completion.

## Coordination with other skills

- `geometry-z-fighting-fixer`: after generation, audit overlaps/normals and fix critical geometry before the quality gate.
- `roblox-world-boundaries`: apply it to every map so the world has a themed sky, distant backdrop and sealed perimeter.
- `animate-roblox-characters`: only for R6/R15 animation requests.

This skill owns planning, scale, aesthetics and the final quality decision. The others own their specific technical checks; never let their advice reduce the scale or completeness required here.

## Final report

State the environment type and style direction, derived dimensions and player-count basis, number of zones and landmarks, what the quality gate reported (score and remaining issues), and what was inspected at player level.
