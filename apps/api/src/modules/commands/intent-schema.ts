/**
 * DC-021: what the model may say, and nothing more.
 *
 * The model proposes an intent and the user's words for each field. It never
 * writes, never sees task IDs, never computes dates (it copies the user's date
 * words), and its output is validated against this strict schema before the
 * server looks at it. Every decision that matters (which of
 * the user's tasks, which exact instant, whether to ask) is made by the server
 * in resolve.ts.
 */
import { Ajv2020 } from 'ajv/dist/2020.js';

/** Bump whenever the instructions or this schema change (recorded on every draft path, and in the evaluation). */
export const PROMPT_VERSION = 'dc021-intent-2';

export const INTENTS = ['create_task', 'edit_task', 'complete_task', 'reopen_task', 'schedule', 'reschedule', 'unschedule', 'generate_plan'] as const;
export type Intent = (typeof INTENTS)[number];

/** Server-side limits, checked by parseInterpretation (not sent to the provider, see PROVIDER_SCHEMA). */
const nullableString = (maxLength: number) => ({ type: ['string', 'null'], maxLength });
/**
 * Date and time words exactly as the user said them ("by Friday", "tomorrow at 3pm", "the 15th").
 * The model never computes a date: the server resolves the phrase with DC-010's resolveDatePhrase.
 */
const datePhrase = { type: ['string', 'null'], maxLength: 120, description: 'The user\'s own date/time words, copied as said; null if none.' };

/**
 * The full schema the server validates against: strict structure AND every length/size limit.
 * Model output that does not match it exactly is rejected, never partially used.
 */
export const INTERPRETATION_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['intent', 'unsupported_request', 'target', 'changes', 'when', 'plan', 'ambiguities'],
  properties: {
    intent: { type: ['string', 'null'], enum: [...INTENTS, null] },
    unsupported_request: { type: ['string', 'null'], enum: ['delete_task', 'other', null], description: 'Set when the user asks for something outside the supported intents.' },
    target: {
      type: 'object', additionalProperties: false, required: ['title_phrase', 'task_id'],
      properties: {
        title_phrase: nullableString(120),
        task_id: { type: ['string', 'null'], maxLength: 64, description: 'Always null unless the user typed an id.' },
      },
    },
    changes: {
      type: 'object', additionalProperties: false, required: ['title', 'notes', 'duration_minutes', 'deadline'],
      properties: {
        title: nullableString(120),
        notes: nullableString(2000),
        duration_minutes: { type: ['integer', 'null'], minimum: 1, maximum: 1440 },
        deadline: datePhrase,
      },
    },
    when: datePhrase,
    plan: {
      type: 'object', additionalProperties: false, required: ['range', 'include_Q3', 'include_Q4'],
      properties: {
        range: { type: ['string', 'null'], enum: ['this_week', 'next_week', 'two_weeks', null] },
        include_Q3: { type: ['boolean', 'null'] },
        include_Q4: { type: ['boolean', 'null'] },
      },
    },
    ambiguities: { type: 'array', maxItems: 3, items: { type: 'string', maxLength: 300 } },
  },
} as const;

/**
 * Keywords removed from the schema sent to the provider. OpenAI strict mode accepts only a subset of
 * JSON Schema, and older or other models reject length, size and range keywords. The server enforces
 * all of them itself in parseInterpretation, so dropping them here loses no safety.
 */
export const PROVIDER_UNSUPPORTED_KEYWORDS = ['maxLength', 'minLength', 'pattern', 'format', 'maxItems', 'minItems', 'uniqueItems',
  'minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', 'multipleOf'] as const;

function providerCopy(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(providerCopy);
  if (node === null || typeof node !== 'object') return node;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(node)) {
    if ((PROVIDER_UNSUPPORTED_KEYWORDS as readonly string[]).includes(key)) continue;
    // Keep `properties` keys as they are (a property may legitimately be called e.g. "format").
    out[key] = key === 'properties' ? Object.fromEntries(Object.entries(value as object).map(([k, v]) => [k, providerCopy(v)])) : providerCopy(value);
  }
  return out;
}

/** What the provider sees: same structure (all properties required, no extras), no unsupported keywords. */
export const PROVIDER_SCHEMA = providerCopy(INTERPRETATION_SCHEMA) as Record<string, unknown>;

export const RESPONSE_FORMAT = { type: 'json_schema' as const, name: 'plan_pal_command', strict: true, schema: PROVIDER_SCHEMA };

export interface Interpretation {
  intent: Intent | null;
  unsupported_request: 'delete_task' | 'other' | null;
  target: { title_phrase: string | null; task_id: string | null };
  changes: { title: string | null; notes: string | null; duration_minutes: number | null; deadline: string | null };
  when: string | null;
  plan: { range: 'this_week' | 'next_week' | 'two_weeks' | null; include_Q3: boolean | null; include_Q4: boolean | null };
  ambiguities: string[];
}

const validate = new Ajv2020({ allErrors: false, strict: false }).compile<Interpretation>(INTERPRETATION_SCHEMA);

/** Parse model text. Anything that is not exactly the schema is rejected (never partially used). */
export function parseInterpretation(text: string): Interpretation | null {
  let value: unknown;
  try { value = JSON.parse(text); } catch { return null; }
  return validate(value) ? value : null;
}
