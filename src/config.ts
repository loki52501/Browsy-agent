import type { EndpointKind, ModelChoice, Role } from './contracts.ts';

export type Config = {
  telegramToken: string;
  telegramBaseUrl?: string;
  /** Empty means pairing mode: the bot only tells a chat its id. */
  allowedChatIds: number[];
  panelPort: number;
  /** Host names the panel also answers to besides loopback, such as a Tailscale name. */
  panelHosts?: string[];
  dataDir: string;
  browser: { kind: 'local'; headless: boolean } | { kind: 'notte'; apiKey: string };
  defaults: Record<Role, ModelChoice>;
  /** BROWSY_WORKER_MODEL: the model of subordinates and workers. Absent: they run on the lead model. */
  workerModel?: ModelChoice;
  /** The agents' computers: a smol machine per user, made from this image. Absent: workers have no computer. */
  computer?: { smolApiKey: string; smolBaseUrl?: string; image: string };
};

type Env = Record<string, string | undefined>;
type EndpointInfo = { name: string; kind: EndpointKind };

const STARTING_MODELS: Record<EndpointKind, Partial<Record<Role, string>>> = {
  anthropic: { lead: 'claude-opus-5-5', judge: 'claude-haiku-5-5' },
  openai: {},
};

/** "endpoint:model", or a bare model id on `fallback`. Model ids may contain colons themselves. */
export function parseModelChoice(spec: string, endpoints: EndpointInfo[], fallback: string): ModelChoice | undefined {
  const text = spec.trim();
  const colon = text.indexOf(':');
  if (colon > 0 && endpoints.some((endpoint) => endpoint.name === text.slice(0, colon))) {
    const model = text.slice(colon + 1).trim();
    return model ? { endpoint: text.slice(0, colon), model } : undefined;
  }
  return text ? { endpoint: fallback, model: text } : undefined;
}

const positiveInt = (value: string | undefined, fallback: number): number => {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
};

/** Throws one Error listing everything that is missing, so setup is fixed in one pass. */
export function readConfig(env: Env, endpoints: EndpointInfo[]): Config {
  const missing: string[] = [];
  if (!env.TELEGRAM_BOT_TOKEN) missing.push('TELEGRAM_BOT_TOKEN (the bot token from @BotFather)');
  const first = endpoints[0];
  if (!first) missing.push('ANTHROPIC_API_KEY or OPENAI_API_KEY (at least one model endpoint)');

  const roleModel = (role: Role, variable: string, inherit?: ModelChoice): ModelChoice | undefined => {
    if (!first) return undefined;
    const spec = env[variable];
    if (spec) {
      const parsed = parseModelChoice(spec, endpoints, first.name);
      if (!parsed) missing.push(`${variable} (could not read "${spec}"; use endpoint:model)`);
      return parsed;
    }
    const starting = STARTING_MODELS[first.kind][role];
    if (starting) return { endpoint: first.name, model: starting };
    if (inherit) return inherit;
    missing.push(`${variable} (no built-in starting model for the ${first.name} endpoint; use endpoint:model)`);
    return undefined;
  };
  const lead = roleModel('lead', 'BROWSY_LEAD_MODEL');
  const judge = roleModel('judge', 'BROWSY_JUDGE_MODEL', lead);
  const workerSpec = env.BROWSY_WORKER_MODEL?.trim();
  const workerModel = workerSpec && first ? parseModelChoice(workerSpec, endpoints, first.name) : undefined;
  if (workerSpec && !workerModel) missing.push(`BROWSY_WORKER_MODEL (could not read "${workerSpec}"; use endpoint:model)`);

  const wantsNotte = env.BROWSY_BROWSER ? env.BROWSY_BROWSER === 'notte' : Boolean(env.NOTTE_API_KEY);
  if (wantsNotte && !env.NOTTE_API_KEY) missing.push('NOTTE_API_KEY (BROWSY_BROWSER is notte)');

  const allowedChatIds = (env.TELEGRAM_ALLOWED_CHAT_IDS ?? '')
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean)
    .map(Number);
  if (allowedChatIds.some((id) => !Number.isInteger(id))) missing.push('TELEGRAM_ALLOWED_CHAT_IDS (must be numbers, comma-separated)');

  if (missing.length > 0 || !lead || !judge) {
    throw new Error('Browsy cannot start. Set these in .env:\n' + missing.map((line) => '  - ' + line).join('\n'));
  }
  return {
    telegramToken: env.TELEGRAM_BOT_TOKEN ?? '',
    telegramBaseUrl: env.BROWSY_TELEGRAM_BASE_URL || undefined,
    allowedChatIds,
    panelPort: env.BROWSY_PANEL_PORT === '0' ? 0 : positiveInt(env.BROWSY_PANEL_PORT, 4317),
    panelHosts: (env.BROWSY_PANEL_HOSTS ?? '').split(',').map((name) => name.trim().toLowerCase()).filter(Boolean),
    dataDir: env.BROWSY_DATA_DIR || 'data',
    browser: wantsNotte
      ? { kind: 'notte', apiKey: env.NOTTE_API_KEY ?? '' }
      : { kind: 'local', headless: env.BROWSY_HEADLESS !== '0' },
    defaults: { lead, judge },
    ...(workerModel ? { workerModel } : {}),
    ...(env.SMOLMACHINES_API_KEY && env.BROWSY_COMPUTER_IMAGE
      ? { computer: { smolApiKey: env.SMOLMACHINES_API_KEY, image: env.BROWSY_COMPUTER_IMAGE, ...(env.SMOLMACHINES_BASE_URL ? { smolBaseUrl: env.SMOLMACHINES_BASE_URL } : {}) } }
      : {}),
  };
}
