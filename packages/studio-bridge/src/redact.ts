/**
 * Paths found by the helper resolver end up in error reports, so user names are
 * replaced with `~` before they are recorded.
 *
 * The Windows pattern accepts the spaces Windows account folders can contain
 * (`C:\Users\Jane Doe\…`); the POSIX one covers `/Users/<name>` and `/home/<name>`.
 * Both stop at a separator so only the home prefix is rewritten.
 */
const WINDOWS_HOME_PATH =
  /(?:(?:\b[A-Za-z]:)?\\{1,2}Users\\{1,2}|\b[A-Za-z]:\/Users\/)([^\\/\r\n"'`<>|:*?]+?)(?=[\\/]|$)/gm;
const POSIX_HOME_PATH = /(?<![\w.-])\/(?:Users|home)\/([^/\s"'`<>|]+)/g;

/** Replaces every home directory in `text` with `~`. */
export function scrubHomePaths(text: string): string {
  return text.replace(WINDOWS_HOME_PATH, "~").replace(POSIX_HOME_PATH, "~");
}

/** Home-relative form of a path, so a report never carries a user name. */
export function redactHomePath(path: string, home: string): string {
  if (!home || home.length < 2) return path;
  return path.startsWith(home) ? `~${path.slice(home.length)}` : path;
}
