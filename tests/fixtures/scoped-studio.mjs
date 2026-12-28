import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout } from 'node:timers/promises';
import { createApp } from '../../src/app.mjs';
import { digest } from '../../src/extension-catalog.mjs';
import { readPackagedPreparationPacket } from '../../src/preparation-packet.mjs';

// A synthetic packet with its own pin. It exercises Studio's turn, accounting and access rules
// without the full Core packet. Tests of the published packet use the installed SDK.
const { conversationInstructions } = await readPackagedPreparationPacket();
const packet = read => {
  const bytes = {
    conversationInstructions,
    skillBytes: Buffer.from('Synthetic authoring instructions.'),
    referenceBytes: Buffer.from('Synthetic language reference.'),
    toolBytes: Buffer.from(`export const readCandidate = ${read};
export const correctsOnly = () => false;
export const replacesOnly = () => false;
export const prepareCandidateTool = () => ({ name: 'prepare_candidate', description: 'Synthetic preparation.',
  parameters: { type: 'object', properties: { candidate: { type: 'string' } }, required: ['candidate'], additionalProperties: false } });`),
    semanticsBytes: Buffer.from(`export const readHostSemantics = (semantics, entries) => ({ semantics, entries, undescribed: { events: [], operations: [] } });
export const compareSemantics = () => { throw new Error('This fixture only describes semantics.'); };
export const undescribedUse = () => null;`),
    reviewBytes: Buffer.from('export const reviewPrograms = () => ({ rules: [] });\nexport const alteredPrograms = () => [];\nexport const changedExamples = () => [];\n'
      + `export async function verifyExamples({ programs, cases, artifacts }, altered, { run }) {
        for (const [at, scenario] of cases.entries()) if ((await run({ programs, artifacts, scenario })).outcome.status !== 'PASS') return { status: 'UNAVAILABLE', at };
        return { status: 'PASSED', gaps: [] };
      }`),
  };
  const pin = value => ({ bytes: value.length, sha256: digest(value).slice(7) });
  const manifestBytes = Buffer.from(JSON.stringify({ edition: 3, protocol: 'keir-authoring-preparation/1', ...pin(bytes.skillBytes),
    reference: pin(bytes.referenceBytes), tools: pin(bytes.toolBytes), semantics: pin(bytes.semanticsBytes), review: pin(bytes.reviewBytes),
    profile: { language: 'keir/3', model: 'keir-dcm/4', producer: 'keir-compiler-java/0.5.0', bundle: 'keir-mini-app/1' } }));
  return { ...bytes, manifestBytes, manifestDigest: digest(manifestBytes) };
};
export const syntheticPacket = packet("() => ({ problem: { path: '/candidate', expected: 'a candidate' } })");
// Passes a scripted candidate to Daymark's real compiler, validation and isolated checks.
export const preparingPacket = packet('({ candidate }) => ({ candidate: JSON.parse(candidate) })');

export const origin = 'http://127.0.0.1:32089';
export const textReply = (text = 'Ready.', usage = { input_tokens: 100, output_tokens: 10 }) => Response.json({ status: 'completed',
  output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }], usage });
export const studioInput = (fields = {}) => ({ operationId: randomUUID(), expectedVersion: 0, expectedDraftVersion: 0,
  text: 'What can we automate?', ...fields });

export async function openStudio(db, { authoring, ...options }) {
  const app = await createApp({ db, origin, ...options, authoring: { preparation: syntheticPacket, ...authoring } });
  async function login(userId, prior = {}) {
    const headers = { origin, host: new URL(origin).host, ...prior };
    const session = await app.inject({ url: '/api/session', headers });
    const result = await app.inject({ method: 'POST', url: '/api/session',
      headers: { ...headers, 'x-session-context': session.json().contextToken }, payload: { userId } });
    assert.equal(result.statusCode, 200, result.body);
    Object.assign(headers, { cookie: `keir_demo_session=${result.cookies[0].value}`, 'x-session-context': result.json().contextToken });
    const call = (url, payload) => app.inject({ url, headers, method: payload ? 'POST' : 'GET', ...(payload && { payload }) });
    return Object.assign(call, { headers });
  }
  return { app, login };
}
export const studioPath = target => `/api/shared-studio/${encodeURIComponent(target)}`;
export async function until(read, description = 'The scripted turn') {
  for (const deadline = Date.now() + 60_000; Date.now() < deadline;) {
    const value = await read();
    if (value) return value;
    await setTimeout(5); // A real compile can take a few seconds.
  }
  assert.fail(`${description} did not settle.`);
}
export const settled = (call, path, status) => until(async () => {
  const response = await call(path);
  assert.equal(response.statusCode, 200, response.body);
  const { conversation } = response.json();
  if (conversation.status === status) return conversation;
  assert.ok(['RUNNING', 'CANCELLING'].includes(conversation.status), JSON.stringify([conversation.status, conversation.code]));
});
