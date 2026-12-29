import { createHash } from 'node:crypto';
import { setTimeout } from 'node:timers/promises';

export const origin = 'http://127.0.0.1:32089';
const encode = encodeURIComponent;
const digest = value => createHash('sha256').update(value).digest('hex').slice(0, 16);
// Session tokens and provider readiness belong to the running app, not the saved record.
// Studio also explains a saved record: whether it was turned off or stopped, and why there is no proposal.
const stable = value => JSON.stringify(value, (key, item) => {
  if (['token', 'disableToken', 'contextToken', 'availability', 'executionAvailability', 'neutral', 'notPrepared'].includes(key)) return undefined;
  // Compare the original API projection. Studio tests separately assert the new
  // read-only offer and selected-version fields against the exact saved versions.
  if (key === 'conversation' && item && Object.hasOwn(item, 'unsavedHistoryOffer')) {
    const { unsavedHistoryOffer, ...saved } = item;
    return saved;
  }
  if (key === 'activeTeam' && item && Object.hasOwn(item, 'orderedExamples')) {
    const { orderedExamples, ...saved } = item;
    return saved;
  }
  if (key === 'earlierPersonal' && item && Object.hasOwn(item, 'orderedExamples')) {
    const { orderedExamples, ...saved } = item;
    return saved;
  }
  if (key === 'offer' && item && Object.hasOwn(item, 'messageId')) {
    const { messageId, ...saved } = item;
    return saved;
  }
  if (item?.role === 'assistant' && item.offer && Object.hasOwn(item, 'offerDigest')) {
    const { offerDigest, ...saved } = item;
    return saved;
  }
  if (key !== 'review' || !item) return item;
  const { turnedOff, revoked, ...saved } = item;
  // An empty edit menu offers the same actions as the historical response.
  // Keep any offered revision IDs in the comparison so old work cannot gain an edit target.
  if (saved.editVersions && Object.getPrototypeOf(saved.editVersions) === Object.prototype
      && Object.keys(saved.editVersions).length === 0) delete saved.editVersions;
  return saved;
});

export async function login(app, userId = 'maya', appOrigin = origin) {
  const headers = { origin: appOrigin, host: new URL(appOrigin).host };
  headers['x-session-context'] = (await app.inject({ url: '/api/session', headers })).json().contextToken;
  const result = await app.inject({ method: 'POST', url: '/api/session', headers, payload: { userId } });
  Object.assign(headers, { cookie: `keir_demo_session=${result.cookies[0].value}`, 'x-session-context': result.json().contextToken });
  return (url, payload) => app.inject({ url, headers, method: payload ? 'POST' : 'GET', ...(payload && { payload }) });
}

export async function idle(db) {
  const pending = db.prepare(`SELECT (SELECT count(*) FROM task_events WHERE state='PENDING')
    +(SELECT count(*) FROM team_admissions WHERE state='PENDING')+(SELECT count(*) FROM shared_completion_events WHERE state='PENDING') n`);
  for (let i = 0; i < 20 && pending.get().n; i++) await setTimeout(10);
  await setTimeout(30);
}

export function targets(db) {
  return [...db.prepare("SELECT id FROM extensions WHERE owner_id='maya' AND deleted_at IS NULL ORDER BY id").all().map(({ id }) => `PERSONAL:${id}`),
    ...db.prepare("SELECT project_id id FROM project_members WHERE user_id='maya' AND role='ADMIN' ORDER BY id").all().map(({ id }) => `TEAM:${id}`)];
}

// Every saved view Maya can open, with its status and a digest of its content.
export async function savedViews(db, call) {
  const views = {};
  const read = async url => {
    const response = await call(url);
    let body;
    try { body = response.json(); } catch { body = response.body; }
    views[decodeURIComponent(url).replace(/^\/api\//, '')] = `${response.statusCode} ${digest(stable(body))}`;
    return body;
  };
  for (const target of targets(db)) {
    const [scope, id] = target.split(':'), studio = `/api/shared-studio/${encode(target)}`;
    await read(studio);
    if (scope === 'PERSONAL') {
      const base = `/api/extensions/${id}`;
      for (const path of ['', '/revisions', '/evidence', '/history', '/restore-targets']) await read(base + path);
      for (const row of db.prepare('SELECT revision_id id FROM extension_revision_links WHERE extension_id=? ORDER BY id').all(id)) await read(`${base}/revisions/${row.id}`);
      for (const row of db.prepare(`SELECT e.id FROM extension_evidence e JOIN extension_revision_links l ON l.revision_id=e.revision_id
        WHERE l.extension_id=? ORDER BY e.id`).all(id)) await read(`${base}/evidence/${row.id}`);
      await read(`/api/authoring/transcript?extensionId=${id}`);
    } else {
      const base = `/api/projects/${id}`;
      await read(base + '/capability');
      await read(base + '/authoring');
      for (const row of db.prepare('SELECT revision_id id FROM team_revisions WHERE project_id=? ORDER BY id').all(id)) await read(`${base}/capability/revisions/${row.id}`);
      for (const row of db.prepare('SELECT id FROM team_evidence WHERE project_id=? ORDER BY id').all(id)) await read(`${base}/capability/evidence/${row.id}`);
      for (const item of (await read(studio + '/discussions')).items ?? []) await read(`${studio}?discussion=${item.id}`);
    }
  }
  for (const { id, version, state } of db.prepare("SELECT id,version,state FROM authoring_conversations WHERE owner_id='maya' ORDER BY id").all()) {
    await read(`/api/authoring/conversations/${id}`);
    const { targetKey } = JSON.parse(state);
    if (targetKey) for (const { payload } of db.prepare("SELECT payload FROM authoring_messages WHERE conversation_id=? AND message_id LIKE '%-confirm' ORDER BY sequence").all(id)) {
      const { id: messageId, receipt } = JSON.parse(payload);
      if (receipt?.offerDigest) await read(`/api/shared-studio/${encode(targetKey)}/discussions/confirmation?runId=${messageId.slice(0, -'-confirm'.length)}&expectedVersion=${version}&offerDigest=${receipt.offerDigest}`);
    }
  }
  for (const { id } of db.prepare('SELECT id FROM tasks ORDER BY id').all())
    for (const hook of ['TaskCreated', 'TaskCompleted']) await read(`/api/tasks/${id}/reaction?trigger=${hook}`);
  return views;
}

const tables = ['tasks', 'task_events', 'task_effect_receipts', 'team_admissions', 'shared_completion_events', 'shared_created_updates',
  'extension_revisions', 'extension_evidence', 'extension_approvals', 'extension_selections', 'extension_history', 'extensions',
  'team_revisions', 'team_evidence', 'team_approvals', 'team_activations', 'team_selections', 'team_drafts',
  'authoring_conversations', 'authoring_messages', 'authoring_operations', 'authoring_dispatches', 'authoring_budget'];
export const savedRows = db => Object.fromEntries(tables.map(name => [name, digest(db.prepare(`SELECT * FROM ${name}`).all()
  .map(row => JSON.stringify(row, (_key, value) => value instanceof Uint8Array ? digest(value) : value)).sort().join('\n'))]));
