import {
  type ProjectIndexPrevious,
  type ProjectSkeleton,
  toProjectIndexPrevious,
} from "@/lib/projectIndex";

/**
 * The last index skeleton per Studio target, kept across app restarts.
 *
 * It is only ever a hint for the next incremental run: the index program verifies each script's
 * tree-row fingerprint against the live place and re-reads anything new or changed. A manual
 * Index refresh ignores it and forces a full read. Storage failures (quota, disabled storage)
 * degrade to a normal full index — they must never block the app.
 */

const PREFIX = "bloxmind:project-index:";
const MAX_TARGETS = 8;

interface StoredIndex {
  readonly savedAt: number;
  readonly previous: ProjectIndexPrevious;
}

function storageKey(targetKey: string): string {
  return `${PREFIX}${encodeURIComponent(targetKey)}`;
}

const memoryFallback = new Map<string, StoredIndex>();

function readRaw(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return memoryFallback.get(key) ? JSON.stringify(memoryFallback.get(key)) : null;
  }
}

function writeRaw(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
    memoryFallback.delete(key);
  } catch {
    try {
      memoryFallback.set(key, JSON.parse(value) as StoredIndex);
    } catch {
      // Nothing sensible to store; the next run simply does a full read.
    }
  }
}

function parseStored(raw: string | null): StoredIndex | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as { savedAt?: unknown; previous?: unknown };
    if (typeof parsed.savedAt !== "number" || parsed.previous === undefined) return null;
    // Keep only entries with the shape the reuse decision depends on.
    const modules = (parsed.previous as { modules?: unknown }).modules;
    if (!Array.isArray(modules)) return null;
    const clean = modules.filter(
      (entry): entry is ProjectIndexPrevious["modules"][number] =>
        !!entry &&
        typeof entry === "object" &&
        typeof (entry as { path?: unknown }).path === "string",
    );
    return { savedAt: parsed.savedAt, previous: { modules: clean } };
  } catch {
    return null;
  }
}

/** The persisted previous skeleton for a target, or null when there is none or it is unusable. */
export function readPersistedIndex(targetKey: string | undefined): ProjectIndexPrevious | null {
  if (!targetKey) return null;
  const stored = parseStored(readRaw(storageKey(targetKey)));
  if (!stored || stored.previous.modules.length === 0) return null;
  return decodePrevious(stored.previous);
}

function decodePrevious(value: ProjectIndexPrevious): ProjectIndexPrevious | null {
  try {
    // Local structural check mirroring ProjectIndexPreviousSchema; kept synchronous and lenient
    // because a stored hint that fails validation simply becomes a full read.
    const modules = value.modules.filter(
      (mod) =>
        typeof mod.path === "string" &&
        typeof mod.name === "string" &&
        typeof mod.className === "string" &&
        typeof mod.sourceLength === "number" &&
        Array.isArray(mod.dependencies),
    );
    return modules.length === value.modules.length ? value : { modules };
  } catch {
    return null;
  }
}

/** Persists a fresh skeleton for the next cold start. Best-effort; never throws. */
export function persistIndex(targetKey: string | undefined, skeleton: ProjectSkeleton): void {
  if (!targetKey) return;
  const stored: StoredIndex = {
    savedAt: Date.now(),
    previous: toProjectIndexPrevious(skeleton),
  };
  const key = storageKey(targetKey);
  writeRaw(key, JSON.stringify(stored));
  pruneStoredIndexes(key);
}

function pruneStoredIndexes(currentKey: string): void {
  try {
    const keys: Array<{ key: string; savedAt: number }> = [];
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (!key?.startsWith(PREFIX)) continue;
      const stored = parseStored(readRaw(key));
      keys.push({ key, savedAt: stored?.savedAt ?? 0 });
    }
    keys.sort((a, b) => b.savedAt - a.savedAt || b.key.localeCompare(a.key));
    const retained = new Set([currentKey, ...keys.slice(0, MAX_TARGETS - 1).map(({ key }) => key)]);
    for (const { key } of keys) {
      if (retained.has(key)) continue;
      try {
        localStorage.removeItem(key);
      } catch {
        // Best-effort cleanup only.
      }
    }
  } catch {
    // Storage unavailable; the in-memory fallback is already bounded by target churn.
  }
}

export function clearPersistedIndex(targetKey: string | undefined): void {
  if (!targetKey) return;
  const key = storageKey(targetKey);
  memoryFallback.delete(key);
  try {
    localStorage.removeItem(key);
  } catch {
    // Best-effort only.
  }
}
