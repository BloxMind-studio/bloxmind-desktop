/**
 * Small persisted UI state: which top-level view and which Settings tab were open last,
 * so closing and reopening BloxMind lands where the user left it. Best-effort only —
 * storage failures fall back to the defaults.
 */

const SETTINGS_OPEN_KEY = "bloxmind:ui:settings-open";
const SETTINGS_TAB_KEY = "bloxmind:ui:settings-tab";
const ACTIVE_SESSION_KEY = "bloxmind:ui:active-session";

function read(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function write(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    // A full or disabled storage must never break the UI.
  }
}

export function readSettingsOpen(): boolean {
  return read(SETTINGS_OPEN_KEY) === "1";
}

export function writeSettingsOpen(open: boolean): void {
  write(SETTINGS_OPEN_KEY, open ? "1" : "0");
}

export function readSettingsTab<T extends string>(allowed: readonly T[], fallback: T): T {
  const stored = read(SETTINGS_TAB_KEY);
  return stored !== null && (allowed as readonly string[]).includes(stored)
    ? (stored as T)
    : fallback;
}

export function writeSettingsTab(tab: string): void {
  write(SETTINGS_TAB_KEY, tab);
}

/** The chat that was open when the app last closed, so a restart lands back in it. */
export function readActiveSessionId(): string | null {
  const stored = read(ACTIVE_SESSION_KEY);
  return stored ? stored : null;
}

export function writeActiveSessionId(sessionID: string): void {
  write(ACTIVE_SESSION_KEY, sessionID);
}

export function clearActiveSessionId(): void {
  try {
    localStorage.removeItem(ACTIVE_SESSION_KEY);
  } catch {
    // Best-effort only.
  }
}
