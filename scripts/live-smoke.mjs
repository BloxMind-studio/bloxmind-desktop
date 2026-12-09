#!/usr/bin/env node
/**
 * Live smoke test for the BloxMind Studio broker.
 *
 * Connects to the running BloxMind app's MCP broker, verifies the BloxMind
 * tools are registered, then runs bloxmind_doctor (connection, execute_luau,
 * capabilities, kernel env/persistence, geometry QA, undo/redo round-trip,
 * upstream catalog) and prints one line per check.
 *
 * Usage:
 *   node scripts/live-smoke.mjs [--place-id=<id>] [--studio=<id>] [--no-roundtrip]
 *
 * Broker endpoint resolution, in order:
 *   1. BLOXMIND_MCP_URL (+ BLOXMIND_MCP_TOKEN) environment variables
 *   2. The roblox-studio server in <BloxMind home>/.opencode/config/opencode/opencode.json
 *      (override the home with BLOXMIND_HOME, default ~/BloxMind)
 *
 * Requires the BloxMind app running and Roblox Studio open with the place.
 * Exit code 0 when every doctor check passes (warnings allowed), 1 otherwise.
 */
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const args = process.argv.slice(2);
const option = (name) => args.find((arg) => arg.startsWith(`${name}=`))?.slice(name.length + 1);
const placeId = option("--place-id") ? Number(option("--place-id")) : undefined;
const studioArg = option("--studio");
const roundtrip = !args.includes("--no-roundtrip");

function brokerEndpoint() {
  if (process.env.BLOXMIND_MCP_URL) {
    return {
      url: process.env.BLOXMIND_MCP_URL,
      headers: process.env.BLOXMIND_MCP_TOKEN
        ? { Authorization: `Bearer ${process.env.BLOXMIND_MCP_TOKEN}` }
        : {},
    };
  }
  const home = process.env.BLOXMIND_HOME ?? join(homedir(), "BloxMind");
  const configPath = join(home, ".opencode", "config", "opencode", "opencode.json");
  if (!existsSync(configPath)) {
    throw new Error(
      `No broker config at ${configPath}. Start the BloxMind app first, or set BLOXMIND_MCP_URL/BLOXMIND_MCP_TOKEN.`,
    );
  }
  const config = JSON.parse(readFileSync(configPath, "utf8"));
  const server = config.mcp?.servers?.["roblox-studio"];
  if (!server?.url) throw new Error(`No roblox-studio server in ${configPath}.`);
  return { url: server.url, headers: server.headers ?? {} };
}

const { url, headers } = brokerEndpoint();
const transport = new StreamableHTTPClientTransport(new URL(url), {
  requestInit: { headers },
});
const client = new Client({ name: "bloxmind-live-smoke", version: "1.0.0" }, { capabilities: {} });

const call = async (name, callArgs) => {
  const result = await client.callTool({ name, arguments: callArgs });
  return result.content?.[0]?.text ?? JSON.stringify(result);
};

try {
  await client.connect(transport);

  const tools = await client.listTools();
  const names = new Set(tools.tools.map((tool) => tool.name));
  const requiredTools = ["bloxmind_doctor", "bloxmind_luau", "bloxmind_geometry_qa", "bloxmind_undo", "bloxmind_redo"];
  const missingTools = requiredTools.filter((name) => !names.has(name));
  if (missingTools.length > 0) {
    console.error(
      `FAIL tool-registration — broker is missing ${missingTools.join(", ")}. Restart the BloxMind app so it loads the current bridge.`,
    );
    process.exit(1);
  }
  console.log(`PASS tool-registration — ${tools.tools.length} tools connected`);

  const studios = JSON.parse(await call("list_roblox_studios", {}));
  const choices = studios.studios ?? [];
  const studio =
    choices.find((candidate) => candidate.id === studioArg) ??
    (placeId !== undefined ? choices.find((candidate) => candidate.placeId === placeId) : undefined) ??
    choices[0];
  if (!studio) {
    console.error("FAIL studio — no Roblox Studio is connected. Open Studio with the place loaded.");
    process.exit(1);
  }
  console.log(`PASS studio — ${studio.name ?? studio.id} (${studio.id})`);

  const report = JSON.parse(
    await call("bloxmind_doctor", { studio_id: studio.id, roundtrip }),
  );
  for (const check of report.checks ?? []) {
    const label = { pass: "PASS", warn: "WARN", fail: "FAIL", skip: "SKIP" }[check.status] ?? "????";
    console.log(`${label} ${check.name} — ${check.detail}`);
    if (check.hint) console.log(`     hint: ${check.hint}`);
  }
  console.log(`\n${report.summary ?? ""}`);
  process.exit(report.ok ? 0 : 1);
} catch (cause) {
  console.error(`FAIL smoke — ${cause instanceof Error ? cause.message : String(cause)}`);
  process.exit(1);
} finally {
  await client.close().catch(() => {});
}
