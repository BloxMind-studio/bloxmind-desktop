import { beforeEach, describe, expect, it } from "vitest";
import {
  clearActiveSessionId,
  readActiveSessionId,
  readSettingsOpen,
  readSettingsTab,
  writeActiveSessionId,
  writeSettingsOpen,
  writeSettingsTab,
} from "../lib/uiState";

const TABS = ["providers", "diagnostics", "behavior"] as const;

beforeEach(() => {
  localStorage.clear();
});

describe("persisted UI state", () => {
  it("remembers whether Settings was open", () => {
    expect(readSettingsOpen()).toBe(false);
    writeSettingsOpen(true);
    expect(readSettingsOpen()).toBe(true);
    writeSettingsOpen(false);
    expect(readSettingsOpen()).toBe(false);
  });

  it("remembers the active session across restarts", () => {
    expect(readActiveSessionId()).toBeNull();
    writeActiveSessionId("ses_123");
    expect(readActiveSessionId()).toBe("ses_123");
    clearActiveSessionId();
    expect(readActiveSessionId()).toBeNull();
  });

  it("remembers the Settings tab and falls back for unknown values", () => {
    expect(readSettingsTab(TABS, "providers")).toBe("providers");
    writeSettingsTab("diagnostics");
    expect(readSettingsTab(TABS, "providers")).toBe("diagnostics");
    writeSettingsTab("no-longer-exists");
    expect(readSettingsTab(TABS, "providers")).toBe("providers");
  });
});
