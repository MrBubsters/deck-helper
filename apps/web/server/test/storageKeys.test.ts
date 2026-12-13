import assert from "node:assert/strict";
import { test } from "node:test";
import { accountKey } from "../../src/storageKeys.ts";

test("browser state for a deck is kept per account; without accounts the key is unchanged", () => {
  // two accounts on one browser, each with a deck called krenko: their combo pieces don't mix
  const alice = accountKey("dh.game.krenko", "u-alice"), bob = accountKey("dh.game.krenko", "u-bob");
  assert.notEqual(alice, bob);
  assert.notEqual(alice, "dh.game.krenko");
  assert.equal(accountKey("dh.game.krenko", null), "dh.game.krenko", "local use keeps the state saved before accounts");
});
