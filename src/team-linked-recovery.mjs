import { fromBinary } from '@bufbuild/protobuf';
import { CheckedExprSchema } from '@bufbuild/cel-spec/cel/expr/checked_pb.js';
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { AppError, normalizeCreate, prepareSharedTaskCreate, taskService, transaction } from './data.mjs';
import { digest, json } from './extension-catalog.mjs';
import { PREPARED_MINI_APP } from './mini-app-preparation.mjs';
import { taskAccess } from './team-native.mjs';

const replacementKind = 'daymark.linked-task-replacement/1';
const uuid = value => typeof value === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value);
const unavailable = () => new AppError(409, 'There is no verified failed linked task to replace.');
const admission = (db, taskId) => db.prepare('SELECT * FROM team_admissions WHERE source_task_id=?').get(taskId);
const operation = (db, actor, id) => db.prepare('SELECT candidate,result FROM task_create_operations WHERE owner_id=? AND operation_id=?').get(actor, id);
const childAtOrigin = (db, root) => db.prepare('SELECT 1 FROM tasks WHERE parent_task_id=? OR origin_event_id=? LIMIT 1')
  .get(root.source_task_id, root.event_id);

export function isReplacementReceipt(receipt) {
  return receipt?.kind === replacementKind;
}

// The original outcome and key stay intact. The operation proves who deliberately
// saved this child and its exact link; the child's editable fields may change later.
export function verifiedReplacement(db, root, child, receipt) {
  try {
    if (!isReplacementReceipt(receipt) || json(JSON.parse(root.receipt)) !== json(receipt)
        || root.state !== 'CLOSED' || !root.claim || root.child_id !== child?.id
         || !uuid(receipt.operationId) || receipt.operationId === root.original_key || receipt.operationId === root.operation_id
         || receipt.admin !== child.creator_id || receipt.childId !== child.id
        || receipt.eventId !== root.event_id || receipt.sourceId !== root.source_task_id || receipt.projectId !== root.project_id
        || receipt.revisionId !== root.revision_id || receipt.failureDigest !== digest(root.outcome)
        || child.project_id !== root.project_id || child.parent_task_id !== root.source_task_id || child.origin_event_id !== root.event_id
        || db.prepare('SELECT 1 FROM team_admissions WHERE source_task_id=?').get(child.id)) return false;
    const parent = db.prepare('SELECT owner_id,project_id,parent_task_id,creator_id,created_at FROM tasks WHERE id=?').get(root.source_task_id);
    if (parent?.owner_id !== child.owner_id || parent.project_id !== child.project_id || parent.parent_task_id !== null
        || parent.creator_id !== root.initiator_id || parent.created_at !== root.created_at) return false;
    const saved = operation(db, receipt.admin, receipt.operationId);
    const request = JSON.parse(Buffer.from(saved.candidate).toString('utf8'));
    const result = JSON.parse(Buffer.from(saved.result).toString('utf8'));
    return request.kind === replacementKind && request.eventId === root.event_id && request.sourceId === root.source_task_id
      && request.projectId === root.project_id && digest(saved.candidate) === receipt.requestDigest
      && result.state === 'CREATED' && json(result.receipt) === json(receipt);
  } catch {
    return false;
  }
}

function readsField(artifact, binding, name, field) {
  const checked = artifact.expressions?.[binding?.expr]?.checked;
  if (!checked) return false;
  const { expr } = fromBinary(CheckedExprSchema, Buffer.from(checked, 'base64'));
  const selection = expr?.exprKind;
  if (selection?.case !== 'selectExpr' || selection.value.testOnly || selection.value.field !== field) return false;
  const operand = selection.value.operand?.exprKind;
  return operand?.case === 'identExpr' && operand.value.name === name;
}

// The binding comes from the exact approved revision, never the current selection.
export function rejectedLinkedCreate(outcomeBytes, binding) {
  try {
    const outcome = JSON.parse(outcomeBytes);
    if (outcome?.classification !== 'BUSINESS_REJECTION' || outcome.effects?.length !== 1
        || !['TASK_INVALID', 'ACCESS_DENIED'].includes(outcome.error?.code)) return false;
    const [{ step, capability, state }] = outcome.effects;
    const path = /^\/steps\/(0|[1-9]\d*)$/.exec(outcome.error.path);
    if (!path || capability !== 'tasks.create' || state !== 'NONE') return false;
    const trace = outcome.trace;
    if (!Array.isArray(trace) || trace.some((entry, index) => entry.sequence !== index)
        || trace.at(-1)?.event !== 'TERMINATED' || trace.at(-1).code !== outcome.error.code) return false;
    const write = trace.filter(entry => entry.step === step && entry.capability === capability);
    if (write.length !== 3 || write[0].event !== 'EFFECT_INTENT' || write[1].event !== 'CALL_DISPATCHED'
        || write[2].event !== 'EFFECT_RECORDED' || write[2].state !== 'NONE') return false;
    const created = JSON.parse(binding.bindings.TaskCreated.artifact);
    const at = Number(path[1]);
    const create = created.steps[at];
    if (create?.op !== 'CALL' || create.id !== step || create.capability !== capability) return false;
    const parent = create.args?.parentTaskId;
    const exactParent = readsField(created, parent, 'input', 'taskId') || created.steps.slice(0, at).some(read =>
      read.op === 'CALL' && read.capability === 'tasks.get' && readsField(created, read.args?.taskId, 'input', 'taskId')
      && readsField(created, parent, read.id, 'id'));
    if (!exactParent) return false;
    const completion = JSON.parse(binding.bindings.TaskBeforeComplete.artifact);
    return binding.dependencies?.some(dependency => dependency.mode === 'linked' && dependency.links.some(link => {
      const { declaration, from, to } = link;
      if (declaration?.kind !== 'visibility' || declaration.from !== 'tasks.create.parentTaskId'
          || declaration.to !== 'tasks.linkedTask.status' || from.hook !== 'TaskCreated' || from.step !== step
          || to.hook !== 'TaskBeforeComplete') return false;
      const read = completion.steps.find(candidate => candidate.id === to.step);
      return read?.op === 'CALL' && read.capability === 'tasks.linkedTask'
        && readsField(completion, read.args?.parentTaskId, 'input', 'taskId')
        && readsField(completion, read.args?.originEventId, 'input', 'creationEventId');
    })) === true;
  } catch {
    return false;
  }
}

export function teamLinkedRecovery(db, guard, pinnedTeamBinding) {
  const tasks = taskService(db);
  const clock = { nowMs: () => Math.floor(performance.now()) };
  function access(actor, taskId, authorize, admin = true) {
    if (authorize() !== actor) throw new AppError(401, 'Your demo session changed. Sign in again.');
    const { row, project } = taskAccess(db, actor, taskId);
    if (project.mode !== 'TEAM' || row.parent_task_id !== null) throw unavailable();
    if (admin && project.role !== 'ADMIN') throw new AppError(403, 'Only a project admin can change this.');
    return { row, project, root: admission(db, taskId) };
  }
  function requireFreshKey(root, operationId) {
    if (operationId === root.original_key || operationId === root.operation_id)
      throw new AppError(409, 'Use a new save ID for the replacement task.');
  }
  function eligible({ row, project, root }) {
    try {
      if (row.status !== 'open' || !root || root.state !== 'CLOSED' || !root.claim || root.policy_state !== 'PINNED'
          || root.project_id !== project.id || root.initiator_id !== row.creator_id || root.created_at !== row.created_at
          || root.receipt || root.child_id || childAtOrigin(db, root)
          || db.prepare('SELECT 1 FROM shared_created_updates WHERE event_id=? AND receipt IS NOT NULL').get(root.event_id)
          || JSON.parse(root.manifest)?.format !== PREPARED_MINI_APP) return null;
      const binding = pinnedTeamBinding(root);
      return rejectedLinkedCreate(root.outcome, binding) ? binding : null;
    } catch {
      return null;
    }
  }
  function saved(scope, actor, operationId, candidate) {
    const prior = operation(db, actor, operationId);
    if (!prior) return null;
    const request = JSON.parse(Buffer.from(prior.candidate).toString('utf8'));
    if (request.kind !== replacementKind || request.projectId !== scope.project.id || request.sourceId !== scope.row.id
        || candidate && !Buffer.from(prior.candidate).equals(candidate))
      throw new AppError(409, 'That save ID belongs to a different task or request.');
    const result = JSON.parse(Buffer.from(prior.result).toString('utf8'));
    if (result.state === 'NOT_CREATED') return result;
    const root = scope.root;
    const child = root?.child_id && db.prepare('SELECT * FROM tasks WHERE id=?').get(root.child_id);
    if (!root || !verifiedReplacement(db, root, child, result.receipt)) throw unavailable();
    return result;
  }
  return {
    availability(actor, taskId, authorize) {
      const scope = access(actor, taskId, authorize, false);
      const canReplace = !!eligible(scope);
      return { available: canReplace && scope.project.role === 'ADMIN', needsAdmin: canReplace && scope.project.role !== 'ADMIN' };
    },
    read(actor, taskId, operationId, authorize, close = false) {
      if (!uuid(operationId)) throw new AppError(400, 'Choose the original replacement save.');
      const read = () => {
        const scope = access(actor, taskId, authorize);
        const result = saved(scope, actor, operationId);
        if (result) return result;
        if (!close) throw new AppError(404, 'That replacement save was not found.');
        if (!scope.root) throw unavailable();
        requireFreshKey(scope.root, operationId);
        const terminal = { state: 'NOT_CREATED', message: 'This replacement was not saved. You can start a new save.' };
        const candidate = { kind: replacementKind, projectId: scope.project.id, sourceId: taskId, eventId: scope.root.event_id };
        db.prepare('INSERT INTO task_create_operations(owner_id,operation_id,candidate,result) VALUES (?,?,?,?)')
          .run(actor, operationId, Buffer.from(json(candidate)), Buffer.from(json(terminal)));
        return terminal;
      };
      return close ? transaction(db, read) : read();
    },
    async create(actor, taskId, input, { authorize, signal }) {
      const { operationId, assigneeId, ...fields } = input ?? {};
      if (!input || typeof input !== 'object' || Array.isArray(input) || !uuid(operationId)
          || assigneeId != null && (typeof assigneeId !== 'string' || !assigneeId || assigneeId.length > 128)
          || Object.hasOwn(fields, 'projectId')) throw new AppError(400, 'Use a valid replacement save and task fields.');
      const deadline = { clock, expiresAtMs: clock.nowMs() + 1000 };
      const scope = access(actor, taskId, authorize);
      const { root, project } = scope;
      if (!root) throw unavailable();
      const proposal = normalizeCreate({ ...fields, projectId: project.id });
      const args = { projectId: project.id, parentTaskId: taskId, title: proposal.title, notes: proposal.notes,
        tagsText: proposal.tags.join(','), priority: proposal.priority, ...(proposal.dueAt && { dueAt: proposal.dueAt }),
        ...(assigneeId != null && { assigneeId }) };
      const candidate = Buffer.from(json({ kind: replacementKind, projectId: project.id, sourceId: taskId, eventId: root.event_id, args }));
      const prior = saved(scope, actor, operationId, candidate);
      if (prior) return prior;
      requireFreshKey(root, operationId);
      function authority(current) {
        if (signal?.aborted || clock.nowMs() >= deadline.expiresAtMs)
          throw new AppError(503, 'The linked task check expired. The original task stays open.');
        if (json(current.row) !== json(scope.row) || json(current.root) !== json(root)) throw unavailable();
        if (assigneeId != null && !db.prepare('SELECT 1 FROM project_members WHERE project_id=? AND user_id=?').get(project.id, assigneeId))
          throw new AppError(400, 'Choose a current member of this Team project.');
        return pinnedTeamBinding(root);
      }
      const binding = eligible(scope);
      if (!binding) throw unavailable();
      const mutation = await prepareSharedTaskCreate(db, actor, project, args, guard, {
        authorize, signal, deadline, originEventId: root.event_id,
        pinnedBeforeCreate: binding.bindings.TaskBeforeCreate
          ? () => authority(access(actor, taskId, authorize)).bindings.TaskBeforeCreate : null,
        requestKey: Object.freeze({ type: 'demo.TaskWorkflowKey/1', value: operationId }),
      });
      return transaction(db, () => {
        const current = access(actor, taskId, authorize);
        const replay = saved(current, actor, operationId, candidate);
        if (replay) return replay;
        authority(current);
        if (childAtOrigin(db, root)) throw unavailable();
        const record = result => db.prepare('INSERT INTO task_create_operations(owner_id,operation_id,candidate,result) VALUES (?,?,?,?)')
          .run(actor, operationId, candidate, Buffer.from(json(result)));
        const childId = randomUUID();
        db.exec('SAVEPOINT linked_task_replacement');
        try {
          mutation.insert(childId);
          mutation.checkCommit();
        } catch (error) {
          if (!['TASK_CREATE_DENIED', 'TASK_CREATE_UNAVAILABLE', 'TASK_CREATE_STALE'].includes(error.code)) throw error;
          db.exec('ROLLBACK TO linked_task_replacement');
          const result = { state: 'NOT_CREATED', message: error.message };
          record(result);
          db.exec('RELEASE linked_task_replacement');
          return result;
        }
        db.exec('RELEASE linked_task_replacement');
        const receipt = { kind: replacementKind, admin: actor, operationId, eventId: root.event_id, sourceId: taskId,
          projectId: project.id, revisionId: root.revision_id, requestDigest: digest(candidate),
          failureDigest: digest(root.outcome), childId, createdAt: new Date().toISOString() };
        const result = { state: 'CREATED', receipt, task: tasks.getTask(actor, childId) };
        if (db.prepare(`UPDATE team_admissions SET receipt=?,child_id=? WHERE event_id=? AND state='CLOSED'
          AND claim=? AND outcome=? AND receipt IS NULL AND child_id IS NULL`)
          .run(json(receipt), childId, root.event_id, root.claim, root.outcome).changes !== 1) throw unavailable();
        record(result);
        access(actor, taskId, authorize);
        if (signal?.aborted || clock.nowMs() >= deadline.expiresAtMs)
          throw new AppError(503, 'The linked task check expired. The original task stays open.');
        return result;
      });
    },
  };
}
