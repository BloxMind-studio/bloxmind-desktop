/**
 * The environment mark shown above an assistant reply. It is decided by the tools the AI actually
 * called, not by keywords in the user's prompt, so a chat that needs no Blender shows no Blender
 * mark.
 */

export interface RoutingMark {
  readonly label: string;
  readonly title: string;
}

function isBlenderTool(tool: string): boolean {
  return tool.toLowerCase().includes("blender");
}

function isStudioTool(tool: string): boolean {
  const id = tool.toLowerCase();
  return id.includes("roblox-studio") || id.includes("roblox_studio");
}

export function routingMarkFor(tools: Iterable<string>): RoutingMark | null {
  let blender = false;
  let studio = false;
  for (const tool of tools) {
    if (isBlenderTool(tool)) blender = true;
    else if (isStudioTool(tool)) studio = true;
  }
  if (blender && studio)
    return {
      label: "Blender → Roblox Studio",
      title: "The AI used Blender and Roblox Studio for this task.",
    };
  if (blender) return { label: "Blender modeling", title: "The AI used Blender for this task." };
  if (studio) return { label: "Roblox Studio", title: "The AI used Roblox Studio for this task." };
  return null;
}
