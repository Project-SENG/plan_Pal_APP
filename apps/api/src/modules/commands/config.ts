import { ConfigurationError } from '../../config.js';

/**
 * DC-021 server setting. Typed and spoken AI commands are a paid capability
 * (Section 21: paid wallet only, no free subsidy) and stay OFF unless enabled.
 * Until entitlements (DC-056/058) and AI consent (DC-041) exist, only owners in
 * COMMANDS_ALLOWED_OWNERS (funded test accounts) may use them.
 */
export type CommandsConfig = Readonly<{ apiKey: string; model: string; allowedOwners: ReadonlySet<string> }>;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function commandsConfig(env: Readonly<Record<string, string | undefined>>): CommandsConfig | undefined {
  const enabled = (env.COMMANDS_ENABLED ?? '').trim().toLowerCase();
  if (enabled === '' || enabled === 'false') return undefined;
  const errors: string[] = [];
  if (enabled !== 'true') errors.push('COMMANDS_ENABLED');
  const apiKey = env.OPENAI_API_KEY?.trim() ?? '';
  const model = env.OPENAI_MODEL_ID?.trim() ?? '';
  if (!apiKey) errors.push('OPENAI_API_KEY');
  if (!model || !/^[A-Za-z0-9._:-]{1,100}$/.test(model)) errors.push('OPENAI_MODEL_ID');
  const owners = (env.COMMANDS_ALLOWED_OWNERS ?? '').split(',').map((item) => item.trim()).filter(Boolean);
  if (owners.length === 0 || owners.some((owner) => !uuid.test(owner))) errors.push('COMMANDS_ALLOWED_OWNERS');
  if (errors.length) throw new ConfigurationError(errors); // names only, never values
  return Object.freeze({ apiKey, model, allowedOwners: new Set(owners.map((owner) => owner.toLowerCase())) });
}
