import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { runReviewedEffects } from '@keir/authoring/reviewed-effects';
import { AppError, appendTaskTag, transaction, writeTaskSourceUpdate } from './data.mjs';
import { json } from './extension-catalog.mjs';
import { bindTaskImpact, invokeTaskImpact, manualTaskTagApproval, prepareTaskImpact, readTaskImpactTarget } from './task-impact-preview.mjs';

const clock = { nowMs: () => Math.floor(performance.now()) };
const runIdPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const missing = () => new AppError(404, 'The reviewed run is unavailable.');
const paused = () => new AppError(409, 'Reconcile the interrupted target before resuming.');
const same = (left, right) => json(left) === json(right);

export function createTaskImpactRuns({ db, dispatchEnabled = false, now = Date.now, beforeWrite, writeReply }) {
  const previews = new Map(), active = new Set(), invocationKeys = new WeakMap();
  const runByOwner = db.prepare('SELECT * FROM task_impact_runs WHERE id=? AND owner_id=?');
  const targetsFor = db.prepare('SELECT * FROM task_impact_targets WHERE run_id=? ORDER BY position');
  const targetWithStatus = db.prepare('SELECT * FROM task_impact_targets WHERE run_id=? AND status=? ORDER BY position LIMIT 1');
  const receiptByKey = db.prepare('SELECT facts FROM task_impact_receipts WHERE operation_key=?');
  const setStatus = db.prepare('UPDATE task_impact_runs SET status=? WHERE id=?');
  const currentClaim = id => targetWithStatus.get(id, 'CLAIMED');
  function check(authorize) {
    if (authorize() === false) throw new AppError(403, 'Tag run access is unavailable.');
  }

  function find(owner, id) {
    if (typeof id !== 'string' || !runIdPattern.test(id)) throw missing();
    return runByOwner.get(id, owner);
  }
  function load(owner, id) {
    const row = find(owner, id);
    if (!row) throw missing();
    return { ...row, plan: JSON.parse(row.plan) };
  }
  function readTarget(owner, id) {
    try { return readTaskImpactTarget(db, owner, id); }
    catch (error) { if (error instanceof AppError && error.status === 404) return null; throw error; }
  }
  function read(owner, id, authorize) {
    check(authorize);
    const { plan, status } = load(owner, id);
    const expired = plan.expiresAt <= now();
    return {
      id, tag: appendTaskTag([], plan.params.tag)[0], expired, expiresAt: plan.expiresAt,
      status: status === 'RUNNING' && !active.has(id) ? 'PAUSED' : status,
      canDispatch: dispatchEnabled && !!targetWithStatus.get(id, 'WAITING') && !expired
        && same(plan.approval, manualTaskTagApproval),
      canReconcile: !active.has(id) && !!currentClaim(id),
      targets: targetsFor.all(id).map(({ position, status, outcome }) => {
        const reviewed = plan.targets[position];
        const task = readTarget(owner, reviewed.record.id);
        const result = outcome && JSON.parse(outcome);
        return { position, status, ...(task && { title: task.title, before: reviewed.record.tags, after: reviewed.after }),
          result: result?.result ?? (status === 'CLAIMED' ? 'UNKNOWN' : null),
          effect: result?.effect ?? (status === 'CLAIMED' ? 'UNKNOWN' : null) };
      }),
    };
  }
  function remember(preview) {
    if (!dispatchEnabled) return;
    // ponytail: previews live in one bounded process cache until confirmed; a restart requires a new preview.
    if (previews.size >= 64) previews.delete(previews.keys().next().value);
    const id = randomUUID();
    const records = new Map(preview.records.map(record => [record.id, record]));
    const targets = preview.rows.filter(row => row.state === 'CHANGE').map(({ id, operation, after }) => (
      { record: records.get(id), operation, after }
    ));
    previews.set(id, structuredClone({ ...preview, expiresAt: now() + 5 * 60 * 1000, targets }));
    return id;
  }
  function checkConfirmation(owner, id, authorize) {
    check(authorize);
    return transaction(db, () => {
      check(authorize);
      const run = find(owner, id);
      if (run) return read(owner, id, authorize);
      // A confirmation can start only while this private preview still exists.
      // Revoke it before saying no run was admitted.
      if (previews.get(id)?.owner === owner) previews.delete(id);
      return { id, status: 'NOT_ADMITTED' };
    });
  }
  function assertDispatch(plan, program) {
    if (plan.expiresAt <= now() || !same(plan.approval, manualTaskTagApproval)
        || program.configDigest !== plan.configDigest)
      throw new AppError(409, 'This reviewed plan is no longer current. Preview the tasks again.');
  }
  const expectedReceipt = ({ id, position, target }) => ({
    run: id, position, task: target.record.id, version: target.record.version,
    operation: target.operation, before: target.record.tags, after: target.after,
  });
  const updateTarget = db.prepare("UPDATE task_impact_targets SET status='SETTLED',outcome=? WHERE run_id=? AND position=? AND operation_key=? AND status='CLAIMED'");
  function closeTarget(intent, outcome) {
    if (updateTarget.run(json(outcome), intent.id, intent.position, intent.key).changes !== 1) throw paused();
  }

  let binding;
  async function dispatchTag({ tag }, _protected, remaining, { requestKey, event }) {
    const call = invocationKeys.get(requestKey);
    if (!call || call.intent.key !== event.id || call.intent.target.record.id !== event.source || remaining <= 0)
      return { kind: 'TRANSIENT_FAILURE', effect: 'NONE' };
    const { owner, intent, authorize, program, signal, deadline } = call;
    const { id, key, position, target, worker } = intent;
    if (beforeWrite) await beforeWrite();
    const result = transaction(db, () => {
      check(authorize);
      const run = load(owner, id);
      assertDispatch(run.plan, program);
      const claim = currentClaim(id);
      const current = readTarget(owner, event.source);
      if (run.status !== 'RUNNING' || run.worker_token !== worker || claim?.operation_key !== key || claim.position !== position
          || signal?.aborted || clock.nowMs() >= deadline.expiresAtMs || !same(target, run.plan.targets[position]))
        return { kind: 'BUSINESS_REJECTION', code: 'TAG_INVALID', effect: 'NONE' };
      if (!current || !isDeepStrictEqual(current, target.record)) {
        call.stale = true;
        return { kind: 'BUSINESS_REJECTION', code: 'TAG_INVALID', effect: 'NONE' };
      }
      const actual = { capability: manualTaskTagApproval.capability, version: manualTaskTagApproval.version, tag };
      if (!same(actual, target.operation)) return { kind: 'BUSINESS_REJECTION', code: 'TAG_INVALID', effect: 'NONE' };
      const tags = appendTaskTag(current.tags, tag);
      if (!same(tags, target.after) || same(tags, current.tags))
        return { kind: 'BUSINESS_REJECTION', code: 'TAG_INVALID', effect: 'NONE' };
      writeTaskSourceUpdate(db, { id: current.id, owner_id: owner, project_id: current.projectId }, current, { ...current, tags });
      db.prepare('INSERT INTO task_impact_receipts(operation_key,facts) VALUES (?,?)').run(key, json(expectedReceipt(intent)));
      return { kind: 'SUCCESS', value: { changed: true }, effect: 'CONFIRMED' };
    });
    return writeReply && result.effect === 'CONFIRMED' ? writeReply(result) : result;
  }

  async function start(owner, id, authorize, signal, confirmation) {
    check(authorize);
    const existing = find(owner, id);
    if (existing && confirmation) return read(owner, id, authorize);
    if (existing && active.has(id)) return read(owner, id, authorize);
    const plan = existing ? JSON.parse(existing.plan) : previews.get(id);
    if (!plan || plan.owner !== owner || !existing && !confirmation) throw missing();
    let program;
    try {
      if (!dispatchEnabled) throw new AppError(409, 'This build can reconcile receipts but cannot dispatch tag changes.');
      program = prepareTaskImpact(binding ??= bindTaskImpact('real', dispatchTag), plan.params);
      assertDispatch(plan, program);
    } catch (error) {
      if (!existing && error instanceof AppError) error.code = 'TAG_RUN_NOT_ADMITTED';
      throw error;
    }
    const worker = randomUUID();
    transaction(db, () => {
      check(authorize);
      if (!existing) {
        db.prepare("INSERT INTO task_impact_runs(id,owner_id,plan,status) VALUES (?,?,?,'READY')").run(id, owner, json(plan));
        const insert = db.prepare("INSERT INTO task_impact_targets(run_id,position,status) VALUES (?,?,'WAITING')");
        plan.targets.forEach((_, index) => insert.run(id, index));
      }
      if (currentClaim(id)) throw paused();
      if (targetWithStatus.get(id, 'WAITING'))
        db.prepare("UPDATE task_impact_runs SET status='RUNNING',worker_token=? WHERE id=?").run(worker, id);
    });
    previews.delete(id);
    if (!targetWithStatus.get(id, 'WAITING')) return read(owner, id, authorize);
    active.add(id);
    try {
      const deadline = { clock, expiresAtMs: clock.nowMs() + 30_000 };
      await runReviewedEffects({
        deadline, maxTargets: plan.targets.length, intervalMs: 250, signal, authorize: () => check(authorize),
        claim() {
          return transaction(db, () => {
            check(authorize);
            const saved = load(owner, id);
            if (saved.status !== 'RUNNING' || saved.worker_token !== worker || currentClaim(id)) return null;
            assertDispatch(plan, program);
            const row = targetWithStatus.get(id, 'WAITING');
            if (signal?.aborted || !row) return null;
            const key = randomUUID();
            db.prepare("UPDATE task_impact_targets SET operation_key=?,status='CLAIMED' WHERE run_id=? AND position=?")
              .run(key, id, row.position);
            return { id, key, position: row.position, target: plan.targets[row.position], worker };
          });
        },
        async dispatch(intent) {
          const fresh = readTarget(owner, intent.target.record.id);
          if (!fresh || !isDeepStrictEqual(fresh, intent.target.record)) return { classification: 'STALE', effects: [] };
          const requestKey = Object.freeze({});
          const invocationDeadline = { clock, expiresAtMs: Math.min(deadline.expiresAtMs, clock.nowMs() + 1000) };
          const call = { owner, intent, authorize, program, signal, deadline: invocationDeadline };
          invocationKeys.set(requestKey, call);
          try {
            const outcome = await invokeTaskImpact(program, fresh, plan.params, { requestKey, eventId: intent.key, deadline: invocationDeadline });
            return call.stale ? { ...outcome, classification: 'STALE' } : outcome;
          } finally { invocationKeys.delete(requestKey); }
        },
        settle(intent, outcome) {
          return transaction(db, () => {
            if (load(owner, id).worker_token !== worker || currentClaim(id)?.operation_key !== intent.key)
              return 'UNRESOLVED';
            const receipt = receiptByKey.get(intent.key);
            const { classification, effects } = outcome;
            const evidence = { classification, effects };
            if (outcome.uncertain || effects.some(({ state }) => state === 'UNKNOWN')
                || receipt && receipt.facts !== json(expectedReceipt(intent))
                || !receipt && effects.some(({ state }) => state === 'CONFIRMED')) {
              db.prepare("UPDATE task_impact_targets SET outcome=? WHERE run_id=? AND position=? AND operation_key=? AND status='CLAIMED'")
                .run(json({ result: 'UNKNOWN', effect: 'UNKNOWN', evidence }), id, intent.position, intent.key);
              setStatus.run('PAUSED', id);
              return 'UNRESOLVED';
            }
            const result = receipt ? classification === 'COMPLETED' ? 'CHANGED' : 'CHANGED_WITH_ERROR'
              : classification === 'STALE' ? 'STALE' : 'SKIPPED';
            closeTarget(intent, { result, effect: receipt ? 'CONFIRMED' : 'NONE', evidence });
            return 'SETTLED';
          });
        },
      });
    } finally {
      active.delete(id);
      transaction(db, () => {
        const remaining = targetWithStatus.get(id, 'WAITING') || currentClaim(id);
        db.prepare('UPDATE task_impact_runs SET status=?,worker_token=NULL WHERE id=? AND worker_token=?')
          .run(remaining ? 'PAUSED' : 'DONE', id, worker);
      });
    }
    return read(owner, id, authorize);
  }

  function reconcile(owner, id, authorize) {
    check(authorize);
    if (active.has(id)) throw paused();
    transaction(db, () => {
      check(authorize);
      const { plan } = load(owner, id);
      const row = currentClaim(id);
      if (!row) return;
      const intent = { id, position: row.position, key: row.operation_key, target: plan.targets[row.position] };
      const receipt = receiptByKey.get(intent.key);
      if (receipt && receipt.facts !== json(expectedReceipt(intent))) throw paused();
      closeTarget(intent, { result: receipt ? 'CHANGED' : 'SKIPPED', effect: receipt ? 'CONFIRMED' : 'NONE',
        interrupted: row.outcome ? JSON.parse(row.outcome) : { result: 'UNKNOWN', effect: 'UNKNOWN' } });
      db.prepare('UPDATE task_impact_runs SET status=?,worker_token=NULL WHERE id=?')
        .run(targetWithStatus.get(id, 'WAITING') ? 'PAUSED' : 'DONE', id);
    });
    return read(owner, id, authorize);
  }
  function cancel(owner, id, authorize) {
    check(authorize);
    transaction(db, () => {
      if (load(owner, id).status !== 'DONE') setStatus.run('PAUSED', id);
    });
    return read(owner, id, authorize);
  }

  function list(owner, authorize) {
    check(authorize);
    return db.prepare(`SELECT id,status,json_extract(plan,'$.params.tag') AS input_tag,json_extract(plan,'$.expiresAt') AS expires_at
      FROM task_impact_runs WHERE owner_id=? AND (status!='DONE' OR rowid IN (
        SELECT rowid FROM task_impact_runs WHERE owner_id=? AND status='DONE' ORDER BY rowid DESC LIMIT 20
      )) ORDER BY rowid DESC`).all(owner, owner)
      .map(({ id, status, input_tag, expires_at }) => ({
        id, status: status === 'RUNNING' && !active.has(id) ? 'PAUSED' : status,
        tag: appendTaskTag([], input_tag)[0], expired: expires_at <= now(),
      }));
  }
  return { remember, read, list, cancel, reconcile, checkConfirmation,
    confirm: (owner, id, authorize, signal) => start(owner, id, authorize, signal, true),
    resume: (owner, id, authorize, signal) => start(owner, id, authorize, signal, false) };
}
