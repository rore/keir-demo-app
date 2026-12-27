import { authoringChoices, MAX_OUTPUT_TOKENS, readAuthoringConfig as readProviderConfig } from '@keir/authoring/authoring-config';

export { authoringChoices, MAX_OUTPUT_TOKENS };

const tariffs = {
  // 30-minute cache writes cost 1.25x ordinary input; reserve the highest reachable rate.
  openai: { input: 2.50, output: 12 },
  anthropic: { input: 0.50, output: 2.50 },
};

// Integer hundredths of a microdollar per token. Missing OpenAI cache detail never earns a read discount.
export function estimateAuthoringMicros(provider, usage) {
  const valid = value => Number.isSafeInteger(value) && value >= 0;
  if (!valid(usage.input_tokens) || !valid(usage.output_tokens)) return null;
  const input = usage.input_tokens, output = usage.output_tokens;
  if (provider === 'openai') {
    const details = usage.input_tokens_details;
    if (details !== undefined && (!details || typeof details !== 'object' || Array.isArray(details))) return null;
    const read = Object.hasOwn(details ?? {}, 'cached_tokens') ? details.cached_tokens : 0;
    const write = Object.hasOwn(details ?? {}, 'cache_write_tokens') ? details.cache_write_tokens : undefined;
    if (!valid(read) || read > input || write !== undefined && (!valid(write) || write > input - read)) return null;
    const weighted = write === undefined ? (input - read) * 250 : (input - read - write) * 200 + write * 250;
    return Math.ceil((weighted + read * 20 + output * 1200) / 100);
  }
  if (provider !== 'anthropic') return null;
  const read = Object.hasOwn(usage, 'cache_read_input_tokens') ? usage.cache_read_input_tokens : 0;
  const write = Object.hasOwn(usage, 'cache_creation_input_tokens') ? usage.cache_creation_input_tokens : 0;
  if (!valid(read) || !valid(write)) return null;
  const detail = usage.cache_creation;
  let long = write;
  if (detail !== undefined) {
    if (!detail || !valid(detail.ephemeral_5m_input_tokens) || !valid(detail.ephemeral_1h_input_tokens)
        || detail.ephemeral_5m_input_tokens + detail.ephemeral_1h_input_tokens !== write) return null;
    long = detail.ephemeral_1h_input_tokens;
  }
  const shortPrompt = input + read + write <= 100_000;
  return Math.ceil((input * 100 + read * 10 + (write - long) * 125 + long * 200 + output * 500) / (shortPrompt ? 1000 : 200));
}

const unavailable = code => Object.freeze({ status: 'unavailable', code });
// Holds before and after cache-write pricing with the same historical output limit.
export const LEGACY_OPENAI_RESERVE_MICROS = 319488, REPRICED_OPENAI_RESERVE_MICROS = 387072;

export function readSetupConfig(input, settingsRevision) {
  const fields = ['provider', 'model', 'apiKey', 'maxUsd'];
  if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).length !== fields.length
      || fields.some(field => !Object.hasOwn(input, field) || typeof input[field] !== 'string')
      || !Object.hasOwn(tariffs, input.provider)) return unavailable('AI_CONFIG_INVALID');
  return readAuthoringConfig({ KEIR_AI_PROVIDER: input.provider, KEIR_AI_MODEL: input.model, KEIR_AI_MAX_USD: input.maxUsd,
    [`${input.provider.toUpperCase()}_API_KEY`]: input.apiKey }, settingsRevision);
}

export function readAuthoringConfig(env = process.env, settingsRevision) {
  const provider = env.KEIR_AI_PROVIDER, model = env.KEIR_AI_MODEL;
  if (provider === undefined || provider === '') return unavailable('AI_NOT_CONFIGURED');
  if (!authoringChoices.some(choice => choice.provider === provider && choice.model === model)) return unavailable('AI_CONFIG_INVALID');
  const cap = env.KEIR_AI_MAX_USD, uncapped = cap === undefined || cap === '';
  let maxMicros = Number.MAX_SAFE_INTEGER;
  if (!uncapped) {
    if (typeof cap !== 'string' || !/^\d+(?:\.\d{1,6})?$/.test(cap) || cap !== cap.trim()) return unavailable('AI_CONFIG_INVALID');
    const [whole, fraction = ''] = cap.split('.');
    maxMicros = Number(whole) * 1_000_000 + Number(fraction.padEnd(6, '0'));
    if (!Number.isSafeInteger(maxMicros) || maxMicros <= 0) return unavailable('AI_CONFIG_INVALID');
  }
  const key = `${provider.toUpperCase()}_API_KEY`;
  const native = readProviderConfig({ KEIR_AI_PROVIDER: provider, KEIR_AI_MODEL: model, [key]: env[key] });
  if (native.status !== 'ready') return native;
  const { input, output } = tariffs[provider];
  const result = { ...native, maxMicros, ...(uncapped && { uncapped }),
    reserveMicros: Math.ceil(135168 * input + MAX_OUTPUT_TOKENS * output) };
  Object.defineProperty(result, 'apiKey', { value: native.apiKey, enumerable: false });
  if (settingsRevision !== undefined) Object.defineProperty(result, 'settingsRevision', { value: settingsRevision, enumerable: false });
  return Object.freeze(result);
}
