import { beforeEach, describe, expect, it } from "vitest";
import { rememberRoutingNote, routingLabel, routingNoteFor } from "../lib/routingNotes";
import { route3DRequest } from "../lib/toolRouting";

beforeEach(() => {
  localStorage.clear();
});

describe("routing notes", () => {
  it("labels Blender-routed tasks and leaves Studio-only tasks noteless", () => {
    const city = route3DRequest("Create a detailed open-world city");
    const both = route3DRequest("Create a detailed city with working traffic lights and doors");
    const scripting = route3DRequest("Create a Roblox currency and player-data system");

    expect(routingLabel(city)).toContain("Blender modeling");
    expect(routingLabel(both)).toContain("Studio gameplay");
    expect(routingLabel(scripting)).toBeNull();
  });

  it("matches a note by the stripped text the engine returns", () => {
    const raw = "# City\n\nBuild a detailed open-world city";
    rememberRoutingNote("s1", raw, route3DRequest(raw));

    const note = routingNoteFor("s1", "City\n\nBuild a detailed open-world city");
    expect(note?.label).toContain("Blender modeling");
    expect(note?.reason).toContain("Blender");
  });

  it("keeps notes separate per session and ignores unknown text", () => {
    rememberRoutingNote("s1", "Build a detailed castle", route3DRequest("Build a detailed castle"));

    expect(routingNoteFor("s2", "Build a detailed castle")).toBeNull();
    expect(routingNoteFor("s1", "Something else entirely")).toBeNull();
    expect(routingNoteFor(null, "Build a detailed castle")).toBeNull();
  });
});
