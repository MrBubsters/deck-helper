/**
 * A small argparse-style parser for dh's nested subcommands: positionals (optional / variadic), string,
 * number and boolean options, repeatable options (--theme a --theme b), and multi-value options
 * (--add "Card A" "Card B"). Generates help text from the same spec.
 */

export interface OptSpec {
  type: "string" | "number" | "boolean";
  /** Repeatable: every occurrence appends (argparse action="append"). */
  multiple?: boolean;
  /** Takes every following value up to the next option (argparse nargs="+"). */
  variadic?: boolean;
  choices?: readonly string[];
  default?: unknown;
  short?: string;
  required?: boolean;
  help?: string;
}
export interface PosSpec {
  name: string;
  variadic?: boolean;
  optional?: boolean;
  help?: string;
}
export interface CommandSpec {
  help: string;
  positionals?: PosSpec[];
  options?: Record<string, OptSpec>;
}

export class UsageError extends Error {
  override name = "UsageError";
}

const camel = (k: string) => k.replace(/-([a-z])/g, (_, c: string) => c.toUpperCase());

export function parse(spec: CommandSpec, argv: string[]): Record<string, any> {
  const opts = spec.options ?? {};
  const byShort = new Map(Object.entries(opts).filter(([, o]) => o.short).map(([k, o]) => [o.short!, k]));
  const out: Record<string, any> = {};
  for (const [k, o] of Object.entries(opts)) out[camel(k)] = o.default ?? (o.multiple || o.variadic ? [] : o.type === "boolean" ? false : undefined);
  const pos: string[] = [];
  const isOpt = (t: string) => /^--?[A-Za-z]/.test(t);

  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i];
    if (tok === "--") {
      pos.push(...argv.slice(i + 1));
      break;
    }
    if (!isOpt(tok)) {
      pos.push(tok);
      continue;
    }
    let [key, inline] = tok.startsWith("--") ? [tok.slice(2), undefined as string | undefined] : [byShort.get(tok.slice(1)) ?? tok.slice(1), undefined];
    if (key.includes("=")) [key, inline] = [key.slice(0, key.indexOf("=")), key.slice(key.indexOf("=") + 1)];
    const o = opts[key];
    if (!o) throw new UsageError(`unknown option ${tok}`);
    const name = camel(key);
    if (o.type === "boolean") {
      out[name] = true;
      continue;
    }
    const take = (v: string | undefined): unknown => {
      if (v === undefined) throw new UsageError(`option --${key} needs a value`);
      if (o.choices && !o.choices.includes(v)) throw new UsageError(`--${key} must be one of: ${o.choices.join(", ")}`);
      if (o.type === "number") {
        const n = Number(v);
        if (Number.isNaN(n)) throw new UsageError(`--${key} must be a number`);
        return n;
      }
      return v;
    };
    if (o.variadic) {
      const vals: unknown[] = inline !== undefined ? [take(inline)] : [];
      while (i + 1 < argv.length && !isOpt(argv[i + 1])) vals.push(take(argv[++i]));
      if (!vals.length) throw new UsageError(`option --${key} needs at least one value`);
      out[name] = [...out[name], ...vals];
    } else {
      const v = take(inline ?? argv[++i]);
      if (o.multiple) out[name] = [...out[name], v];
      else out[name] = v;
    }
  }

  const specs = spec.positionals ?? [];
  let p = 0;
  for (const ps of specs) {
    if (ps.variadic) {
      out[camel(ps.name)] = pos.slice(p);
      if (!out[camel(ps.name)].length && !ps.optional) throw new UsageError(`missing <${ps.name}>`);
      p = pos.length;
    } else if (p < pos.length) out[camel(ps.name)] = pos[p++];
    else if (!ps.optional) throw new UsageError(`missing <${ps.name}>`);
  }
  if (p < pos.length) throw new UsageError(`unexpected argument: ${pos[p]}`);
  for (const [k, o] of Object.entries(opts)) if (o.required && out[camel(k)] === undefined) throw new UsageError(`--${k} is required`);
  return out;
}

export function usage(path: string, spec: CommandSpec): string {
  const pos = (spec.positionals ?? []).map((p) => (p.optional ? `[${p.name}${p.variadic ? "..." : ""}]` : `<${p.name}>${p.variadic ? "..." : ""}`)).join(" ");
  const lines = [`usage: dh ${path}${pos ? " " + pos : ""}${spec.options && Object.keys(spec.options).length ? " [options]" : ""}`, "", spec.help];
  const opts = Object.entries(spec.options ?? {});
  if (opts.length) {
    lines.push("", "options:");
    for (const [k, o] of opts) {
      const flag = `${o.short ? `-${o.short}, ` : ""}--${k}${o.type === "boolean" ? "" : o.choices ? ` {${o.choices.join(",")}}` : ` <${o.type === "number" ? "n" : "value"}>`}${o.variadic ? "..." : ""}`;
      lines.push(`  ${flag.padEnd(34)} ${o.help ?? ""}${o.multiple ? " (repeatable)" : ""}${o.default !== undefined && o.type !== "boolean" ? ` [default: ${o.default}]` : ""}`);
    }
  }
  return lines.join("\n");
}
