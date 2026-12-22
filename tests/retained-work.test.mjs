import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { createApp } from '../src/app.mjs';
import { openData } from '../src/data.mjs';
import { idle, login, origin, savedRows, savedViews, targets } from './fixtures/retained-work.mjs';

// Databases saved by the retired authoring generators, and how the last app that contained
// those generators read them. A changed digest means a saved record now reads differently.
const read = name => readFileSync(new URL(`./fixtures/retained-work/${name}`, import.meta.url));
const { source, records } = JSON.parse(read('recorded.json'));

for (const { file, sha256, from, covers, views } of records)
test(`earlier work ${file} from ${from} reads the same, refuses new source and never replays`, async t => {
  const directory = mkdtempSync(join(tmpdir(), 'daymark-retained-')), path = join(directory, 'app.sqlite');
  const bytes = gunzipSync(read(file));
  assert.equal(createHash('sha256').update(bytes).digest('hex'), sha256);
  writeFileSync(path, bytes);
  let db, app, calls = 0;
  const close = async () => { await app?.close(); db?.close(); app = db = null; };
  const boot = async () => {
    db = openData(path);
    app = await createApp({ db, origin, authoring: { fetchImpl() { calls++; throw new Error('Saved work needs no provider.'); } } });
    const call = await login(app);
    await idle(db);
    return call;
  };
  t.after(async () => { await close(); rmSync(directory, { recursive: true, force: true }); });
  let call = await boot();
  assert.deepEqual(await savedViews(db, call), views, `Recorded by ${source}: ${covers.join('; ')}`);

  const before = savedRows(db);
  const refused = async (url, payload) => {
    const response = await call(url, payload);
    assert.ok([400, 403, 404, 409, 410].includes(response.statusCode), `${response.statusCode} ${url} ${response.body}`);
  };
  for (const { id, run_id: runId, version, state, view } of db.prepare("SELECT * FROM authoring_conversations WHERE owner_id='maya'").all()) {
    const { projectId, targetKey } = JSON.parse(state), { proposal } = JSON.parse(view);
    const input = { operationId: randomUUID(), expectedVersion: version, expectedDraftVersion: 0, text: 'Continue the earlier request.' };
    const link = db.prepare('SELECT extension_id id FROM extension_conversation_links WHERE conversation_id=?').get(id);
    if (link) {
      await refused('/api/authoring/turn', { ...input, conversationId: id, target: { kind: 'resume', extensionId: link.id } });
      await refused(`/api/authoring/conversations/${id}/confirm`, { runId, expectedVersion: version, offerDigest: `sha256:${'0'.repeat(64)}` });
    }
    if (projectId) {
      await refused(`/api/projects/${projectId}/authoring/turn`, input);
      await refused(`/api/projects/${projectId}/authoring/confirm`, { runId, expectedVersion: version });
    }
    if (targetKey && proposal) await refused(`/api/shared-studio/${encodeURIComponent(targetKey)}/confirm`,
      { runId, expectedVersion: version, offerDigest: `sha256:${createHash('sha256').update(JSON.stringify(proposal)).digest('hex')}` });
  }
  for (const target of targets(db)) {
    const [scope, id] = target.split(':');
    if (scope === 'TEAM') await refused(`/api/projects/${id}/capability/proposals`, { expectedDraftVersion: 0 });
    else for (const operation of ['compile', 'scenarios', 'restart']) await refused(`/api/extensions/${id}/${operation}`, { draftVersion: 0 });
  }
  assert.deepEqual(savedRows(db), before);

  await close();
  call = await boot();
  assert.deepEqual(savedRows(db), before, 'Another restart settles nothing twice.');
  assert.equal(calls, 0);
});
