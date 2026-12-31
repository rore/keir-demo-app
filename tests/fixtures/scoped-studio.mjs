import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout } from 'node:timers/promises';
import { createApp } from '../../src/app.mjs';
import { loadPreparationPacket, readPackagedPreparationPacket } from '@keir/authoring/preparation-packet';

// The guide installed with the authoring SDK.
export const guide = await loadPreparationPacket(await readPackagedPreparationPacket());
assert.ok(guide, 'The installed authoring SDK must supply its guide.');

// A synthetic guide. It exercises Studio's turn, accounting and access rules without Keir's own candidate checks.
export const syntheticGuide = Object.freeze({ manifestDigest: guide.manifestDigest, instructions: 'Synthetic authoring instructions.',
  readCandidate: () => ({ problem: { path: '/candidate', expected: 'a candidate' } }),
  correctsOnly: () => false, replacesOnly: () => false,
  prepareCandidateTool: () => ({ name: 'prepare_candidate', description: 'Synthetic preparation.',
    parameters: { type: 'object', properties: { candidate: { type: 'string' } }, required: ['candidate'], additionalProperties: false } }),
  readHostSemantics: (semantics, entries) => ({ semantics, entries, undescribed: { events: [], operations: [] } }),
  undescribedUse: () => null,
  reviewPrograms: () => ({ rules: [] }), alteredPrograms: () => [], changedExamples: () => [],
  async verifyExamples({ programs, cases, artifacts }, altered, { run }) {
    for (const [at, scenario] of cases.entries()) if ((await run({ programs, artifacts, scenario })).outcome.status !== 'PASS') return { status: 'UNAVAILABLE', at };
    return { status: 'PASSED', gaps: [] };
  } });
// Passes a scripted candidate to Daymark's real compiler, validation and isolated checks.
export const preparingGuide = Object.freeze({ ...syntheticGuide, readCandidate: ({ candidate }) => ({ candidate: JSON.parse(candidate) }),
  reviewDependencies: ({ agreement, programs }) => ({ witnesses: [], dependencies: agreement.outcomes.map((_, index) =>
    ({ outcome: index + 1, mode: 'independent', hooks: programs.map(({ entrypoint }) => entrypoint), links: [] })) }) });

export const origin = 'http://127.0.0.1:32089';
export const textReply = (text = 'Ready.', usage = { input_tokens: 100, output_tokens: 10 }) => Response.json({ status: 'completed',
  output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }], usage });
export const studioInput = (fields = {}) => ({ operationId: randomUUID(), expectedVersion: 0, expectedDraftVersion: 0,
  text: 'What can we automate?', ...fields });

export async function openStudio(db, { authoring, ...options }) {
  const app = await createApp({ db, origin, ...options, authoring: { preparation: syntheticGuide, ...authoring } });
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
