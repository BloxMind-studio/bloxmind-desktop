/**
 * Chat text is displayed with preserved newlines. Prompts copied from a document often carry
 * blank lines between every line, which reads as oversized gaps in a narrow chat bubble. Keep the
 * author's line breaks but collapse empty ones and trailing spaces.
 */
export function normalizeUserMessageText(text: string): string {
  return text
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{2,}/g, "\n")
    .trim();
}
