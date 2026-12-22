import { createCompiler } from '../../src/compiler.mjs';
import { randomUUID } from 'node:crypto';
import { createLifecycle } from '../../src/extension-lifecycle.mjs';
import { admitTaskDraft } from './task-authoring.mjs';

// The app no longer accepts new source for earlier Personal customizations.
// Tests that read or activate that work save it through the same native lifecycle.
export function earlierWork(db) {
  const lifecycle = createLifecycle(db, { compiler: createCompiler({ javaExecutable: process.env.KEIR_JAVA_BIN }) });
  return (owner, extensionId, operation, data) =>
    lifecycle[operation === 'compile' ? 'compile' : 'proposeScenarios'](owner, { ...data, extensionId }, () => {});
}

// A checked, unapproved Personal proposal as the earlier app left it.
export async function saveEarlierProposal({ db, metadata }, { hookId = metadata.hookId ?? 'TaskCompleted', source = metadata.source,
  cases = metadata.cases, name = 'Untitled customization', extensionId = admitTaskDraft(db, createLifecycle(db), { name }).extensionId } = {}) {
  const save = earlierWork(db), lifecycle = createLifecycle(db, { compiler: createCompiler({ javaExecutable: process.env.KEIR_JAVA_BIN }) });
  const compiled = await save('maya', extensionId, 'compile', { hookId, source, draftVersion: lifecycle.state('maya', extensionId).draftVersion });
  const saved = await save('maya', extensionId, 'scenarios', { revisionId: compiled.draft.id, draftVersion: compiled.draftVersion, cases });
  await lifecycle.simulate('maya', { extensionId, revisionId: saved.draft.id, draftVersion: saved.draftVersion }, () => {});
  return lifecycle.state('maya', extensionId);
}

// Settled messages in an earlier Personal discussion. A new discussion is linked when none is given.
export function addEarlierMessages(db, { extensionId, conversationId }, messages) {
  if (!conversationId) {
    const { draft, draftVersion } = createLifecycle(db).state('maya', extensionId);
    const from = db.prepare('SELECT c.* FROM authoring_conversations c JOIN extension_conversation_links l ON l.conversation_id=c.id WHERE l.extension_id=? ORDER BY c.created_at DESC LIMIT 1').get(extensionId);
    conversationId = randomUUID();
    const at = from.created_at + 1, row = { ...from, id: conversationId, creation_operation_id: randomUUID(), run_id: randomUUID(), created_at: at };
    row.state = JSON.stringify({ ...JSON.parse(from.state), conversationId, runId: row.run_id, createdAt: at,
      handles: { revisionId: draft?.id ?? null, draftVersion, suiteDigest: draft?.suiteDigest ?? null } });
    db.prepare(`INSERT INTO authoring_conversations(${Object.keys(row)}) VALUES (${Object.keys(row).map(() => '?')})`).run(...Object.values(row));
    db.prepare('INSERT INTO extension_conversation_links VALUES (?,?,?,?,?,?)').run(conversationId, 'maya', extensionId, 'REVISE', null, null);
  }
  const start = db.prepare('SELECT COALESCE(MAX(sequence),0) n FROM authoring_messages WHERE conversation_id=?').get(conversationId).n;
  for (const [index, [role, text, receipt]] of messages.entries()) {
    const id = randomUUID();
    db.prepare('INSERT INTO authoring_messages VALUES (?,?,?,?,?)').run(conversationId, 'maya', start + index + 1, id, JSON.stringify({ id, role, kind: receipt ? 'review' : 'text', text, ...(receipt && { receipt }) }));
  }
  return conversationId;
}

// Lets browser tests keep saving that work with ordinary requests to a test server.
export function acceptEarlierWork(app, db) {
  const save = earlierWork(db), [handle] = app.server.listeners('request');
  app.server.removeListener('request', handle);
  app.server.on('request', async (request, response) => {
    const match = request.method === 'POST' && /^\/api\/extensions\/([A-Za-z0-9_-]+)\/(compile|scenarios)$/.exec(request.url);
    const owner = match && db.prepare('SELECT owner_id FROM extensions WHERE id=?').get(match[1])?.owner_id;
    if (!owner) return handle.call(app.server, request, response);
    const reply = (status, value) => response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(value));
    try {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      reply(200, await save(owner, match[1], match[2], JSON.parse(Buffer.concat(chunks))));
    } catch (error) { reply(error.status ?? 500, { message: error.message, ...(error.diagnostics && { diagnostics: error.diagnostics }) }); }
  });
}
