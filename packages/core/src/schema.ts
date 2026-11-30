/**
 * Minimal JSON Schema builders + validator for tool inputs (no dependencies).
 *
 * The same schemas go to MCP clients (tools/list) and to the Claude API (tool input_schema), and the
 * validator checks arguments before a tool runs, so a malformed call becomes a clear error result
 * instead of a crash or a silently wrong edit.
 */

export interface JsonSchema {
  type?: "string" | "integer" | "number" | "boolean" | "array" | "object";
  description?: string;
  enum?: string[];
  default?: unknown;
  minimum?: number;
  maximum?: number;
  items?: JsonSchema;
  properties?: Record<string, JsonSchema>;
  required?: string[];
  /** false: reject unknown keys; a schema: every other key must match it (a map). */
  additionalProperties?: boolean | JsonSchema;
}

export const s = {
  string: (description?: string, extra: Partial<JsonSchema> = {}): JsonSchema => ({ type: "string", ...(description && { description }), ...extra }),
  integer: (description?: string, extra: Partial<JsonSchema> = {}): JsonSchema => ({ type: "integer", ...(description && { description }), ...extra }),
  number: (description?: string, extra: Partial<JsonSchema> = {}): JsonSchema => ({ type: "number", ...(description && { description }), ...extra }),
  boolean: (description?: string, extra: Partial<JsonSchema> = {}): JsonSchema => ({ type: "boolean", ...(description && { description }), ...extra }),
  enum: (values: string[], description?: string, extra: Partial<JsonSchema> = {}): JsonSchema => ({ type: "string", enum: values, ...(description && { description }), ...extra }),
  array: (items: JsonSchema, description?: string, extra: Partial<JsonSchema> = {}): JsonSchema => ({ type: "array", items, ...(description && { description }), ...extra }),
  /** A map from any string key to values matching `values`. */
  map: (values: JsonSchema, description?: string): JsonSchema => ({ type: "object", properties: {}, additionalProperties: values, ...(description && { description }) }),
  /** Object with `required` listed explicitly; unknown keys are rejected. */
  object: (properties: Record<string, JsonSchema>, required: string[] = [], description?: string): JsonSchema => ({
    type: "object", properties, required, additionalProperties: false, ...(description && { description }),
  }),
};

const typeOf = (v: unknown): string =>
  v === null ? "null" : Array.isArray(v) ? "array" : typeof v === "number" ? (Number.isInteger(v) ? "integer" : "number") : typeof v;

/**
 * Validate `value` against `schema`. Optional fields sent as null are treated as absent (MCP clients and
 * models often send null for "not given"). Returns the cleaned value and a list of problems.
 */
export function validate(schema: JsonSchema, value: unknown, path = "input"): { value: unknown; errors: string[] } {
  const errors: string[] = [];
  const t = typeOf(value);
  switch (schema.type) {
    case "object": {
      if (t !== "object") return { value, errors: [`${path} must be an object`] };
      const out: Record<string, unknown> = {};
      const props = schema.properties ?? {};
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        if (!(k in props)) {
          const extra = schema.additionalProperties;
          if (extra && typeof extra === "object") {
            const r = validate(extra, v, `${path}.${k}`);
            errors.push(...r.errors);
            out[k] = r.value;
          } else if (extra === false) errors.push(`${path}.${k} is not a known field (expected: ${Object.keys(props).join(", ") || "none"})`);
          continue;
        }
        if (v === null && !(schema.required ?? []).includes(k)) continue;
        const r = validate(props[k], v, `${path}.${k}`);
        errors.push(...r.errors);
        out[k] = r.value;
      }
      for (const k of schema.required ?? []) if (out[k] === undefined) errors.push(`${path}.${k} is required`);
      return { value: out, errors };
    }
    case "array": {
      if (t !== "array") return { value, errors: [`${path} must be an array`] };
      const out = (value as unknown[]).map((v, i) => {
        const r = schema.items ? validate(schema.items, v, `${path}[${i}]`) : { value: v, errors: [] };
        errors.push(...r.errors);
        return r.value;
      });
      return { value: out, errors };
    }
    case "integer":
      if (t !== "integer") return { value, errors: [`${path} must be a whole number`] };
      break;
    case "number":
      if (t !== "integer" && t !== "number") return { value, errors: [`${path} must be a number`] };
      break;
    case "string":
      if (t !== "string") return { value, errors: [`${path} must be a string`] };
      if (schema.enum && !schema.enum.includes(value as string)) errors.push(`${path} must be one of: ${schema.enum.join(", ")}`);
      break;
    case "boolean":
      if (t !== "boolean") return { value, errors: [`${path} must be true or false`] };
      break;
  }
  if (typeof value === "number") {
    if (schema.minimum !== undefined && value < schema.minimum) errors.push(`${path} must be >= ${schema.minimum}`);
    if (schema.maximum !== undefined && value > schema.maximum) errors.push(`${path} must be <= ${schema.maximum}`);
  }
  return { value, errors };
}
