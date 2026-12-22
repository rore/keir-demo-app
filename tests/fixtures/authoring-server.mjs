import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { acquireDataLock, openData, taskService } from '../../src/data.mjs';
import { createApp } from '../../src/app.mjs';
import { createCompiler } from '../../src/compiler.mjs';
import { loadHost } from '../../src/extension-catalog.mjs';
import { readAuthoringConfig } from '../../src/authoring-config.mjs';
import { syntheticPacket } from './scoped-studio.mjs';
import { acceptEarlierWork } from './earlier-work.mjs';
import { taskCustomizationFixture } from './task-customization.mjs';
import { conditionalFollowUpFixture } from './task-conditional-follow-up.mjs';
import { taskTagNotesFixture } from './task-tag-notes.mjs';
import { taskWorkflowCases, taskWorkflowSource } from './task-workflow-source.mjs';

async function unusedLoopbackPort() {
  const reservation = createServer();
  await new Promise((done, reject) => { reservation.once('error', reject); reservation.listen(0, '127.0.0.1', done); });
  const port = reservation.address().port;
  await new Promise((done, reject) => reservation.close(error => error ? reject(error) : done()));
  return port;
}

// Screens for saved work. Any call to the assistant is recorded and refused; app, compiler, lifecycle and simulator are real.
export async function startAuthoringFixture({ provider = 'openai', port, unconfigured = false, missingDue = false, conditionalFollowUp = false, tagNotes = false, projectName, title = 'Review completed work', authoringOverride = {}, staticRoot = process.env.KEIR_TEST_STATIC_ROOT ?? fileURLToPath(new URL('../../dist/', import.meta.url)) } = {}) {
  assert.ok(['openai', 'anthropic'].includes(provider), 'Choose a supported synthetic protocol.');
  port ??= await unusedLoopbackPort();
  assert.ok(Number.isInteger(port) && port > 0 && port <= 65535, 'Choose a loopback port between 1 and 65535.');
  const config = readAuthoringConfig(unconfigured ? {} : { KEIR_AI_PROVIDER: provider, KEIR_AI_MODEL: provider === 'openai' ? 'gpt-5.6-terra' : 'claude-haiku-5-5',
    KEIR_AI_MAX_USD: '5', OPENAI_API_KEY: 'synthetic-offline-key', ANTHROPIC_API_KEY: 'synthetic-offline-key' });
  assert.equal(config.status, unconfigured ? 'unavailable' : 'ready');
  const prefix = join(resolve(tmpdir()), 'keir-authoring-offline-');
  const directory = await mkdtemp(prefix), origin = `http://127.0.0.1:${port}`, requests = [];
  let app, db, release, closing;
  function close() {
    return closing ??= (async () => {
      try { await app?.close(); }
      finally {
        try { db?.close(); }
        finally {
          release?.();
          assert.equal(dirname(resolve(directory)), resolve(tmpdir()));
          assert.ok(resolve(directory).startsWith(prefix), 'Only this fixture temporary directory may be removed.');
          await rm(directory, { recursive: true, force: true, maxRetries: 2, retryDelay: 25 });
        }
      }
    })();
  }
  try {
    release = acquireDataLock(directory);
    db = openData(join(directory, 'app.sqlite'));
    const native = taskService(db), project = projectName ? native.createProject('maya', { name: projectName }) : native.listProjects('maya')[0];
    const other = native.createProject('maya', { name: 'Other project' });
    const host = missingDue ? loadHost('TaskCreated') : null;
    const options = { projectId: project.id, destinationProjectId: other.id, occurredAt: '2026-12-31T16:00:00.417Z' };
    const source = missingDue ? taskWorkflowSource(host, 'missing-due', options).toString() : null;
    const cases = missingDue ? taskWorkflowCases(host, 'missing-due', options) : null;
    const task = missingDue ? { cases, metadata: { synthetic: true, offline: true, missingDue, hookId: 'TaskCreated', projectId: project.id, otherProjectId: other.id, title,
      source, cases } }
      : (tagNotes ? taskTagNotesFixture : conditionalFollowUp ? conditionalFollowUpFixture : taskCustomizationFixture)({ projectId: project.id, otherProjectId: other.id, title });
    const metadata = Object.freeze({ ...task.metadata, projectName: project.name, otherProjectName: other.name, cases: Object.freeze(task.cases),
      explanation: 'Your saved changes are kept. Review them when you are ready, or continue discussing the request.' });
    const compiler = createCompiler({ javaExecutable: process.env.KEIR_JAVA_BIN });
    app = await createApp({ db, origin, staticRoot: resolve(staticRoot), compiler,
      authoringSettingsFile: join(directory, 'ai-authoring.json'), authoring: { config, preparation: syntheticPacket, async fetchImpl(url) { requests.push(url); throw new Error('This fixture has no assistant.'); }, ...authoringOverride } });
    await app.ready();
    acceptEarlierWork(app, db);
    await app.listen({ host: '127.0.0.1', port });
    return { app, db, origin, directory, metadata, requests, close };
  } catch (error) { await close(); throw error; }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  try {
    const fixture = await startAuthoringFixture({ provider: process.argv[2] ?? 'openai' });
    console.log(`Synthetic OFFLINE saved-work fixture: ${fixture.origin}\nNo assistant is connected.`);
    for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => {
      fixture.close().then(() => process.exit(0)).catch(() => { console.error('Synthetic fixture cleanup failed.'); process.exit(1); });
    });
  } catch { console.error('Synthetic offline authoring fixture could not start.'); process.exitCode = 1; }
}
