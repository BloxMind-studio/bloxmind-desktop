/**
 * Whether the broker could start Roblox Studio's MCP helper.
 * `not_installed` means the helper isn't on this computer; `helper_missing`
 * means Studio set MCP up but its executable could not be found;
 * `unavailable` means it started and then closed.
 */
export type StudioMcpStatus = {
  state: "starting" | "connected" | "not_installed" | "helper_missing" | "unavailable";
};
