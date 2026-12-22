// A recipe as data from outside: the fixer, a Claude session's recipe.json, or a line of the library
// file. Parsed field by field into the shapes of src/contracts.ts; anything else is refused with what
// is wrong. A parsed recipe is only ever read, never run.
import type { Recipe, RecipeInput, RecipeTestSpec, Step, StepTarget, StepValue, ToolScope } from '../contracts.ts';

export type RecipeDraft = Omit<Recipe, 'id' | 'version' | 'score' | 'createdAt'>;
export type Parsed<T> = { ok: true; value: T } | { ok: false; message: string };

/** A name every model provider accepts as a function name. */
export const RECIPE_NAME = /^[a-z][a-z0-9_]{0,63}$/;
/** Long enough for any real target or value; a recipe is not a place for documents. */
const MAX_TEXT = 2000;
const MAX_STEPS = 200;

class Bad extends Error {}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

function text(value: unknown, where: string, opts: { empty?: boolean } = {}): string {
  if (typeof value !== 'string') throw new Bad(`${where} must be text.`);
  if (!opts.empty && value.trim() === '') throw new Bad(`${where} is empty.`);
  if (value.length > MAX_TEXT) throw new Bad(`${where} is longer than ${MAX_TEXT} characters.`);
  return value;
}

function only(value: Record<string, unknown>, keys: string[], where: string): void {
  const extra = Object.keys(value).filter((key) => !keys.includes(key));
  if (extra.length > 0) throw new Bad(`${where} has unknown field${extra.length === 1 ? '' : 's'}: ${extra.join(', ')}.`);
}

function stepValue(value: unknown, where: string, inputs: Set<string>): StepValue {
  if (!isObject(value)) throw new Bad(`${where} must be {"text": ...} or {"input": ...}.`);
  only(value, ['text', 'input'], where);
  if ('text' in value && 'input' in value) throw new Bad(`${where} has both text and input.`);
  if ('input' in value) {
    const name = text(value.input, `${where}.input`);
    if (!inputs.has(name)) throw new Bad(`${where} names input "${name}", which the recipe does not declare.`);
    return { input: name };
  }
  return { text: text(value.text, `${where}.text`) };
}

function target(value: unknown, where: string, inputs: Set<string>): StepTarget {
  if (!isObject(value)) throw new Bad(`${where} must be {"role": ..., "name": ...}.`);
  only(value, ['role', 'name'], where);
  return { role: text(value.role, `${where}.role`), name: stepValue(value.name, `${where}.name`, inputs) };
}

function step(value: unknown, where: string, inputs: Set<string>): Step {
  if (!isObject(value)) throw new Bad(`${where} must be an object.`);
  const kind = value.kind;
  switch (kind) {
    case 'go_to':
      only(value, ['kind', 'url'], where);
      return { kind, url: stepValue(value.url, `${where}.url`, inputs) };
    case 'click':
      only(value, ['kind', 'target', 'optional'], where);
      if (value.optional !== undefined && value.optional !== true) throw new Bad(`${where}.optional must be true when given.`);
      return { kind, target: target(value.target, `${where}.target`, inputs), ...(value.optional === true ? { optional: true } : {}) };
    case 'type':
      only(value, ['kind', 'target', 'value', 'submit'], where);
      if (value.submit !== undefined && typeof value.submit !== 'boolean') throw new Bad(`${where}.submit must be true or false.`);
      return { kind, target: target(value.target, `${where}.target`, inputs), value: stepValue(value.value, `${where}.value`, inputs), ...(value.submit === true ? { submit: true } : {}) };
    case 'choose':
      only(value, ['kind', 'target', 'value'], where);
      return { kind, target: target(value.target, `${where}.target`, inputs), value: stepValue(value.value, `${where}.value`, inputs) };
    case 'scroll':
      only(value, ['kind', 'direction'], where);
      if (value.direction !== 'up' && value.direction !== 'down') throw new Bad(`${where}.direction must be up or down.`);
      return { kind, direction: value.direction };
    case 'wait_for':
      only(value, ['kind', 'target', 'text'], where);
      return {
        kind,
        ...(value.target !== undefined ? { target: target(value.target, `${where}.target`, inputs) } : {}),
        ...(value.text !== undefined ? { text: stepValue(value.text, `${where}.text`, inputs) } : {}),
      };
    case 'read':
      only(value, ['kind', 'target'], where);
      return { kind, ...(value.target !== undefined ? { target: target(value.target, `${where}.target`, inputs) } : {}) };
    case 'save_file':
      only(value, ['kind', 'path'], where);
      return { kind, path: text(value.path, `${where}.path`) };
    case 'run_script':
      only(value, ['kind', 'script', 'language'], where);
      if (value.language !== undefined && !['python', 'node', 'sh'].includes(String(value.language))) throw new Bad(`${where}.language must be python, node or sh.`);
      return { kind, script: text(value.script, `${where}.script`), ...(value.language !== undefined ? { language: value.language as 'python' | 'node' | 'sh' } : {}) };
    default:
      throw new Bad(`${where}.kind must be one of go_to, click, type, choose, scroll, wait_for, read, save_file, run_script.`);
  }
}

function scope(value: unknown): ToolScope {
  if (!isObject(value)) throw new Bad('scope must be an object.');
  if (value.kind === 'site') {
    only(value, ['kind', 'host'], 'scope');
    return { kind: 'site', host: text(value.host, 'scope.host') };
  }
  if (value.kind === 'everywhere') return { kind: 'everywhere' };
  if (value.kind === 'kind') return { kind: 'kind', siteKind: text(value.siteKind, 'scope.siteKind') };
  throw new Bad('scope.kind must be site, everywhere or kind.');
}

function inputsOf(value: unknown): RecipeInput[] {
  if (!Array.isArray(value)) throw new Bad('inputs must be a list.');
  const seen = new Set<string>();
  return value.map((input, n) => {
    const where = `inputs[${n}]`;
    if (!isObject(input)) throw new Bad(`${where} must be an object.`);
    only(input, ['name', 'description', 'required'], where);
    const name = text(input.name, `${where}.name`);
    if (!RECIPE_NAME.test(name)) throw new Bad(`${where}.name "${name}" must be lower-case letters, digits and underscores, starting with a letter.`);
    if (seen.has(name)) throw new Bad(`Input "${name}" is declared twice.`);
    seen.add(name);
    if (typeof input.required !== 'boolean') throw new Bad(`${where}.required must be true or false.`);
    return { name, description: text(input.description, `${where}.description`), required: input.required };
  });
}

function testOf(value: unknown, inputs: RecipeInput[]): RecipeTestSpec {
  if (!isObject(value)) throw new Bad('test must be an object.');
  only(value, ['startUrl', 'inputs', 'success'], 'test');
  const startUrl = text(value.startUrl, 'test.startUrl');
  if (!/^https?:\/\//i.test(startUrl) || !URL.canParse(startUrl)) throw new Bad('test.startUrl must be an http or https address.');
  if (!isObject(value.inputs)) throw new Bad('test.inputs must be an object of texts.');
  const given: Record<string, string> = {};
  for (const [name, v] of Object.entries(value.inputs)) {
    if (!inputs.some((input) => input.name === name)) throw new Bad(`test.inputs gives "${name}", which the recipe does not declare.`);
    given[name] = text(v, `test.inputs.${name}`, { empty: true });
  }
  for (const input of inputs) if (input.required && !(input.name in given)) throw new Bad(`test.inputs is missing the required input "${input.name}".`);
  return { startUrl, inputs: given, success: text(value.success, 'test.success') };
}

/** A draft from outside: what the fixer, the tool smith or a Claude session hands over. Status, switch and origin are set here, not taken from it. */
export function parseRecipeDraft(value: unknown, from: RecipeDraft['from'] = {}): Parsed<RecipeDraft> {
  try {
    if (!isObject(value)) throw new Bad('A recipe must be a JSON object.');
    only(value, ['name', 'scope', 'problem', 'description', 'inputs', 'steps', 'test', 'status', 'on', 'from'], 'The recipe');
    const name = text(value.name, 'name');
    if (!RECIPE_NAME.test(name)) throw new Bad(`"${name}" is not a recipe name: lower-case letters, digits and underscores, starting with a letter.`);
    const inputs = inputsOf(value.inputs);
    const names = new Set(inputs.map((input) => input.name));
    if (!Array.isArray(value.steps) || value.steps.length === 0) throw new Bad('steps must be a list with at least one step.');
    if (value.steps.length > MAX_STEPS) throw new Bad(`A recipe has at most ${MAX_STEPS} steps.`);
    const steps = value.steps.map((s, n) => step(s, `steps[${n}]`, names));
    return {
      ok: true,
      value: {
        name,
        scope: scope(value.scope),
        problem: text(value.problem, 'problem'),
        description: text(value.description, 'description'),
        inputs,
        steps,
        test: testOf(value.test, inputs),
        status: 'draft',
        on: false,
        from,
      },
    };
  } catch (err) {
    if (err instanceof Bad) return { ok: false, message: err.message };
    throw err;
  }
}

/** Says a step in a few words, for a stop and for the safety check: `click button "Search"`. */
export function describeStep(step: Step): string {
  const said = (value: StepValue): string => ('text' in value ? `"${value.text}"` : `{${value.input}}`);
  const at = (t: StepTarget): string => `${t.role} ${said(t.name)}`;
  switch (step.kind) {
    case 'go_to':
      return `go to ${said(step.url)}`;
    case 'click':
      return `click ${at(step.target)}${step.optional ? ' if it is there' : ''}`;
    case 'type':
      return `type ${said(step.value)} into ${at(step.target)}${step.submit ? ' and submit' : ''}`;
    case 'choose':
      return `choose ${said(step.value)} in ${at(step.target)}`;
    case 'scroll':
      return `scroll ${step.direction}`;
    case 'wait_for':
      return `wait for ${[step.target ? at(step.target) : '', step.text ? `the text ${said(step.text)}` : ''].filter(Boolean).join(' and ') || 'the page to change'}`;
    case 'read':
      return step.target ? `read ${at(step.target)}` : 'read the page';
    case 'save_file':
      return `save the page as ${step.path}`;
    case 'run_script':
      return 'run a script on the computer';
  }
}
