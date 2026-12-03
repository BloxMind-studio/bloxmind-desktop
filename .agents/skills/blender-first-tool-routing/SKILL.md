---
name: blender-first-tool-routing
description: Use before any 3D creation task. Choose the modeling environment and tools first: complex maps, cities, buildings, architecture, terrain and scene assembly are Blender-first, then export to Roblox; Roblox-native scripting uses Studio; use both when modeling plus gameplay. Never assume Roblox Studio is the default for every map, and never silently fall back to Studio if Blender fails.
---

# Intelligent 3D Tool Routing & Blender-First Workflow

## Objective

Before generating anything in 3D, inspect available tools and decide where the work happens. BloxMind already opens Blender, runs Blender Python (bpy) through its MCP, exports models through the existing pipeline, and works in Roblox Studio. **The agent must not ignore Blender and build everything in Roblox Studio.**

## Blender-first architecture

For complex 3D environment generation — large cities, open-world maps, complex environments, detailed buildings, architectural scenes, large asset collections, detailed terrain — Blender is the primary modeling and scene-construction environment. Workflow:

1. **Plan** the environment.
2. **Open Blender** with `bloxmind_open_blender`.
3. **Create** the scene with Blender Python (bpy) and modeling tools.
4. **Organize** geometry, collections and hierarchy.
5. **Apply** materials and lighting.
6. **Validate** (`geometry-z-fighting-fixer`, `environment-qa-auto-repair`, `professional-worldbuilding`).
7. **Optimize** geometry for Roblox.
8. **Export** using the existing BloxMind model/export pipeline.
9. **Import or deliver** to Roblox Studio.
10. **Validate** the imported result.

## Tool selection rules

Inspect available tools and integrations first. **Use Blender when:** complex geometry, architectural modeling, large scenes, detailed modeling and scene organization are needed. **Use Roblox Studio directly when:** the task is Roblox gameplay scripting, server-side systems, Roblox-specific interactions/mechanics, or editing existing Roblox-native objects. **Use both** when modeling in Blender plus implementing gameplay in Roblox Studio. Never assume Roblox Studio is the default creation environment for every map request.

## Mandatory workflow decision

Before executing, internally determine:

- Which environment performs the modeling?
- Which tools are available?
- Is Blender integration operational (`bloxmind_open_blender`, Blender MCP Python)?
- Is the existing export pipeline operational?
- Which operations must happen in Roblox Studio?

For complex 3D environment tasks choose Blender unless there is a concrete technical reason not to.

## Existing integration preservation

Inspect the app and identify the Blender launch mechanism, scripting interface, scene generation, export, Roblox import/delivery, and agent tool routing. **Reuse them.** Do not create duplicate integrations, replace working export, introduce an unrelated Blender automation system, or bypass app architecture. BloxMind's relevant pieces: `bloxmind_open_blender`, Blender MCP, `electron/services/BlenderTools.ts`, model upload to `~/BloxMind/Models`, and Studio MCP `execute_luau`.

## Failure handling

If Blender can't be opened or export fails: inspect the actual error, attempt safe recovery, explain. **Do not silently switch to Roblox Studio.** Only use Studio as an alternative if the task can reasonably be completed there and it's authorized. Say plainly which environment was actually used.

## Execution transparency

Before generation, give a short plan: modeling environment and reason, export destination, validation steps. After execution report: was Blender actually used, scene created, export succeeded, Roblox import succeeded, remaining limitations. **Never claim Blender if work was done in Studio.**

## Routing decision

A concrete decision can be computed with `route3DRequest` (`src/lib/toolRouting.ts`), which returns `modelingEnvironment`, `reasons`, `exportDestination`, `useStudioFor`, `validationSteps`, `executionPlan`. The app's agent prompt applies the same rules.

## Testing scenarios

1. **Detailed open-world city** → Blender modeling, then Roblox export.
2. **Complex medieval castle** → Blender modeling, then Roblox export.
3. **Roblox currency and player-data system** → Roblox Studio scripting.
4. **Detailed city with working traffic lights and interactive doors** → Blender for environment, Roblox Studio for gameplay.
