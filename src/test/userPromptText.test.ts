import { beforeEach, describe, expect, it } from "vitest";
import { originalUserPrompt, rememberUserPrompt, toPlainPromptText } from "../lib/userPromptText";

beforeEach(() => {
  localStorage.clear();
});

describe("user prompt text", () => {
  it("mirrors the marker stripping the engine applies", () => {
    const raw = "# Project\n\n## 1. Vision\n\n- First item\n- Second item";
    expect(toPlainPromptText(raw)).toBe("Project\n\n1. Vision\n\nFirst item\nSecond item");
  });

  it("recovers the authored markdown from the plain text the engine returns", () => {
    const raw = "# Project\n\n## 1. Vision\n\n- First item\n**bold**";
    const plain = "Project\n\n1. Vision\n\nFirst item\nbold";
    rememberUserPrompt("s1", raw, "msg_1");

    expect(originalUserPrompt("s1", plain)).toBe(raw);
    expect(originalUserPrompt("s1", plain, "msg_1")).toBe(raw);
  });

  it("never reuses a prompt from another session", () => {
    rememberUserPrompt("s1", "# One\n\n- alpha", "msg_1");

    expect(originalUserPrompt("s2", "One\nalpha")).toBe("One\nalpha");
  });

  it("falls back to the received text when nothing was remembered", () => {
    expect(originalUserPrompt("s1", "plain text", "msg_9")).toBe("plain text");
  });
});
