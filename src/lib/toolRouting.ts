/**
 * Choosing where 3D work happens. The agent is not allowed to default every map to Roblox Studio:
 * complex modeling goes to Blender first, Roblox Studio is for integration and gameplay.
 */

export type ThreeDModelingEnvironment = "blender" | "roblox_studio" | "both";

export interface ThreeDRoutingDecision {
  readonly modelingEnvironment: ThreeDModelingEnvironment;
  readonly reasons: readonly string[];
  readonly exportDestination: "roblox_studio" | "none";
  readonly useStudioFor: readonly string[];
  readonly validationSteps: readonly string[];
  readonly executionPlan: readonly string[];
  readonly openBlenderTool: "bloxmind_open_blender";
}

const MODELING =
  /\b(city|cities|open[\s-]?world|map|level|environment|scene|world|building|castle|architecture|terrain|model|mesh|asset|district|village|town|forest|arena|interior)\b/i;
const COMPLEX =
  /\b(large|detailed|complex|huge|massive|city|open[\s-]?world|castle|architecture)\b/i;
const GAMEPLAY =
  /\b(script|luau|currency|money|player[\s-]?data|datastore|gameplay|mechanic|interact(ion|ive)?|traffic[\s-]?lights?|doors?|remote|server|system)\b/i;
const STUDIO_ONLY = /\b(currency|player[\s-]?data|datastore|remote|server|script|luau|system)\b/i;

const BLENDER_FIRST_PLAN = [
  "Plan the environment.",
  "Open Blender with bloxmind_open_blender.",
  "Create the scene with Blender Python (bpy) and modeling tools.",
  "Organize geometry and collections.",
  "Apply materials and lighting.",
  "Validate the scene.",
  "Optimize geometry for Roblox.",
  "Export with the existing BloxMind model pipeline.",
  "Import or deliver to Roblox Studio.",
  "Validate the imported result.",
] as const;

const STUDIO_SCRIPTING_PLAN = [
  "Inspect the existing Studio place.",
  "Choose by Studio ID and Place ID.",
  "Implement with Luau through Studio MCP.",
  "Verify only as much as the verification level asks.",
] as const;

/**
 * A concrete routing decision for a request. Blender is the default modeling environment for
 * complex 3D; Roblox Studio alone is for Roblox-native scripting; both when modeling plus gameplay.
 */
export function route3DRequest(
  request: string,
  options: { blenderAvailable?: boolean } = {},
): ThreeDRoutingDecision {
  const text = request.trim();
  const lower = text.toLowerCase();
  const modeling = MODELING.test(lower);
  const complex = COMPLEX.test(lower);
  const gameplay = GAMEPLAY.test(lower);
  const studioOnly = !modeling && STUDIO_ONLY.test(lower);
  const blenderAvailable = options.blenderAvailable ?? true;

  let environment: ThreeDModelingEnvironment;
  const reasons: string[] = [];

  if (studioOnly) {
    environment = "roblox_studio";
    reasons.push("Roblox-native scripting/systems; no 3D modeling is requested.");
  } else if (modeling && gameplay) {
    environment = "both";
    reasons.push("Complex modeling in Blender plus gameplay in Roblox Studio.");
  } else if (modeling) {
    environment = "blender";
    reasons.push(
      complex
        ? "Complex/large 3D request; Blender produces production-quality geometry."
        : "3D modeling; Blender is preferred over Studio primitives.",
    );
  } else if (gameplay) {
    environment = "roblox_studio";
    reasons.push("Roblox gameplay logic belongs in Studio.");
  } else {
    environment = "roblox_studio";
    reasons.push("No complex 3D modeling requested; use Studio for this task.");
  }

  if ((environment === "blender" || environment === "both") && !blenderAvailable) {
    reasons.push(
      "Blender isn't available; inspect the error and recover. Only fall back to Roblox Studio if the task can be completed there and it is authorized — never silently.",
    );
  }

  const usesBlender = environment === "blender" || environment === "both";
  const useStudioFor: string[] = environment === "roblox_studio" ? ["everything"] : [];
  if (environment === "both" || gameplay)
    useStudioFor.push("gameplay and interactions", "import and final validation");
  else if (usesBlender) useStudioFor.push("import and final validation");

  return {
    modelingEnvironment: environment,
    reasons,
    exportDestination: usesBlender ? "roblox_studio" : "none",
    useStudioFor,
    validationSteps: usesBlender
      ? [
          "run geometry-z-fighting-fixer",
          "run environment-qa-auto-repair",
          "run professional-worldbuilding quality gate",
          "verify export to the model folder",
          "validate import in Roblox Studio",
        ]
      : ["verify in Roblox Studio"],
    executionPlan: usesBlender ? [...BLENDER_FIRST_PLAN] : [...STUDIO_SCRIPTING_PLAN],
    openBlenderTool: "bloxmind_open_blender",
  };
}
