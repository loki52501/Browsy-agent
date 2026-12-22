// use_recipe: the one tool through which an agent uses recipes. It is offered with the list of the
// recipes for the sites the worker is on; the agent picks one by name and gives its inputs, and the
// replayer does the steps. Every use is scored in the library.
import type { Telemetry } from '../monitor/Telemetry.ts';
import type { Recipe, Tool, ToolResult } from '../contracts.ts';
import { createReplayer } from './replay.ts';

export const USE_RECIPE = 'use_recipe';

const line = (recipe: Recipe): string =>
  `- ${recipe.name}(${recipe.inputs.map((i) => `${i.name}${i.required ? '' : '?'}`).join(', ')}): ${recipe.description} Saves: ${recipe.problem}${recipe.inputs.length > 0 ? ` Inputs: ${recipe.inputs.map((i) => `${i.name}, ${i.description}`).join('; ')}.` : ''}`;

/** The tool for these recipes, or undefined when there are none. */
export function useRecipeTool(recipes: Recipe[], deps: { record: (id: Recipe['id'], passed: boolean) => Promise<void>; replayer?: ReturnType<typeof createReplayer>; telemetry?: Telemetry }): Tool | undefined {
  if (recipes.length === 0) return undefined;
  const byName = new Map(recipes.map((recipe) => [recipe.name, recipe]));
  const replayer = deps.replayer ?? createReplayer(deps.telemetry ? { telemetry: deps.telemetry } : {});
  const problem = (args: Record<string, unknown>): string | undefined => {
    const recipe = typeof args.name === 'string' ? byName.get(args.name) : undefined;
    if (!recipe) return `name must be one of: ${[...byName.keys()].join(', ')}.`;
    const given = args.inputs ?? {};
    if (typeof given !== 'object' || given === null || Array.isArray(given)) return 'inputs must be an object of texts.';
    const entries = Object.entries(given);
    const unknown = entries.filter(([key]) => !recipe.inputs.some((i) => i.name === key)).map(([key]) => key);
    if (unknown.length > 0) return `${recipe.name} has no input ${unknown.join(', ')}.`;
    if (entries.some(([, value]) => typeof value !== 'string')) return 'Every input is text.';
    const missing = recipe.inputs.filter((i) => i.required && !(i.name in given)).map((i) => i.name);
    return missing.length > 0 ? `${recipe.name} needs ${missing.join(', ')}.` : undefined;
  };
  return {
    name: USE_RECIPE,
    description: [
      'Use a saved recipe: a way through a job on this site that worked before. Our code does its steps in your browser and tells you the result.',
      'If a step no longer fits the page, it stops and says which step; carry on by hand from there.',
      'Recipes:',
      ...recipes.map(line),
    ].join('\n'),
    inputs: {
      type: 'object',
      properties: {
        name: { type: 'string', enum: [...byName.keys()], description: 'The recipe to use.' },
        inputs: { type: 'object', additionalProperties: { type: 'string' }, description: 'The recipe inputs, each as text.' },
      },
      required: ['name'],
    },
    family: 'recipe',
    levels: ['worker'],
    scope: { kind: 'everywhere' },
    needsYes: false,
    answersLater: false,
    check(args) {
      const p = problem(args);
      return p ? { ok: false, message: p } : { ok: true };
    },
    async run(args, ctx): Promise<ToolResult> {
      const p = problem(args);
      if (p) return { kind: 'error', errorClass: 'bad_args', message: p };
      const recipe = byName.get(args.name as string)!;
      const result = await replayer.replay(recipe, (args.inputs ?? {}) as Record<string, string>, ctx);
      await deps.record(recipe.id, result.kind === 'ok').catch(() => undefined);
      return result;
    },
  };
}
