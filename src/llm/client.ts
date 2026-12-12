import { config } from '../config.js';
import { AppError } from '../errors.js';
import { offlineParse } from './offlineParser.js';

/** The one small interface every LLM provider sits behind. */
export interface LlmClient {
  readonly model: string;
  /** Returns the model's raw text reply. Callers must treat it as untrusted and validate it. */
  completeJson(system: string, user: string): Promise<string>;
}

/** OpenRouter's OpenAI-compatible chat completions endpoint. */
export class OpenRouterClient implements LlmClient {
  constructor(
    private readonly apiKey = config.llm.openRouterApiKey,
    readonly model = config.llm.openRouterModel,
    private readonly baseUrl = config.llm.openRouterBaseUrl,
    private readonly timeoutMs = config.llm.timeoutMs,
  ) {
    if (!apiKey) throw new Error('OPENROUTER_API_KEY is not set (or use LLM_PROVIDER=mock)');
  }

  async completeJson(system: string, user: string): Promise<string> {
    let res: Response;
    try {
      res = await fetch(`${this.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          'Content-Type': 'application/json',
          'X-Title': 'digital-wallet',
        },
        body: JSON.stringify({
          model: this.model,
          temperature: 0,
          max_tokens: 300,
          response_format: { type: 'json_object' },
          messages: [
            { role: 'system', content: system },
            { role: 'user', content: user },
          ],
        }),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (err) {
      throw new AppError(503, 'LLM_UNAVAILABLE', `LLM request failed: ${(err as Error).message}`);
    }
    if (!res.ok) throw new AppError(503, 'LLM_UNAVAILABLE', `LLM provider returned HTTP ${res.status}`);
    const data = (await res.json()) as { choices?: { message?: { content?: string } }[] };
    return data.choices?.[0]?.message?.content ?? '';
  }
}

/**
 * Deterministic stand-in for tests and offline runs: no network, no API key.
 * `respond` decides the reply from the prompt; by default it uses the fixtures below.
 */
export class MockLlmClient implements LlmClient {
  readonly model = 'mock';
  readonly calls: { system: string; user: string }[] = [];

  constructor(private readonly respond: (system: string, user: string) => string = defaultMockResponder) {}

  async completeJson(system: string, user: string): Promise<string> {
    this.calls.push({ system, user });
    return this.respond(system, user);
  }
}

/** Fixed JSON answers keyed by the exact question text (see tests/fixtures/qa-samples.ts). */
export const MOCK_QUESTION_FIXTURES: Record<string, object> = {};

export function registerMockQuestions(fixtures: Record<string, object>): void {
  Object.assign(MOCK_QUESTION_FIXTURES, fixtures);
}

function defaultMockResponder(system: string, user: string): string {
  if (system.includes('STATEMENT_QUESTION_PARSER')) {
    const question = /<question>([\s\S]*)<\/question>/.exec(user)?.[1]?.trim() ?? '';
    const parsedQuestion = (() => {
      try {
        return JSON.parse(question) as string;
      } catch {
        return question;
      }
    })();
    const today = /Today is (\d{4}-\d{2}-\d{2})/.exec(system)?.[1] ?? new Date().toISOString().slice(0, 10);
    return JSON.stringify(MOCK_QUESTION_FIXTURES[parsedQuestion] ?? offlineParse(parsedQuestion, today));
  }
  if (system.includes('RISK_FLAG_EXPLAINER')) {
    return JSON.stringify({
      explanation: 'The rule fired because this transfer crossed its configured threshold. The recent history shows no other unusual pattern.',
      label: 'review',
    });
  }
  return '{}';
}

let shared: LlmClient | null = null;

export function getLlmClient(): LlmClient {
  if (!shared) shared = config.llm.provider === 'openrouter' ? new OpenRouterClient() : new MockLlmClient();
  return shared;
}

export function setLlmClient(client: LlmClient): void {
  shared = client;
}
