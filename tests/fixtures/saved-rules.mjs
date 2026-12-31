import assert from 'node:assert/strict';
import { createCompiler } from '../../src/compiler.mjs';
import { openData, taskService } from '../../src/data.mjs';
import { createLifecycle } from '../../src/extension-lifecycle.mjs';
import { loadHost, TASK_HOOKS } from '../../src/extension-catalog.mjs';
import { taskEffectScenarioExamples, taskEffectSyntax } from '../../src/task-effect-simulation.mjs';
import { admitTaskDraft } from './task-authoring.mjs';
import { taskCreateGuardFixture } from './task-create-guard.mjs';

// One compiled, checked, approved and active Personal rule for each hook, as rows a migration test can put in an older schema.
export async function savedRules() {
  const db = openData(':memory:'), owner = 'maya';
  try {
    const lifecycle = createLifecycle(db, { compiler: createCompiler() }), projectId = taskService(db).listProjects(owner)[0].id;
    for (const hookId of TASK_HOOKS) {
      const host = loadHost(hookId), own = text => text.replaceAll('"project1"', JSON.stringify(projectId));
      const { source, cases } = hookId === 'TaskBeforeCreate' ? taskCreateGuardFixture({ host, rule: 'client-due', projectId })
        : { source: own(taskEffectSyntax(host)), cases: taskEffectScenarioExamples(host).map(own) };
      const { extensionId } = admitTaskDraft(db, lifecycle, { owner, extensionId: 'saved-' + hookId });
      let state = await lifecycle.compile(owner, { extensionId, hookId, source, draftVersion: 0 }, () => {});
      const input = () => ({ extensionId, revisionId: state.draft.id, draftVersion: state.draftVersion });
      state = await lifecycle.proposeScenarios(owner, { ...input(), cases }, () => {});
      state = await lifecycle.simulate(owner, input(), () => {});
      assert.equal(state.evidence.passed, true);
      state = lifecycle.approve(owner, { ...input(), evidenceId: state.evidence.id }, () => {});
      state = lifecycle.activate(owner, { ...input(), evidenceId: state.approvedEvidenceId, generation: state.selection.generation }, () => {});
      assert.equal(state.selection.revision.id, state.draft.id);
    }
    const names = ['extensions', 'extension_revisions', 'extension_revision_links', 'extension_authored', 'extension_evidence',
      'extension_approvals', 'extension_history', 'extension_selections'];
    return { projectId, tables: Object.fromEntries(names.map(name => [name,
      db.prepare(`SELECT * FROM ${name} WHERE owner_id=? ORDER BY rowid`).all(owner)
        .filter(row => name !== 'extension_selections' || TASK_HOOKS.includes(row.hook_id))])) };
  } finally { db.close(); }
}

export function restoreSavedRules(db, { projectId, tables }) {
  const now = '2026-02-02T02:40:00.000Z';
  db.exec('BEGIN IMMEDIATE; PRAGMA defer_foreign_keys=ON');
  try {
    db.prepare('INSERT OR IGNORE INTO projects(id,owner_id,name,created_at,updated_at) VALUES (?,?,?,?,?)')
      .run(projectId, 'maya', 'Saved fictional project', now, now);
    for (const [table, rows] of Object.entries(tables)) {
      const columns = new Set(db.prepare(`PRAGMA table_info(${table})`).all().map(({ name }) => name));
      for (const row of rows) {
        const keys = Object.keys(row).filter(key => columns.has(key));
        db.prepare(`INSERT OR REPLACE INTO ${table}(${keys}) VALUES (${keys.map(() => '?')})`).run(...keys.map(key => row[key]));
      }
    }
    db.exec('COMMIT');
  } catch (error) { db.exec('ROLLBACK'); throw error; }
}
