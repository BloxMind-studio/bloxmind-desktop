import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

const skillsRoot = join(process.cwd(), ".agents", "skills");

/** The external skills vendored from SyphoDev-yt/roblox-ai-skills. */
const vendored = [
  "create-roblox-game",
  "game-feasibility",
  "obsidian-brain",
  "roblox-3d-model",
  "roblox-animation",
  "roblox-build-orchestrator",
  "roblox-code",
  "roblox-cutscene",
  "roblox-game-health",
  "roblox-game-ideas",
  "roblox-liveops",
  "roblox-map",
  "roblox-market-research",
  "roblox-sfx",
  "roblox-skills-setup",
  "roblox-texture-gen",
  "roblox-ui",
  "roblox-vfx",
];

/** BloxMind's own skills. A vendored name must never replace one of these. */
const appSkills = [
  "animate-roblox-characters",
  "blender-first-tool-routing",
  "environment-qa-auto-repair",
  "geometry-z-fighting-fixer",
  "professional-worldbuilding",
  "roblox-audio-ui-assets",
  "roblox-game-development",
  "roblox-game-publishing",
  "roblox-game-testing",
  "roblox-performance-mobile",
  "roblox-world-boundaries",
];

function readSkill(folder: string): string {
  return readFileSync(join(skillsRoot, folder, "SKILL.md"), "utf8");
}

describe("vendored SyphoDev skills", () => {
  it("ships every pack skill as a discoverable SKILL.md folder", () => {
    const folders = readdirSync(skillsRoot, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);

    for (const skill of vendored) {
      expect(folders, `${skill} folder`).toContain(skill);
      expect(existsSync(join(skillsRoot, skill, "SKILL.md")), `${skill} SKILL.md`).toBe(true);
      const content = readSkill(skill);
      expect(content, `${skill} name`).toContain(`name: ${skill}`);
      expect(content, `${skill} description`).toMatch(/^description:/m);
    }
  });

  it("keeps vendored names separate from the app's own skills", () => {
    for (const skill of vendored) {
      expect(appSkills).not.toContain(skill);
    }
  });

  it("points every vendored skill at the BloxMind adapter instead of a second toolchain", () => {
    for (const skill of vendored) {
      const content = readSkill(skill);
      expect(content, `${skill} adapter`).toContain("**BloxMind adapter.**");
      expect(content, `${skill} setup detour`).not.toContain("First time on this machine?");
      expect(content, `${skill} restore path`).toContain("roblox-ai-skills");
    }
  });

  it("adapts texture generation away from Claude Code's ToolSearch", () => {
    const content = readSkill("roblox-texture-gen");
    expect(content).toContain("Ignore the `ToolSearch` block");
    expect(content).toContain("bloxmind_tools");
  });

  it("adapts the orchestrator away from ~/.claude/agents", () => {
    const content = readSkill("roblox-build-orchestrator");
    expect(content).toContain("~/.claude/agents");
    expect(content).toContain("subagents");
  });

  it("tells the setup skill not to install Rojo or write LOCAL.md", () => {
    const content = readSkill("roblox-skills-setup");
    expect(content).toContain("already installs this pack");
    expect(content).toContain("do not write");
    expect(content).toContain("`LOCAL.md`");
    expect(content).not.toContain("First time on this machine?");
  });

  it("keeps the pack's licence and third-party notices beside the skills", () => {
    const licence = readFileSync(join(skillsRoot, "roblox-ai-skills-LICENSE.txt"), "utf8");
    const notices = readFileSync(
      join(skillsRoot, "roblox-ai-skills-THIRD_PARTY_NOTICES.txt"),
      "utf8",
    );
    expect(licence).toContain("SyphoDev");
    expect(licence).toContain("free licence");
    expect(notices.length).toBeGreaterThan(1_000);
  });
});

describe("roblox-ai-skills adapter", () => {
  const skill = readSkill("roblox-ai-skills");

  it("declares itself as the pack adapter and lists the pack", () => {
    expect(skill).toContain("name: roblox-ai-skills");
    expect(skill).toMatch(/^description: BloxMind adapter/m);
    for (const name of ["roblox-code", "roblox-map", "roblox-ui", "roblox-3d-model"]) {
      expect(skill).toContain(name);
    }
  });

  it("teaches the BloxMind toolchain and the translation rules", () => {
    for (const term of [
      "Studio MCP",
      "bloxmind_tools",
      "bloxmind_luau",
      "bloxmind_run_tests",
      "Blender MCP",
      "No Rojo",
      "No silent",
      "Keep scene fixes general",
    ]) {
      expect(skill).toContain(term);
    }
  });

  it("names the tools that replace the pack's disk and CLI steps", () => {
    for (const tool of [
      "bloxmind_geometry_qa",
      "bloxmind_lighting",
      "bloxmind_materials",
      "bloxmind_release_checklist",
      "bloxmind_audio",
      "bloxmind_ui",
      "bloxmind_performance_check",
      "bloxmind_checkpoint",
      "bloxmind_undo",
      "bloxmind_redo",
    ]) {
      expect(skill).toContain(tool);
    }
  });
});
