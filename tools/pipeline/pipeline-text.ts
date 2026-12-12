// Text the pipeline watch posts: the mechanical redaction pass, splitting a long message into
// thread replies, and reading the fixing agent's `## Pipeline handling` section. Pure.

/** Longest Slack message part, marker line included; Slack's own limit is higher. */
export const MAX_PART = 3800;
const MAX_PARTS = 3;
const SHORTENED = "(summary shortened)";

const SECRET_SHAPES: [RegExp, string][] = [
  // To the end of the text when an excerpt cut the block off before its END line.
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g, "[redacted]"],
  [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, "[redacted]"],
  [/\bxox[abprs]-[A-Za-z0-9-]{6,}/g, "[redacted]"],
  [/\bxapp-[A-Za-z0-9-]{6,}/g, "[redacted]"],
  [/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}/g, "[redacted]"],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}/g, "[redacted]"],
  [/\b(Bearer)\s+[A-Za-z0-9._~+/=-]{8,}/gi, "$1 [redacted]"],
  // Any userinfo in a URL, up to the last @ before the path: user:password, or a token alone.
  [/(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/?#]+@/gi, "$1[redacted]@"],
];

/** A credential field up to its value: a name ending in one of these words (DB_PASSWORD,
 * accessToken), bare or quoted, also with the quotes escaped; or such a command-line flag.
 * Separator whitespace consumes spaces, tabs and any newlines (including blank lines). */
const CREDENTIAL_NAME = "(?:password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|authorization|cookie)s?";
const CREDENTIAL_FIELD = new RegExp(`${CREDENTIAL_NAME}\\\\*["']?\\s*[=:]\\s*|--[\\w-]*${CREDENTIAL_NAME}[ \\t]+`, "gi");

/** Where a credential value starting at `start` surely ends (input line endings already
 * normalized to `\n`). Takes the rest of the line, and more lines when the value visibly
 * continues (YAML block scalar, nested bracket/brace container, quoted string, or backslash
 * line continuation). */
function credentialEnd(text: string, start: number): number {
  const lineEnd = (from: number): number => {
    let end = text.indexOf("\n", from);
    while (end > 0 && text[end - 1] === "\\") end = text.indexOf("\n", end + 1);
    return end === -1 ? text.length : end;
  };
  const block = /^[|>][^\n]*(?:\n(?:[ \t][^\n]*|(?=\n)))*/.exec(text.slice(start));
  if (block) return start + block[0].length;
  const opener = text[start];
  const closer = opener === "[" ? "]" : opener === "{" ? "}" : undefined;
  if (closer) {
    let depth = 0;
    let inQuote: string | undefined;
    for (let at = start; at < text.length; at++) {
      const ch = text[at];
      if (inQuote) {
        if (ch === "\\") at++;
        else if (ch === inQuote) inQuote = undefined;
        continue;
      }
      if (ch === '"' || ch === "'") inQuote = ch;
      else if (ch === opener) depth++;
      else if (ch === closer && --depth === 0) return lineEnd(at + 1);
    }
    return text.length;
  }
  const quote = /^(?:"""|'''|["'])/.exec(text.slice(start, start + 3))?.[0];
  if (quote === undefined) return lineEnd(start);
  for (let at = start + quote.length; at < text.length; at++) {
    if (text[at] === "\\") at++;
    else if (text.startsWith(quote, at)) return lineEnd(at + quote.length);
  }
  return text.length;
}

function redactFields(text: string): string {
  let result = "";
  let from = 0;
  CREDENTIAL_FIELD.lastIndex = 0;
  for (let field = CREDENTIAL_FIELD.exec(text); field; field = CREDENTIAL_FIELD.exec(text)) {
    const start = field.index + field[0].length;
    const end = credentialEnd(text, start);
    if (end === start) continue;
    result += `${text.slice(from, start)}[redacted]`;
    from = end;
    CREDENTIAL_FIELD.lastIndex = end;
  }
  return result + text.slice(from);
}

/** Replaces text shaped like a known secret with `[redacted]`, rather too much than too
 * little. A safety net under the agent's own redaction, not a replacement for it.
 *
 * Invariants:
 * - Line endings (`\r\n`, `\r`) are normalized to `\n` before scanning so CRLF and LF inputs
 *   redact identically.
 * - Known token, key, private-key-block and URL-userinfo shapes are replaced with `[redacted]`.
 * - Credential fields redact across arbitrary separator whitespace (including blank lines) to
 *   the end of the value's line, or further for multiline blocks, containers, quotes and
 *   continuations.
 * - Surrounding non-credential lines and plain prose without a credential delimiter stay intact.
 * - Idempotent: `redact(redact(text)) === redact(text)`. */
export function redact(text: string): string {
  let result = text.replace(/\r\n?/g, "\n");
  for (const [shape, replacement] of SECRET_SHAPES) result = result.replace(shape, replacement);
  return redactFields(result);
}

/** Splits `text` into at most three parts, each ending with its marker line (numbered when
 * there are several) and within MAX_PART. Fills each part line by line, cutting only a line
 * longer than a part; text past the third part is cut and marked. */
export function splitParts(text: string, marker: string): string[] {
  const room = MAX_PART - marker.length - " 3/3".length - 1;
  const lines = text.trim().split("\n").flatMap((line) => {
    const pieces: string[] = [];
    for (let rest = line; ; rest = rest.slice(room)) {
      pieces.push(rest.slice(0, room));
      if (rest.length <= room) return pieces;
    }
  });
  const parts: string[] = [];
  let current: string | null = null;
  for (const line of lines) {
    if (current !== null && current.length + 1 + line.length > room) {
      parts.push(current);
      current = null;
    }
    current = current === null ? line : `${current}\n${line}`;
  }
  if (current !== null) parts.push(current);
  if (parts.length > MAX_PARTS) {
    parts.length = MAX_PARTS;
    const last = parts[MAX_PARTS - 1]!;
    const keep = room - SHORTENED.length - 2;
    parts[MAX_PARTS - 1] = `${last.length > keep ? last.slice(0, keep) : last}\n\n${SHORTENED}`;
  }
  if (parts.length === 1) return [`${parts[0]}\n${marker}`];
  return parts.map((part, index) => `${part}\n${marker} ${index + 1}/${parts.length}`);
}

export interface Handling {
  decision: "fixing" | "handoff";
  /** The hand-off summary; empty for `fixing`. */
  summary: string;
}

/** The fixing agent's `## Pipeline handling` section: its first line is `decision: fixing` or
 * `decision: handoff`, a hand-off summary follows. Null when absent or malformed. */
export function parseHandling(itemText: string): Handling | null {
  const match = /^## Pipeline handling[ \t]*\n([\s\S]*?)(?=^## |(?![\s\S]))/m.exec(itemText);
  if (!match) return null;
  const [first, ...rest] = match[1]!.split("\n");
  const decision = /^decision:\s*(fixing|handoff)\s*$/.exec(first ?? "")?.[1];
  if (decision !== "fixing" && decision !== "handoff") return null;
  return { decision, summary: decision === "handoff" ? rest.join("\n").trim() : "" };
}
