import type { ThreeDRoutingDecision } from "@/lib/toolRouting";
import { toPlainPromptText } from "@/lib/userPromptText";

/**
 * The routing decision made for a sent message, kept so the chat can show which environment
 * the work was routed to ("Blender modeling → export to Roblox Studio"). Matched by the text
 * as the engine returns it, the same way authored prompts are recovered.
 */

const KEY = "bloxmind:routing-notes:v1";
const MAX_ENTRIES = 100;

export interface RoutingNote {
  readonly label: string;
  readonly reason: string;
}

interface StoredNote extends RoutingNote {
  readonly sessionID: string;
  readonly key: string;
}

function matchKey(text: string): string {
  return toPlainPromptText(text).replace(/\s+/g, " ").trim();
}

export function routingLabel(decision: ThreeDRoutingDecision): string | null {
  if (decision.modelingEnvironment === "blender")
    return "Blender modeling → export to Roblox Studio";
  if (decision.modelingEnvironment === "both") return "Blender modeling + Studio gameplay";
  return null;
}

function read(): StoredNote[] {
  if (typeof localStorage === "undefined") return [];
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(KEY) ?? "[]");
    return Array.isArray(parsed) ? (parsed as StoredNote[]) : [];
  } catch {
    return [];
  }
}

function write(entries: StoredNote[]): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(KEY, JSON.stringify(entries.slice(-MAX_ENTRIES)));
  } catch {
    // A full or disabled storage must never stop a message from being sent.
  }
}

/** Records the decision for a Blender-routed message. Studio-only tasks need no note. */
export function rememberRoutingNote(
  sessionID: string,
  text: string,
  decision: ThreeDRoutingDecision,
): void {
  if (!sessionID) return;
  const label = routingLabel(decision);
  if (!label) return;
  const key = matchKey(text);
  const entries = read().filter((entry) => !(entry.sessionID === sessionID && entry.key === key));
  entries.push({
    sessionID,
    key,
    label,
    reason: decision.reasons.join(" "),
  });
  write(entries);
}

export function routingNoteFor(
  sessionID: string | null | undefined,
  text: string,
): RoutingNote | null {
  if (!sessionID) return null;
  const key = matchKey(text);
  const match = read().find((entry) => entry.sessionID === sessionID && entry.key === key);
  return match ? { label: match.label, reason: match.reason } : null;
}
