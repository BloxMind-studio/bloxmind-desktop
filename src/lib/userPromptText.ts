/**
 * The engine stores user messages as plain text: heading hashes, list dashes and emphasis markers
 * are dropped before the message comes back. Keep the text exactly as the person wrote it so their
 * prompt can be displayed with the structure they intended.
 */

const KEY = "bloxmind:user-prompts:v1";
const MAX_ENTRIES = 200;

interface StoredPrompt {
  readonly sessionID: string;
  readonly messageID?: string;
  /** Plain text as the engine returns it, used to match an already stored message. */
  readonly plain: string;
  /** Matching key that also ignores emphasis markers. */
  readonly key: string;
  readonly raw: string;
}

/** Mirrors the marker stripping the engine applies, so a returned message finds its original. */
export function toPlainPromptText(text: string): string {
  return text
    .split("\n")
    .map((line) => line.replace(/^\s{0,3}#{1,6}\s+/, "").replace(/^\s{0,3}[-+*]\s+/, ""))
    .join("\n");
}

/** A looser key for matching, since the engine also strips emphasis markers. */
function matchKey(text: string): string {
  return toPlainPromptText(text)
    .replace(/\*\*/g, "")
    .replace(/__/g, "")
    .replace(/~~/g, "")
    .replace(/`/g, "")
    .replace(/\*/g, "")
    .replace(/_/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function read(): StoredPrompt[] {
  if (typeof localStorage === "undefined") return [];
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(KEY) ?? "[]");
    return Array.isArray(parsed) ? (parsed as StoredPrompt[]) : [];
  } catch {
    return [];
  }
}

function write(entries: StoredPrompt[]): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(KEY, JSON.stringify(entries.slice(-MAX_ENTRIES)));
  } catch {
    // A full or disabled storage must never stop a message from being sent.
  }
}

export function rememberUserPrompt(sessionID: string, text: string, messageID?: string): void {
  if (!sessionID) return;
  const plain = toPlainPromptText(text);
  const key = matchKey(text);
  const entries = read().filter(
    (entry) => !(entry.sessionID === sessionID && entry.plain === plain),
  );
  entries.push({ sessionID, messageID, plain, key, raw: text });
  write(entries);
}

export function originalUserPrompt(
  sessionID: string | null | undefined,
  text: string,
  messageID?: string,
): string {
  if (!sessionID) return text;
  const entries = read();
  const byID = messageID
    ? entries.find((entry) => entry.sessionID === sessionID && entry.messageID === messageID)
    : undefined;
  const key = matchKey(text);
  const match =
    byID ??
    entries.find(
      (entry) => entry.sessionID === sessionID && (entry.key ?? matchKey(entry.raw)) === key,
    );
  return match?.raw ?? text;
}

export function forgetUserPrompt(sessionID: string, messageID: string): void {
  write(
    read().filter((entry) => !(entry.sessionID === sessionID && entry.messageID === messageID)),
  );
}
