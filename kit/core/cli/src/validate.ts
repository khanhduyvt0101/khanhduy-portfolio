/**
 * A small JSON Schema (draft 2020-12) validator covering what the kit schemas use: type, enum, const, properties,
 * required, additionalProperties, patternProperties, items, minItems, uniqueItems, pattern, minLength, minimum,
 * anyOf, oneOf and local `$ref` (`#/$defs/<name>`).
 */
export interface Schema {
  $ref?: string;
  $defs?: Record<string, Schema>;
  type?: string | string[];
  enum?: unknown[];
  const?: unknown;
  properties?: Record<string, Schema>;
  patternProperties?: Record<string, Schema>;
  required?: string[];
  additionalProperties?: boolean | Schema;
  items?: Schema;
  minItems?: number;
  uniqueItems?: boolean;
  pattern?: string;
  minLength?: number;
  minimum?: number;
  anyOf?: Schema[];
  oneOf?: Schema[];
  [keyword: string]: unknown;
}

function typeOf(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  if (typeof value === "number") return Number.isInteger(value) ? "integer" : "number";
  return typeof value;
}

function typeMatches(value: unknown, type: string): boolean {
  const actual = typeOf(value);
  return actual === type || (type === "number" && actual === "integer");
}

function check(value: unknown, schema: Schema, root: Schema, path: string, errors: string[]): void {
  if (schema.$ref) {
    const name = schema.$ref.replace("#/$defs/", "");
    const target = root.$defs?.[name];
    if (!target) errors.push(`${path}: unresolved $ref ${schema.$ref}`);
    else check(value, target, root, path, errors);
    return;
  }
  if (schema.type) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.some((t) => typeMatches(value, t))) {
      errors.push(`${path}: expected ${types.join("|")}, got ${typeOf(value)}`);
      return;
    }
  }
  if (schema.const !== undefined && value !== schema.const)
    errors.push(`${path}: must be ${JSON.stringify(schema.const)}`);
  if (schema.enum && !schema.enum.includes(value))
    errors.push(`${path}: must be one of ${JSON.stringify(schema.enum)}`);
  for (const keyword of ["anyOf", "oneOf"] as const) {
    const options = schema[keyword];
    if (!options) continue;
    const passing = options.filter((option) => validate(value, option, root).length === 0).length;
    if (keyword === "anyOf" ? passing === 0 : passing !== 1) errors.push(`${path}: does not match ${keyword}`);
  }
  if (typeof value === "string") {
    if (schema.minLength !== undefined && value.length < schema.minLength) errors.push(`${path}: too short`);
    if (schema.pattern && !new RegExp(schema.pattern).test(value)) errors.push(`${path}: must match ${schema.pattern}`);
  }
  if (typeof value === "number" && schema.minimum !== undefined && value < schema.minimum)
    errors.push(`${path}: must be >= ${schema.minimum}`);
  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems)
      errors.push(`${path}: needs ${schema.minItems}+ items`);
    if (schema.uniqueItems && new Set(value.map((v) => JSON.stringify(v))).size !== value.length)
      errors.push(`${path}: items must be unique`);
    const { items } = schema;
    if (items) for (const [i, item] of value.entries()) check(item, items, root, `${path}[${i}]`, errors);
  } else if (typeof value === "object" && value !== null) {
    const record = value as Record<string, unknown>;
    for (const key of schema.required ?? []) if (!(key in record)) errors.push(`${path}: missing "${key}"`);
    for (const [key, item] of Object.entries(record)) {
      const at = path ? `${path}.${key}` : key;
      const property = schema.properties?.[key];
      const patterns = Object.entries(schema.patternProperties ?? {}).filter(([p]) => new RegExp(p).test(key));
      if (property) check(item, property, root, at, errors);
      for (const [, patternSchema] of patterns) check(item, patternSchema, root, at, errors);
      if (property || patterns.length) continue;
      if (schema.additionalProperties === false) errors.push(`${at}: unknown property`);
      else if (typeof schema.additionalProperties === "object")
        check(item, schema.additionalProperties, root, at, errors);
    }
  }
}

/** Returns a list of problems; empty when `value` is valid. */
export function validate(value: unknown, schema: Schema, root: Schema = schema): string[] {
  const errors: string[] = [];
  check(value, schema, root, "", errors);
  return errors;
}
