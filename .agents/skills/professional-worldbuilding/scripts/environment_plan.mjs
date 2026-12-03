/**
 * Professional worldbuilding planner and quality gate.
 *
 * Runnable by the agent with Node:
 *   node environment_plan.mjs plan '{"environment":"city","playerCount":12,"gameplay":"exploration"}'
 *   node environment_plan.mjs quality '<scene json>'
 *
 * Both commands print one JSON object. No dependencies, no network, no file writes.
 */

const CHARACTER_HEIGHT = 5; // Roblox R15, studs
const GENERIC_STYLES = ["neon", "cyberpunk", "sci-fi", "scifi", "futuristic"];

const PROFILES = {
  city: { minArea: 360000, aspect: 1.2, zones: 5, landmarks: 4, road: 22, minSide: 600 },
  forest: { minArea: 640000, aspect: 1.1, zones: 5, landmarks: 3, road: 12, minSide: 800 },
  village: { minArea: 90000, aspect: 1.15, zones: 4, landmarks: 2, road: 14, minSide: 300 },
  simulator: { minArea: 160000, aspect: 1.3, zones: 5, landmarks: 3, road: 18, minSide: 400 },
  arena: { minArea: 40000, aspect: 1, zones: 3, landmarks: 2, road: 14, minSide: 200 },
  interior: { minArea: 12000, aspect: 1.4, zones: 4, landmarks: 2, road: 8, minSide: 110 },
  open_world: { minArea: 1440000, aspect: 1.25, zones: 7, landmarks: 5, road: 24, minSide: 1200 },
};

const PLAYER_AREA = {
  exploration: 2600,
  combat: 1300,
  social: 900,
  simulator: 2000,
  racing: 4200,
  tycoon: 2400,
  roleplay: 1400,
};

const round = (value) => Math.round(value);

/** Converts a short brief into a production plan with gameplay-derived dimensions. */
export function planEnvironment(brief = {}) {
  const type = String(brief.environment || "village").toLowerCase().replace(/[\s-]+/g, "_");
  const profile = PROFILES[type] ?? PROFILES.village;
  const gameplay = String(brief.gameplay || "exploration").toLowerCase();
  const players = Math.max(1, Number(brief.playerCount) || 1);
  const style = typeof brief.style === "string" ? brief.style.trim() : "";
  const warnings = [];

  const perPlayer = PLAYER_AREA[gameplay] ?? PLAYER_AREA.exploration;
  const neededArea = perPlayer * players;
  // The environment type sets the floor; every player still adds real gameplay space.
  const targetArea = profile.minArea + neededArea;
  let width = Math.sqrt(targetArea * profile.aspect);
  let depth = targetArea / width;
  if (width < profile.minSide) {
    const factor = profile.minSide / width;
    width *= factor;
    depth *= factor;
  }
  if (depth < profile.minSide) {
    const factor = profile.minSide / depth;
    width *= factor;
    depth *= factor;
  }

  if (brief.requestedSize) {
    const requestedWidth = Number(brief.requestedSize.width) || 0;
    const requestedDepth = Number(brief.requestedSize.depth) || 0;
    if (requestedWidth * requestedDepth < targetArea) {
      warnings.push(
        `Requested ${requestedWidth}x${requestedDepth} studs is too small for ${players} player(s) doing ${gameplay}; using ${round(width)}x${round(depth)} instead.`,
      );
    } else {
      width = requestedWidth;
      depth = requestedDepth;
    }
  }

  // A style in the brief is treated as the user's choice; do not second-guess it here.
  const generic = GENERIC_STYLES.some((term) => style.toLowerCase().includes(term));
  if (!style) {
    warnings.push("No visual style given: choose a coherent direction from the environment type; do not default to neon or cyberpunk.");
  }

  const landmarks = Math.max(profile.landmarks, Number(brief.landmarks) || 0);
  const zoneCount = Math.max(profile.zones, Number(brief.zones) || 0);
  const zones = Array.from({ length: zoneCount }, (_, index) => ({
    id: `zone_${index + 1}`,
    role: index === 0 ? "arrival / orientation" : index === zoneCount - 1 ? "destination landmark" : "activity area",
    approximateArea: round(targetArea / zoneCount),
    connectedTo: index === 0 ? [] : [`zone_${index}`],
    mustContain: index === 0 ? ["spawn", "signage"] : index === zoneCount - 1 ? ["landmark", "viewpoint"] : ["activity", "cover or seating", "local detail"],
  }));

  const scale = {
    characterHeight: CHARACTER_HEIGHT,
    doorHeight: round(CHARACTER_HEIGHT * 1.4),
    doorWidth: round(CHARACTER_HEIGHT * 0.8),
    corridorWidth: round(CHARACTER_HEIGHT * 1.6),
    roadWidth: profile.road,
    stepRise: 1,
    maxJumpGap: round(CHARACTER_HEIGHT * 1.2),
    ceilingClearance: round(CHARACTER_HEIGHT * 1.3),
  };

  return {
    environment: type,
    gameplay,
    players,
    style: style || "derive from environment (no generic default)",
    dimensions: { width: round(width), depth: round(depth), area: round(width * depth) },
    scale,
    zones,
    landmarks,
    traversal: {
      mainRouteWidth: scale.roadWidth,
      loopRequired: true,
      shortcuts: Math.max(1, Math.floor(zoneCount / 3)),
      verifyAtPlayerLevel: true,
    },
    materials: { primaryMax: 5, accentMax: 2, emissiveAllowed: generic || /neon| emissive| glow/i.test(style) },
    lighting: { directional: true, ambient: true, bloom: generic, shadows: true },
    stages: [
      "plan brief and constraints",
      "layout with boundaries, zones, routes and landmarks",
      "structural geometry at player scale",
      "detail geometry and environmental storytelling",
      "visual refinement of composition, materials and lighting",
      "full quality inspection",
      "final refinement and re-inspection",
    ],
    warnings,
  };
}

const has = (list, value) => list.some((entry) => String(entry).toLowerCase().includes(String(value).toLowerCase()));

/** Scores a generated scene description against the quality standard. */
export function evaluateQuality(brief = {}, scene = {}) {
  const style = String(brief.style || "").toLowerCase();
  const styleIsGeneric = GENERIC_STYLES.some((term) => style.includes(term));
  const objects = Array.isArray(scene.objects) ? scene.objects : [];
  const zones = Array.isArray(scene.zones) ? scene.zones : [];
  const materials = Array.isArray(scene.materials) ? scene.materials : [];
  const issues = [];

  const emissive = objects.filter((object) => object.emissive === true).length;
  const emissiveRatio = objects.length ? emissive / objects.length : 0;
  if (!styleIsGeneric && emissiveRatio > 0.15) {
    issues.push({ category: "generic_aesthetic", severity: "critical", detail: `${Math.round(emissiveRatio * 100)}% of objects are emissive without a style that calls for it.` });
  }
  if (!styleIsGeneric && has(materials, "neon")) {
    issues.push({ category: "generic_aesthetic", severity: "warning", detail: "Neon materials appear without the user requesting that style." });
  }

  const floating = objects.filter((object) => object.floating === true).length;
  if (objects.length && floating / objects.length > 0.1) {
    issues.push({ category: "floating_decoration", severity: "warning", detail: "Too many objects float without structural support." });
  }

  const primitives = objects.filter((object) => ["part", "cube", "cylinder", "sphere"].includes(String(object.type).toLowerCase())).length;
  if (objects.length && primitives / objects.length > 0.6) {
    issues.push({ category: "primitive_repetition", severity: "warning", detail: "Scene is dominated by repeated primitives without architectural language." });
  }

  const undersized = objects.filter(
    (object) => object.structural === true && Number(object.playerScale) > 0 && Number(object.playerScale) < 0.8,
  );
  if (undersized.length) {
    issues.push({ category: "scale", severity: "critical", detail: `${undersized.length} structural objects are undersized relative to the player.` });
  }

  const empty = zones.filter((zone) => zone.filled === false || Number(zone.objects || 0) < 3);
  if (empty.length) {
    issues.push({ category: "unfinished_area", severity: "critical", detail: `${empty.length} zone(s) are empty or unfinished.` });
  }
  const landmarkCount = zones.reduce((total, zone) => total + Number(zone.landmarks || 0), 0);
  if (landmarkCount < 2) {
    issues.push({ category: "composition", severity: "warning", detail: "Fewer than two landmarks; the layout has no clear focal hierarchy." });
  }
  if (new Set(materials).size > 12) {
    issues.push({ category: "materials", severity: "warning", detail: "Material palette is too varied and lacks a controlled relationship." });
  }
  if (scene.lighting?.bloom === true && !styleIsGeneric) {
    issues.push({ category: "lighting", severity: "warning", detail: "Bloom is enabled without an explicit artistic reason." });
  }
  if (scene.playable === false) {
    issues.push({ category: "playability", severity: "critical", detail: "Scene is not playable at player level." });
  }
  if (geometryIssuesPresent(scene)) {
    issues.push({ category: "geometry", severity: "critical", detail: "Geometry audit still reports unresolved critical issues; run geometry-z-fighting-fixer first." });
  }

  const deductions = issues.reduce((sum, entry) => sum + (entry.severity === "critical" ? 25 : 10), 0);
  const score = Math.max(0, 100 - deductions);
  const critical = issues.filter((entry) => entry.severity === "critical").length;
  return {
    passed: critical === 0 && score >= 70,
    score,
    issues,
    categories: [...new Set(issues.map((entry) => entry.category))],
    note: "A passing gate is necessary but not sufficient; inspect the scene at player level before reporting completion.",
  };
}

function geometryIssuesPresent(scene) {
  const reported = scene.geometry?.unresolvedCritical;
  return Number(reported || 0) > 0 || scene.geometry?.passed === false;
}

function main() {
  const [, , command, raw] = process.argv;
  if (!command || !["plan", "quality"].includes(command)) {
    process.stdout.write(JSON.stringify({ ok: false, error: "usage: environment_plan.mjs plan|quality '<json>'" }));
    return;
  }
  try {
    const input = JSON.parse(raw || "{}");
    const result = command === "plan" ? planEnvironment(input.brief ?? input) : evaluateQuality(input.brief ?? {}, input.scene ?? input);
    process.stdout.write(JSON.stringify(result));
  } catch (error) {
    process.stdout.write(JSON.stringify({ ok: false, error: String(error?.message ?? error) }));
  }
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/\\/g, "/").split("/").pop() ?? "")) {
  main();
}
