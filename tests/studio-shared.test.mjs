import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';

test('shared Studio shows decision outputs and observed facts without host-specific copy', async () => {
  const server = await createServer({ server: { middlewareMode: true }, appType: 'custom' });
  try {
    const { Studio } = await server.ssrLoadModule('/sdk/studio/index.tsx');
    const rule = (when) => ({ entrypoint: 'Decision', event: 'Decision', refuses: { when, shows: [] }, actions: [] });
    const source = { review: { rules: [rule('rating below 6')], gaps: [] }, agreement: { outcomes: ['Review'], exclusions: [] },
      cases: [{ id: 'Low', actions: [{ id: 'Submit', operation: 'submit', args: { rating: 5 } }], expected: [{ step: 'Submit', facts: { disposition: 'BLOCKED' } }] }] };
    const state = { version: 1, messages: [], draft: { revisionId: 'r1', source, evidence: { id: 'e1', passed: true,
      cases: [{ rows: [{ step: 'Submit', state: 'KNOWN', facts: { disposition: 'BLOCKED' } }], invocations: [] }] } } };
    const html = renderToStaticMarkup(createElement(Studio, { state, pending: false, act: async () => true }));
    assert.match(html, /Returns DENY when rating below 6/);
    assert.match(html, /Otherwise returns ALLOW if the decision completes/);
    assert.match(html, /Expected/);
    assert.match(html, /Observed/);
    assert.match(html, /<dd>BLOCKED<\/dd>/);
    assert.match(html, /<details><summary>Exact observed rows and invocations<\/summary>/);
    assert.doesNotMatch(html, /Daymark|new season|Request policy Studio/);
    source.review.rules = [rule('never')];
    assert.match(renderToStaticMarkup(createElement(Studio, { state, pending: false, act: async () => true })), /Returns ALLOW if the decision completes/);
  } finally {
    await server.close();
  }
});
