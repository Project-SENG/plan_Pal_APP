/**
 * DC-021 interpreter boundary (same shape as the DC-010 evidence provider).
 * The OpenAI Responses API gets the instructions, the user's text and a strict
 * JSON schema. No tools, no previous_response_id, store: false: the model
 * can only return text, and the server decides what that text means.
 */
import { APIConnectionTimeoutError, APIError, APIUserAbortError } from 'openai';
import type OpenAI from 'openai';
import { RESPONSE_FORMAT } from './intent-schema.js';

export interface InterpreterRequest { model: string; instructions: string; input: string; maxOutputTokens: number; timeoutMs: number }
export type InterpreterOutcome =
  | { kind: 'output'; text: string }
  | { kind: 'refusal' }
  | { kind: 'incomplete' }
  | { kind: 'timeout' }
  | { kind: 'error'; httpStatus: number | null };
export interface InterpreterProvider { interpret(request: InterpreterRequest): Promise<InterpreterOutcome> }
export type ResponsesClient = Pick<OpenAI, 'responses'>;

/** Exactly what is sent. Exported so tests can assert there are no tools. */
export function buildInterpreterParams(request: InterpreterRequest) {
  return {
    model: request.model,
    instructions: request.instructions,
    input: request.input,
    text: { format: RESPONSE_FORMAT },
    max_output_tokens: request.maxOutputTokens,
    store: false,
  };
}

export function createOpenAIInterpreter(client: ResponsesClient): InterpreterProvider {
  return {
    async interpret(request) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), request.timeoutMs);
      try {
        const response = await client.responses.create(buildInterpreterParams(request), { signal: controller.signal, timeout: request.timeoutMs, maxRetries: 0 });
        for (const item of response.output ?? []) {
          if (item.type === 'message') for (const content of item.content ?? []) if (content.type === 'refusal') return { kind: 'refusal' };
        }
        if (response.status === 'incomplete') return { kind: 'incomplete' };
        if (response.status !== 'completed') return { kind: 'error', httpStatus: null };
        return { kind: 'output', text: response.output_text ?? '' };
      } catch (error) {
        if (error instanceof APIConnectionTimeoutError || error instanceof APIUserAbortError || controller.signal.aborted) return { kind: 'timeout' };
        if (error instanceof APIError) return { kind: 'error', httpStatus: typeof error.status === 'number' ? error.status : null };
        return { kind: 'error', httpStatus: null };
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
