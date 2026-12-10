/**
 * The `text` filter for recommendations: a small pattern language that always runs in linear time.
 *
 * It used to be a JavaScript regex. A regex from the web app or the agent could take seconds or minutes on one card
 * ("catastrophic backtracking", e.g. `(.*.*){6}#`), and Node runs it on the one thread every user shares. So the
 * pattern is now matched by hand:
 *
 * - words and phrases match anywhere, ignoring case:   `sacrifice`, `whenever a creature dies`
 * - `a|b` matches either:                               `dies|sacrifice`
 * - `a.*b` matches a, then b later in the same text:    `whenever.*dies`
 * - `\b` is accepted and ignored; `\x` means a literal x (`\.`, `\|`).
 *
 * Other regex syntax (groups, classes, `+`, `?`, `{n}`, anchors) is refused with a message saying what to write
 * instead, rather than silently matching nothing.
 */

/** A pattern the text filter can't run; the service turns it into a 400 with this message. */
export class TextPatternError extends Error {
  override name = "TextPatternError";
}
const BadRequest = TextPatternError;

export const MAX_TEXT_PATTERN = 200;
const UNSUPPORTED = /[()[\]{}+?^$]/;

/** Compiles a pattern into a test function. Throws TextPatternError for unsupported syntax. */
export function textMatcher(pattern: string): (text: string) => boolean {
  if (pattern.length > MAX_TEXT_PATTERN) throw new BadRequest(`The text filter is limited to ${MAX_TEXT_PATTERN} characters`);
  // alternatives, each a list of literal parts that must appear in order
  const alternatives: string[][] = [];
  let parts: string[] = [];
  let literal = "";
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === "\\") {
      const next = pattern[++i];
      if (next === undefined) throw new BadRequest("The text filter ends with a lone backslash");
      if (next !== "b") literal += next; // \b (word boundary) is ignored
      continue;
    }
    if (ch === "|") {
      parts.push(literal);
      alternatives.push(parts);
      parts = [];
      literal = "";
      continue;
    }
    if (ch === "." && pattern[i + 1] === "*") {
      parts.push(literal);
      literal = "";
      i++;
      continue;
    }
    if (UNSUPPORTED.test(ch) || (ch === "." && pattern[i + 1] !== "*") || ch === "*")
      throw new BadRequest(
        `The text filter doesn't support '${ch}'. Use words or phrases, 'a|b' for either, and 'a.*b' for a then b (e.g. 'dies|sacrifice', 'whenever.*token'). Write '\\${ch}' for a literal '${ch}'.`,
      );
    literal += ch;
  }
  parts.push(literal);
  alternatives.push(parts);

  const compiled = alternatives.map((alt) => alt.map((part) => part.toLowerCase()).filter(Boolean));
  if (compiled.some((alt) => alt.length === 0)) throw new BadRequest("The text filter has an empty alternative (check for a stray '|')");
  return (text: string) => {
    const haystack = text.toLowerCase();
    return compiled.some((alt) => {
      let from = 0;
      for (const part of alt) {
        const at = haystack.indexOf(part, from);
        if (at < 0) return false;
        from = at + part.length;
      }
      return true;
    });
  };
}
