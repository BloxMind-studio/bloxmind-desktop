import { homedir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
  createOpenCodeConfig,
  skillDirectories,
  studioMcpCommand,
  withBlender,
} from "../../electron/opencodeConfig";

const broker = { url: "http://127.0.0.1:43210/mcp" };

describe("Studio MCP command", () => {
  it("resolves cmd.exe through ComSpec instead of PATH on Windows", () => {
    expect(
      studioMcpCommand("win32", {
        localAppData: "C:\\Users\\User\\AppData\\Local",
        comSpec: "C:\\WINDOWS\\system32\\cmd.exe",
      }),
    ).toEqual([
      "C:\\WINDOWS\\system32\\cmd.exe",
      "/c",
      "C:\\Users\\User\\AppData\\Local\\Roblox\\mcp.bat",
    ]);
  });

  it("falls back to SystemRoot, then C:\\Windows, when ComSpec is missing", () => {
    expect(studioMcpCommand("win32", { systemRoot: "D:\\Windows" })[0]).toBe(
      "D:\\Windows\\System32\\cmd.exe",
    );
    expect(studioMcpCommand("win32")[0]).toBe("C:\\Windows\\System32\\cmd.exe");
  });

  it("keeps the direct StudioMCP binary on macOS", () => {
    expect(studioMcpCommand("darwin")).toEqual([
      "/Applications/RobloxStudio.app/Contents/MacOS/StudioMCP",
    ]);
  });
});

describe("OpenCode configuration", () => {
  it("does not install third-party authentication plugins by default", () => {
    expect(createOpenCodeConfig(broker)).not.toHaveProperty("plugin");
  });

  it("keeps automatic context compaction enabled", () => {
    expect(createOpenCodeConfig(broker).compaction).toEqual({ auto: true });
  });

  it("organizes the brief around capabilities, skills and working rules", () => {
    const prompt = createOpenCodeConfig(broker).agents.studio.prompt;

    // Includes the Models folder rule and the skill list, both spelled out, plus
    // the Studio tool limits. The cap keeps the brief from turning into a manual.
    expect(prompt.trim().split(/\s+/).length).toBeLessThanOrEqual(880);
    for (const section of [
      "## Environment",
      "## Skills",
      "## Tools",
      "## Working style",
      "## 3D and Blender",
    ]) {
      expect(prompt).toContain(section);
    }
    for (const skill of [
      "roblox-game-development",
      "roblox-world-boundaries",
      "animate-roblox-characters",
      "geometry-z-fighting-fixer",
      "professional-worldbuilding",
    ]) {
      expect(prompt).toContain(skill);
    }
    expect(prompt).toMatch(/inspect before editing/i);
    expect(prompt).toContain("smallest coherent change");
    expect(prompt).toContain("verification level");
    expect(prompt).toContain("stop retrying");
    expect(prompt).toContain("pass studio_id");
    expect(prompt).toContain("never call set_active_studio");
  });

  it("makes Blender the default for 3D assets but not for code or UI", () => {
    const prompt = createOpenCodeConfig(broker).agents.studio.prompt;

    expect(prompt).toContain("Prefer Blender for 3D assets");
    expect(prompt).toContain("higher quality than Studio primitives");
    expect(prompt).toContain("never use Blender for Luau logic, UI");
    expect(prompt).toContain("tiny throwaway test pieces");
  });

  it("requires maps to close their world instead of ending in empty space", () => {
    const prompt = createOpenCodeConfig(broker).agents.studio.prompt;

    expect(prompt).toContain("roblox-world-boundaries");
    expect(prompt).toContain("distant backdrop");
    expect(prompt).toContain("sealed perimeter");
    expect(prompt).toContain("never ends in visible empty space");
  });

  it("rules out Rojo and filesystem-sync assumptions", () => {
    const prompt = createOpenCodeConfig(broker).agents.studio.prompt;

    expect(prompt).toContain("standalone AI workspace");
    expect(prompt).toContain("Studio MCP bridge");
    expect(prompt).toContain("no Rojo");
    expect(prompt).toContain("no default.project.json");
    expect(prompt).toContain("no local filesystem-to-Studio syncing");
    expect(prompt).toContain("never look for, assume, or mention them");
  });

  it("connects OpenCode to the loopback broker", () => {
    expect(createOpenCodeConfig(broker).mcp.servers["roblox-studio"]).toEqual({
      type: "remote",
      url: broker.url,
      disabled: false,
    });
  });

  it("sends the broker's per-launch bearer token with every request", () => {
    const headers = { Authorization: "Bearer test-token" };
    expect(createOpenCodeConfig({ ...broker, headers }).mcp.servers["roblox-studio"]).toEqual({
      type: "remote",
      url: broker.url,
      headers,
      disabled: false,
    });
  });

  it("keeps the Studio bridge alone when no extra servers are configured", () => {
    expect(Object.keys(createOpenCodeConfig(broker).mcp.servers)).toEqual(["roblox-studio"]);
  });

  it("writes user-configured MCP servers beside the Studio bridge", () => {
    const config = createOpenCodeConfig(
      broker,
      [],
      [
        {
          name: "blender",
          type: "local",
          command: ["uvx", "mcp-for-blender"],
          url: null,
          enabled: true,
          environment: { DISABLE_TELEMETRY: "1" },
        },
        {
          name: "notes",
          type: "remote",
          command: null,
          url: "https://example.com/mcp",
          enabled: false,
        },
      ],
    );

    expect(config.mcp.servers.blender).toEqual({
      type: "local",
      command: ["uvx", "mcp-for-blender"],
      environment: { DISABLE_TELEMETRY: "1" },
      disabled: false,
    });
    expect(config.mcp.servers.notes).toEqual({
      type: "remote",
      url: "https://example.com/mcp",
      disabled: true,
    });
    expect(config.mcp.servers["roblox-studio"]).toEqual({
      type: "remote",
      url: broker.url,
      disabled: false,
    });
  });

  it("drops invalid and reserved extra servers instead of failing startup", () => {
    const config = createOpenCodeConfig(
      broker,
      [],
      [
        { name: "roblox-studio", type: "local", command: ["x"], url: null, enabled: true },
        { name: "broken", type: "local", command: [], url: null, enabled: true },
        { name: "bad url", type: "remote", command: null, url: "nope", enabled: true },
      ],
    );

    expect(Object.keys(config.mcp.servers)).toEqual(["roblox-studio"]);
    expect(config.mcp.servers["roblox-studio"]).toEqual({
      type: "remote",
      url: broker.url,
      disabled: false,
    });
  });
});

describe("3D guidance", () => {
  const blenderServer = {
    name: "blender",
    type: "local" as const,
    command: ["blender-mcp"],
    url: null,
    enabled: true,
  };

  it("points at the folder uploads actually read, not the working folder", () => {
    const prompt = createOpenCodeConfig(broker).agents.studio.prompt;

    expect(prompt).toContain(join(homedir(), "BloxMind", "Models"));
    expect(prompt).not.toContain("bloxmind/models");
    expect(prompt).toContain("file:// URL");
    expect(prompt).toContain("never upload yourself");
    // OpenCode's temp folder is where models used to end up, and Studio rejects it.
    expect(prompt).toContain("Never export a GLB/GLTF to a temp");
    expect(prompt).toContain("move the finished file there");
  });

  it("tells the agent to open Blender only when the tools are available", () => {
    const without = createOpenCodeConfig(broker).agents.studio.prompt;
    const withTools = createOpenCodeConfig(broker, [], [blenderServer]).agents.studio.prompt;

    expect(without).not.toContain("bloxmind_open_blender");
    expect(withTools).toContain("bloxmind_open_blender");
  });

  it("keeps the guidance current when Blender is set up or removed later", () => {
    const original = JSON.stringify(createOpenCodeConfig(broker));

    const enabled = JSON.parse(withBlender(original, { type: "local", command: ["blender"] }));
    expect(enabled.mcp.servers.blender).toEqual({
      disabled: false,
      type: "local",
      command: ["blender"],
    });
    expect(enabled.agents.studio.prompt).toContain("bloxmind_open_blender");
    expect(enabled.agents.studio.prompt).toContain(join(homedir(), "BloxMind", "Models"));

    // Reapplying doesn't stack another copy of the guidance.
    const twice = JSON.parse(withBlender(JSON.stringify(enabled), null));
    expect(twice.mcp.servers.blender).toBeUndefined();
    expect(twice.agents.studio.prompt).not.toContain("bloxmind_open_blender");
    expect(twice.agents.studio.prompt).toContain(join(homedir(), "BloxMind", "Models"));
    expect(twice.agents.studio.prompt.match(/bloxmind-3d-guidance/g)).toHaveLength(1);
  });
});

describe("Bundled skills", () => {
  it("scans the skills copied next to the packaged app's resources", () => {
    expect(
      skillDirectories({
        appPath: join("C:\\", "app", "resources", "app.asar"),
        isPackaged: true,
        resourcesPath: join("C:\\", "app", "resources"),
      }),
    ).toEqual([join("C:\\", "app", "resources", "skills")]);
  });

  it("scans the repository copy during development", () => {
    expect(
      skillDirectories({
        appPath: join("C:\\", "repo"),
        isPackaged: false,
        resourcesPath: join("C:\\", "electron", "resources"),
      }),
    ).toEqual([join("C:\\", "repo", ".agents", "skills")]);
  });

  it("stays out of the config until a skill actually ships", () => {
    expect(createOpenCodeConfig(broker)).not.toHaveProperty("skills");
  });

  it("advertises the shipped skill directory in OC2 skills config", () => {
    const config = createOpenCodeConfig(broker, ["C:\\app\\resources\\skills"]);

    expect(config.skills).toEqual(["C:\\app\\resources\\skills"]);
    expect(config.agents.studio.mode).toBe("primary");
  });
});
