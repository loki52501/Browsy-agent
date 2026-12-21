// One run's items, in the order they happened. Lives only as long as the run.
import type { Item, TaskMemory } from '../contracts.ts';

/** A rough size: about four characters to a token, the same count the agent loop uses. */
const CHARS_PER_TOKEN = 4;

export function estimateTokens(item: Item): number {
  return Math.ceil(JSON.stringify(item).length / CHARS_PER_TOKEN);
}

export function createTaskMemory(seed: readonly Item[] = []): TaskMemory {
  let items = [...seed];
  let compacting: Promise<void> | undefined;

  return {
    items: () => [...items],
    append(item) {
      items.push(item);
    },
    forModel: (limitTokens) => fit(items, limitTokens),
    compact(model) {
      compacting ??= (async () => {
        const taken = items.length;
        try {
          const shorter = await model.compact(items.slice(0, taken));
          // Items that arrived while the model was working stay, after the shorter ones.
          items = [...shorter, ...items.slice(taken)];
        } finally {
          compacting = undefined;
        }
      })();
      return compacting;
    },
  };
}

/**
 * The latest summary, then the newest steps that fit. A step is one model reply (its reasoning,
 * text and tool calls) with the results of those calls, or one message from the person. Steps
 * are kept or dropped whole, so a tool result never arrives without its call and reasoning never
 * loses the reply it belongs to. The newest step is always kept, even over the limit: a model
 * that is never shown its latest result would repeat the same call for ever.
 */
function fit(items: readonly Item[], limitTokens: number): Item[] {
  const summaryAt = items.findLastIndex((item) => item.kind === 'summary');
  const summary = items[summaryAt];
  let left = limitTokens - (summary ? estimateTokens(summary) : 0);
  const kept: Item[][] = [];
  for (const step of steps(items.slice(summaryAt + 1)).reverse()) {
    const size = step.reduce((sum, item) => sum + estimateTokens(item), 0);
    if (size > left && kept.length > 0) break;
    kept.unshift(step);
    left -= size;
  }
  return [...(summary ? [summary] : []), ...kept.flat()];
}

function steps(items: readonly Item[]): Item[][] {
  const out: Item[][] = [];
  let previous: Item | undefined;
  for (const item of items) {
    const current = out.at(-1);
    const startsStep = fromPerson(item) || (fromModel(item) && !(previous && fromModel(previous)));
    if (current && !startsStep) current.push(item);
    else out.push([item]);
    previous = item;
  }
  return out;
}

function fromPerson(item: Item): boolean {
  return item.kind === 'message' && item.role === 'user';
}

function fromModel(item: Item): boolean {
  return item.kind === 'reasoning' || item.kind === 'tool_call' || (item.kind === 'message' && item.role === 'assistant');
}
