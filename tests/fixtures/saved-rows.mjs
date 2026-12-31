import { createHash } from 'node:crypto';

const digest = value => createHash('sha256').update(value).digest('hex').slice(0, 16);
export async function login(app, userId = 'maya', origin = 'http://127.0.0.1:32089') {
  const headers = { origin, host: new URL(origin).host };
  headers['x-session-context'] = (await app.inject({ url: '/api/session', headers })).json().contextToken;
  const result = await app.inject({ method: 'POST', url: '/api/session', headers, payload: { userId } });
  Object.assign(headers, { cookie: `keir_demo_session=${result.cookies[0].value}`, 'x-session-context': result.json().contextToken });
  return (url, payload) => app.inject({ url, headers, method: payload ? 'POST' : 'GET', ...(payload && { payload }) });
}

const tables = ['tasks', 'task_events', 'task_effect_receipts', 'team_admissions', 'shared_completion_events', 'shared_created_updates',
  'extension_revisions', 'extension_evidence', 'extension_approvals', 'extension_selections', 'extension_history', 'extensions',
  'team_revisions', 'team_evidence', 'team_approvals', 'team_activations', 'team_selections', 'team_drafts',
  'authoring_conversations', 'authoring_messages', 'authoring_operations', 'authoring_dispatches', 'authoring_budget'];
export const savedRows = db => Object.fromEntries(tables.map(name => [name, digest(db.prepare(`SELECT * FROM ${name}`).all()
  .map(row => JSON.stringify(row, (_key, value) => value instanceof Uint8Array ? digest(value) : value)).sort().join('\n'))]));
