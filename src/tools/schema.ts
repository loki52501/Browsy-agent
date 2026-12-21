// The small part of JSON Schema the tools use for their inputs, and a check of arguments against it.
// A tool's schema is the one description of its arguments: the model reads it and check() enforces it.

export type Schema = Record<string, unknown>;

export const obj = (properties: Record<string, Schema>, required: string[] = []): Schema => ({ type: 'object', properties, required });
export const str = (description: string, choices?: readonly string[]): Schema => ({ type: 'string', description, ...(choices ? { enum: choices } : {}) });
export const num = (description: string): Schema => ({ type: 'number', description });
export const bool = (description: string): Schema => ({ type: 'boolean', description });
export const list = (items: Schema, description: string): Schema => ({ type: 'array', items, description, minItems: 1 });

const kindOf = (value: unknown): string => (value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value);

/** The first way `value` does not fit `schema`, as a sentence for the model, or undefined when it fits. */
export function mismatch(schema: Schema, value: unknown, path = 'The arguments'): string | undefined {
  const anyOf = schema.anyOf as Schema[] | undefined;
  if (anyOf) return anyOf.some((option) => mismatch(option, value, path) === undefined) ? undefined : `${path} ${String(schema.description ?? 'did not match any allowed form')}.`;
  const type = schema.type as string | undefined;
  const kind = kindOf(value);
  if (type && kind !== type) return `${path} must be ${type === 'object' || type === 'array' ? `an ${type}` : `a ${type}`}, not ${kind === 'object' || kind === 'array' ? `an ${kind}` : kind}.`;
  if (type === 'number' && !Number.isFinite(value)) return `${path} must be a finite number.`;
  const choices = schema.enum as unknown[] | undefined;
  if (choices && !choices.includes(value)) return `${path} must be one of: ${choices.join(', ')}.`;
  if (type === 'object') {
    const record = value as Record<string, unknown>;
    const properties = (schema.properties ?? {}) as Record<string, Schema>;
    for (const name of (schema.required ?? []) as string[]) {
      if (record[name] === undefined) return `${path === 'The arguments' ? 'The arguments need' : `${path} needs`} "${name}".`;
    }
    for (const [name, property] of Object.entries(properties)) {
      if (record[name] === undefined) continue;
      const problem = mismatch(property, record[name], `"${path === 'The arguments' ? name : `${path.replace(/^"|"$/g, '')}.${name}`}"`);
      if (problem) return problem;
    }
  }
  if (type === 'array') {
    const items = value as unknown[];
    if (typeof schema.minItems === 'number' && items.length < schema.minItems) return `${path} must hold at least ${schema.minItems} item${schema.minItems === 1 ? '' : 's'}.`;
    const each = schema.items as Schema | undefined;
    for (const [index, item] of items.entries()) {
      const problem = each ? mismatch(each, item, `"${path.replace(/^"|"$/g, '')}[${index}]"`) : undefined;
      if (problem) return problem;
    }
  }
  return undefined;
}
