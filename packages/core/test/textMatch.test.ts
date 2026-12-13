import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { TextPatternError, textMatcher } from "../src/textMatch.ts";

const ORACLE = "Whenever another creature you control dies, create a 1/1 black Rat creature token. Sacrifice a Rat: Draw a card.";

describe("textMatcher", () => {
  test("words, phrases, either-or and in-order gaps, ignoring case", () => {
    assert.equal(textMatcher("sacrifice")(ORACLE), true);
    assert.equal(textMatcher("WHENEVER ANOTHER creature")(ORACLE), true);
    assert.equal(textMatcher("flying|dies")(ORACLE), true);
    assert.equal(textMatcher("flying|trample")(ORACLE), false);
    assert.equal(textMatcher("whenever.*dies.*token")(ORACLE), true);
    assert.equal(textMatcher("token.*whenever")(ORACLE), false, "parts must appear in order");
    assert.equal(textMatcher("\\bdies\\b")(ORACLE), true, "\\b is accepted and ignored");
    assert.equal(textMatcher("1/1")(ORACLE), true);
    assert.equal(textMatcher("rat\\: draw")(ORACLE), true, "escaped characters are literal");
  });

  test("other regex syntax is refused with a hint, not silently run", () => {
    for (const bad of ["(dies|sacrifice)", "[a-z]+", "a+", "colou?r", "x{2}", "^draw", "draw$", "a.b", "*", "a|", "|a", "x\\", "a".repeat(201)])
      assert.throws(() => textMatcher(bad), TextPatternError, bad);
    assert.throws(() => textMatcher("(.*.*){6}#"), /a\|b/, "the message says what to write instead");
  });

  test("runs in linear time on hostile input", () => {
    const long = "a".repeat(200_000);
    const started = performance.now();
    textMatcher("a.*a.*a.*a.*a.*a.*a.*a.*b|aaaaaaaaaaaaaaaaaaaab")(long);
    assert.ok(performance.now() - started < 500, "no catastrophic backtracking");
  });
});
