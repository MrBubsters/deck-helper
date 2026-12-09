import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import { analysis, nameKey } from "../src/index.ts";
import * as shared from "../src/shared.ts";

describe("shared (browser-safe) card rules", () => {
  test("no runtime imports, so the web UI can bundle it", () => {
    const source = readFileSync(join(import.meta.dirname, "../src/shared.ts"), "utf8");
    const imports = source.split("\n").filter((line) => /^\s*(import|export)\b.*\bfrom\b/.test(line) && !/^\s*import type\b/.test(line));
    assert.deepEqual(imports, []);
  });

  test("the main entry exports the same values", () => {
    assert.equal(analysis.ROLES, shared.ROLES);
    assert.equal(analysis.TARGETS, shared.TARGETS);
    assert.equal(analysis.primaryType, shared.primaryType);
    assert.equal(nameKey, shared.nameKey);
  });

  test("primaryType: front face, lands first, missing card", () => {
    assert.equal(shared.primaryType({ type_line: "Artifact Land" }), "Land");
    assert.equal(shared.primaryType({ type_line: "Land Creature — Forest Dryad" }), "Land");
    assert.equal(shared.primaryType({ type_line: "Sorcery // Land" }), "Sorcery");
    assert.equal(shared.primaryType({ type_line: "Legendary Enchantment Creature — God" }), "Creature");
    assert.equal(shared.primaryType(undefined), "Other");
  });

  test("nameKey: case-insensitive, double-faced cards by their front face", () => {
    assert.equal(nameKey("Delver of Secrets // Insectile Aberration"), "delver of secrets");
    assert.equal(nameKey("  SOL RING "), "sol ring");
  });
});
