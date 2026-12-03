import { describe, expect, it } from "vitest";
import { normalizeUserMessageText } from "../lib/chatText";

describe("user message text", () => {
  it("keeps line breaks but removes blank-line gaps", () => {
    const input = "Line one\n\nLine two\n\n\nLine three";
    expect(normalizeUserMessageText(input)).toBe("Line one\nLine two\nLine three");
  });

  it("normalizes Windows newlines and trailing spaces", () => {
    expect(normalizeUserMessageText("A  \r\n\r\nB \r\n")).toBe("A\nB");
  });

  it("does not join separate sentences that were on one line", () => {
    const input = "First sentence. Second sentence.\nThird line.";
    expect(normalizeUserMessageText(input)).toBe(input);
  });

  it("trims padding around the message", () => {
    expect(normalizeUserMessageText("\n\n  Hello  \n\n")).toBe("Hello");
  });
});
