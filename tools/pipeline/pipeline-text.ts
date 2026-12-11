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
  [/\b(Authorization["']?\s*[=:]\s*["']?Basic)\s+[A-Za-z0-9+/=]+/gi, "$1 [redacted]"],
  [/\b(Bearer)\s+[A-Za-z0-9._~+/=-]{8,}/gi, "$1 [redacted]"],
  // Any userinfo in a URL, up to the last @ before the path: user:password, or a token alone.
  [/(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/?#]+@/gi, "$1[redacted]@"],
  // A credential field, also as the end of a longer name (DB_PASSWORD, accessToken), bare or
  // quoted, also with the quotes escaped. The value is a quoted string (its end may be cut
  // off), an escaped-quoted one, or everything up to the next space: too much, never too little.
  [
    /((?:password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key)\\*["']?\s*[=:]\s*)("(?:[^"\\\n]|\\.)*"?|'(?:[^'\\\n]|\\.)*'?|\\+["'][^"'\n]*["']?|\S+)/gi,
    "$1[redacted]",
  ],
];

/** Replaces text shaped like a known secret with `[redacted]`. A safety net under the agent's
 * own redaction, not a replacement for it. */
export function redact(text: string): string {
  let result = text;
  for (const [shape, replacement] of SECRET_SHAPES) result = result.replace(shape, replacement);
  return result;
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
