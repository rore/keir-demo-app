import Fastify from 'fastify';
import cookie from '@fastify/cookie';
import staticFiles from '@fastify/static';
import { randomBytes, randomUUID } from 'node:crypto';
import { resolve, join, relative, isAbsolute, sep } from 'node:path';
import { realpathSync } from 'node:fs';
import { AppError, USERS, taskService, transaction } from './data.mjs';
import { createTaskDispatcher } from './task-effects.mjs';
import { createTaskCreateGuard } from './task-create-guard.mjs';
import { createTeamRuntime } from './team-runtime.mjs';
import { taskAccess, teamProjectService } from './team-native.mjs';
import { createTeamCapability } from './team-capability.mjs';
import { TASK_HOOK, TASK_EVENT_HOOKS, personalReviewDefinition } from './extension-catalog.mjs';
import { createLifecycle, sharedStudioCreationHash, UNNAMED } from './extension-lifecycle.mjs';
import { createAuthoringService, AUTHORING_CODES } from './authoring-service.mjs';
import { authoringChoices } from './authoring-config.mjs';
import { assertAuthoringSettingsLocation, createAuthoringSettings } from './authoring-settings.mjs';
import { createSharedCompletion } from './shared-completion.mjs';
import { BUNDLE_MANIFEST, COMPOSED_MANIFEST } from './shared-task-bundle.mjs';
import { loadDaymarkPreparationPacket, loadPersonalReviewPacket } from './preparation-packet.mjs';
import { daymarkCaseFacts, daymarkFeasibilityCatalog, daymarkExampleWords, daymarkNames, daymarkPublishedDefinition, daymarkTeamMembers,
  mentionedPersonalReviewProjects } from './feasibility-catalog.mjs';
import { rankedCollectionIsolation, personalGuardIsolation, personalMiniAppIsolation, teamNestedIsolation, teamMiniAppIsolation, validateTeamMiniAppSize } from './mini-app-native-check.mjs';
import { PREPARED_MINI_APP } from './mini-app-preparation.mjs';
import { daymarkSemantics, semanticsInUse } from './host-semantics.mjs';
import { createTaskImpactPreview } from './task-impact-preview.mjs';
import { createTaskImpactRuns } from './task-impact-run.mjs';
import { compareReviewRows } from '@keir/authoring/review-comparison';
import { PERSONAL_REVIEW, comparePersonalReviewCollections, evaluatePersonalReview, evaluatePersonalReviewPair, evaluatePersonalReviewPresentation,
  preparePersonalReview } from './personal-review.mjs';

const nonce = () => randomBytes(32).toString('hex');
const COOKIE = 'keir_demo_session';
// Encoded URL aliases must share the matched route's security and privacy checks.
const routePath = request => request.routeOptions.url ?? request.url.split('?')[0];

export async function createApp({ db, origin, staticRoot = resolve('dist'), compiler, guard, authoring = {}, authoringSettingsFile,
  sharedCompletionWriteReply, semantics = daymarkSemantics, taskImpactDispatch = false, taskImpactWriteReply }) {
  assertAuthoringSettingsLocation(authoringSettingsFile, staticRoot);
  const url = new URL(origin);
  const app = Fastify({ logger: false, bodyLimit: 24 * 1024, requestTimeout: 10_000, connectionTimeout: 10_000, ajv: { customOptions: { removeAdditional: false } } });
  const sessions = new Map();
  const anonymousContext = nonce();
  if (compiler === undefined) {
    try { const { createCompiler } = await import('./compiler.mjs'); compiler = createCompiler({ javaExecutable: process.env.KEIR_JAVA_BIN }); }
    catch { /* Missing compiler assets never prevent native or stored advice startup. */ }
  }
  function reviewScope(scope) {
    const id = scope.target.startsWith('PERSONAL:') && scope.target.slice('PERSONAL:'.length);
    const personalReview = !!id && !!db.prepare(`SELECT 1 FROM extensions WHERE id=? AND hook_id=? AND deleted_at IS NULL
      AND (? IS NULL OR owner_id=?)`).get(id, PERSONAL_REVIEW, scope.actor ?? null, scope.actor ?? null);
    return personalReview ? { ...scope, personalReview } : scope;
  }
  const scopedSemantics = scope => semantics(reviewScope(scope));
  const lifecycle = createLifecycle(db, { compiler, semantics: scopedSemantics });
  const alternate = authoring.preparationAdapter;
  const miniAppHost = typeof alternate?.id === 'string' && /^[A-Za-z0-9_.-]{1,128}$/.test(alternate.id)
    && typeof alternate.observeCase === 'function' ? alternate : undefined;
  const capability = createTeamCapability(db, { sharedCompiler: compiler, miniAppHost, semantics });
  guard ??= createTaskCreateGuard({ db, lifecycle, commitReserveMs: 100,
    teamCapability: capability, sharedPersonalBinding: lifecycle.sharedBeforeCreateBinding });
  const shared = createSharedCompletion({ db, lifecycle, teamCapability: capability, guard, writeReply: sharedCompletionWriteReply });
  const team = createTeamRuntime({ db, sharedCompletion: shared });
  const service = taskService(db, { guard, team, sharedCompletion: shared });
  const taskImpact = createTaskImpactRuns({ db, dispatchEnabled: taskImpactDispatch, writeReply: taskImpactWriteReply });
  const previewTaskImpact = createTaskImpactPreview({ db, remember: taskImpact.remember });
  const teamProjects = teamProjectService(db);
  const effects = createTaskDispatcher({ db, lifecycle, guard });
  app.decorate('semanticsInUse', () => semanticsInUse(db, scopedSemantics, miniAppHost));
  const settings = createAuthoringSettings({ file: authoringSettingsFile, config: authoring.config });
  const preparationPacket = await loadDaymarkPreparationPacket(authoring.preparation);
  const reviewPacket = await loadPersonalReviewPacket();
  const preparationFor = scope => reviewScope(scope).personalReview ? reviewPacket : preparationPacket;
  const confirmMiniApp = ({ actor, target, proposal, authorize, controls }) => target.startsWith('TEAM:')
    ? capability.confirmPreparedMiniApp(actor, target.slice('TEAM:'.length), proposal, authorize, controls)
    : lifecycle.confirmPreparedMiniApp(actor, target.slice('PERSONAL:'.length), proposal, authorize, controls);
  const readPrior = ({ actor, target, authorize }, revisionId) => {
    if (target.startsWith('PERSONAL:')) {
      const id = target.slice('PERSONAL:'.length), state = lifecycle.state(actor, id, { includeHistory: false });
      if (!revisionId && !state.draft) return null;
      const selected = revisionId ? lifecycle.source(actor, revisionId, id) : null;
      if ((selected?.pins ?? state.draft?.pins)?.format !== PREPARED_MINI_APP) return { unavailable: true };
      const { agreement, programs, cases, view, params } = (selected ?? lifecycle.source(actor, state.draft.id, id)).sourceBundle;
      const retainedTaskView = view?.entrypoint === PERSONAL_REVIEW && programs.length === 1
        && programs[0].model === personalReviewDefinition().pins.modelDigest;
      return { draftVersion: state.draftVersion, agreement, programs, cases, ...(view && { view }),
        ...(params !== undefined && { params }), ...(retainedTaskView && { retainedTaskView: true }) };
    }
    return capability.preparedPrior(actor, target.slice('TEAM:'.length), authorize, revisionId);
  };
  const preparationAdapter = alternate === undefined ? {
    tasks: true, // This app's own tasks, so pages may suggest task rules and describe tasks.
    discover: scope => daymarkFeasibilityCatalog(reviewScope(scope)),
    semantics: scopedSemantics,
    caseFacts: scope => daymarkCaseFacts(reviewScope(scope)),
    projectReferences: (scope, text) => reviewScope(scope).personalReview ? mentionedPersonalReviewProjects(db, scope.actor, text) : undefined,
    names: scope => daymarkNames(db, scope),
    exampleWords: scope => daymarkExampleWords(db, reviewScope(scope)),
    isolation: scope => reviewScope(scope).personalReview ? rankedCollectionIsolation
      : scope.target.startsWith('TEAM:') ? scope.legacyPrepared ? teamMiniAppIsolation
      : { ...teamNestedIsolation, members: daymarkTeamMembers(db, scope.target.slice('TEAM:'.length)) }
      : scope.legacyPrepared ? personalGuardIsolation : personalMiniAppIsolation,
    resolveDefinition: scope => {
      if ((scope.entrypoint === PERSONAL_REVIEW) !== !!reviewScope(scope).personalReview) return undefined;
      return daymarkPublishedDefinition(scope.target, scope.model, scope.entrypoint);
    },
    validatePlan: ({ actor, target, programs, cases, base, view }) => target.startsWith('TEAM:')
       ? capability.validatePreparedPlan(actor, target.slice('TEAM:'.length), programs, cases, base)
       : lifecycle.validatePreparedPlan(actor, target.slice('PERSONAL:'.length), programs, cases, view),
    readPrior,
    confirm: confirmMiniApp,
    allowCombinedDecisions: true, // The native Personal owner and Team admin can make both decisions.
  } : alternate && {
    ...alternate,
    ...(typeof alternate.isolation === 'function' && {
      isolation: scope => scope.target.startsWith('TEAM:') ? alternate.isolation(scope) : null,
    }),
    readPrior,
    confirm: miniAppHost ? confirmMiniApp : undefined,
    ...(miniAppHost && typeof alternate.validatePlan === 'function' && { validatePlan(input) {
      validateTeamMiniAppSize(input.cases, input.base);
      alternate.validatePlan(input);
    } }),
  };
  const ai = createAuthoringService({ db, lifecycle, ...authoring, config: settings.config, teamCapability: capability,
    sharedCompletionCompiler: compiler ?? null, preparationPacket, preparationFor, preparationAdapter });
  const closedLegacyIssuance = () => { throw new AppError(409, 'Start or revise a customization in Shared Studio. Earlier work is still available to read.'); };
  let sharedDrain, sharedAfter = 0, createdAfter = 0, sharedRequested = false, closing = false;
  function wakeShared() {
    if (closing) return;
    sharedRequested = true;
    if (sharedDrain) return;
    sharedDrain = (async () => {
      sharedRequested = false;
      while (!closing) {
        const created = db.prepare(`SELECT rowid AS sequence,event_id FROM task_events WHERE hook_id='TaskCreated'
           AND state='PENDING' AND json_extract(pins,'$.format') IN (?,?,?) AND rowid>? ORDER BY rowid LIMIT 1`)
           .get(BUNDLE_MANIFEST, COMPOSED_MANIFEST, PREPARED_MINI_APP, createdAfter);
        if (created) {
          createdAfter = created.sequence;
          try { await shared.run(created.event_id); } catch { /* Unavailable exact attempts never fall back. */ }
          continue;
        }
        const row = db.prepare("SELECT rowid AS sequence,id FROM shared_completion_events WHERE state='PENDING' AND rowid>? ORDER BY rowid LIMIT 1").get(sharedAfter);
        if (!row) break;
        sharedAfter = row.sequence;
        try { await shared.run(row.id); } catch { /* Exact unavailable/revoked attempts are not replayed. */ }
      }
    })().catch(() => { /* The saved attempt remains authoritative. */ }).finally(() => {
      sharedDrain = undefined;
      if (sharedRequested) wakeShared();
    });
  }
  app.addHook('preClose', async () => { await capability.close(); });
  app.addHook('onClose', async () => { closing = true; await Promise.all([ai.close(), effects.close(), team.close(), guard.close?.(), sharedDrain]); });
  const wakeEffects = () => setImmediate(() => { void effects.wake().catch(() => {}); void team.wake().catch(() => {}); wakeShared(); });
  app.addHook('onReady', async () => { wakeEffects(); });
  await app.register(cookie);
  app.decorateRequest('scope', null);
  function current(request) { return sessions.get(request.cookies[COOKIE]); }
  function authorize(request) {
    const session = current(request);
    if (!session || session !== request.scope || request.headers['x-session-context'] !== session.contextToken) throw new AppError(401, 'Your demo session changed. Sign in again.');
    return session;
  }
  function authContext(request) {
    const session = current(request);
    if (request.scope !== (session ?? null) || request.headers['x-session-context'] !== (session?.contextToken ?? anonymousContext)) throw new AppError(401, 'Your demo session changed. Sign in again.');
    return session;
  }
  app.addHook('onRequest', (request, reply, done) => {
    reply.header('X-Content-Type-Options', 'nosniff').header('Referrer-Policy', 'no-referrer');
    reply.header('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
    if (request.headers.host !== url.host) return done(new AppError(403, 'Unexpected request host.'));
    request.scope = current(request) ?? null;
    if (routePath(request).startsWith('/api/')) {
      reply.header('Cache-Control', 'no-store');
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        if (request.headers.origin !== origin) return done(new AppError(403, 'Use the same local app origin.'));
        if (request.headers['content-type']?.split(';')[0].trim() !== 'application/json') return done(new AppError(415, 'Send application/json.'));
      }
    }
    done();
  });
  app.setErrorHandler((error, request, reply) => {
    const status = error instanceof AppError ? error.status : error.statusCode ?? 500;
    if (routePath(request) === '/api/authoring/setup') {
      const message = error instanceof AppError ? error.message : ({ 400: 'Send valid JSON settings using the supported fields.',
        413: 'Settings exceed the request size limit.', 415: 'Send application/json.' }[status] ?? 'Settings could not be processed safely.');
      return reply.code(status).send({ message, ...(AUTHORING_CODES.includes(error.code) ? { code: error.code } : {}) });
    }
    const diagnostics = error instanceof AppError && Array.isArray(error.diagnostics)
      && Buffer.byteLength(JSON.stringify(error.diagnostics)) <= 16384 ? error.diagnostics : undefined;
    if (routePath(request) === '/api/tasks' && error instanceof AppError && error.state === 'NOT_CREATED'
        && ['RULE_DENIED', 'CHECK_UNAVAILABLE', 'STALE_ATTEMPT', 'NATIVE_REJECTED'].includes(error.code))
      return reply.code(status).send({ operationId: error.operationId, state: error.state, code: error.code, message: error.message });
    const completionHold = routePath(request) === '/api/tasks/:id/complete'
      && error instanceof AppError && error.code === 'CHECK_UNAVAILABLE';
    reply.code(status).send({ message: status >= 500 && !(error instanceof AppError) ? 'Something could not be saved. Please try again.' : error.message,
       ...(diagnostics ? { diagnostics } : {}), ...(completionHold || [...AUTHORING_CODES, 'CUSTOMIZATION_DELETED', 'CUSTOMIZATION_BUSY',
         'CREATE_PAYLOAD_MISMATCH', 'DISCUSSION_UNAVAILABLE', 'STUDIO_VERSION_CHANGED', 'TAG_RUN_NOT_ADMITTED'].includes(error.code) ? { code: error.code } : {}) });
  });
  app.get('/api/session', request => {
    const session = current(request);
    return { user: session ? USERS.find(user => user.id === session.userId) && { id: session.userId, name: USERS.find(user => user.id === session.userId).name } : null,
      contextToken: session?.contextToken ?? anonymousContext,
      users: USERS.map(({ id, name, description }) => ({ id, name, description })) };
  });
  app.post('/api/session', (request, reply) => {
    const prior = authContext(request);
    if (!request.body || Object.keys(request.body).length !== 1 || !USERS.some(user => user.id === request.body.userId)) throw new AppError(400, 'Choose one of the three demo people.');
    const id = nonce(), userId = request.body.userId, contextToken = nonce();
    if (prior) { sessions.delete(request.cookies[COOKIE]); ai.invalidateSession(prior.authoringEpoch); }
    sessions.set(id, { userId, contextToken, authoringEpoch: nonce() });
    reply.setCookie(COOKIE, id, { path: '/', httpOnly: true, sameSite: 'strict' });
    return { user: { id: userId, name: USERS.find(user => user.id === userId).name }, contextToken };
  });
  app.delete('/api/session', (request, reply) => {
    authContext(request);
    const prior = current(request);
    sessions.delete(request.cookies[COOKIE]);
    if (prior) ai.invalidateSession(prior.authoringEpoch);
    reply.clearCookie(COOKIE, { path: '/', httpOnly: true, sameSite: 'strict' });
    return { user: null, contextToken: anonymousContext };
  });
  app.get('/api/projects', request => service.listProjects(authorize(request).userId));
  const lifecycleResponse = value => {
    const execution = effects.availability();
    if (value?.executionAvailability && execution.available === false) {
      value.executionAvailability = execution;
      if (value.selection) value.selection.eligible = false;
    }
    if (value?.items && value.executionAvailability && preparationAdapter?.tasks) value.executionAvailability = { ...value.executionAvailability, tasks: true };
    if (Buffer.byteLength(JSON.stringify(value)) > 262144) throw new AppError(413, 'Customization response exceeds the host limit.');
    return value;
  };
  const noQuery = request => { if (Object.keys(request.query).length) throw new AppError(400, 'This customization request takes no query fields.'); };
  const emptyObject = value => value && typeof value === 'object' && !Array.isArray(value) && !Object.keys(value).length;
  const pageQuery = request => {
    if (Object.keys(request.query).some(key => key !== 'before') || request.query.before !== undefined
        && (typeof request.query.before !== 'string' || !/^[A-Za-z0-9_-]{1,2048}$/.test(request.query.before))) throw new AppError(400, 'Use a valid page cursor.');
    return request.query.before;
  };
  function authoringLease(request) {
    const session = authorize(request);
    return { sessionId: session.authoringEpoch, current: () => { try { return authorize(request) === session; } catch { return false; } } };
  }
  const setupResponse = () => ({ configuration: settings.publicConfiguration(), choices: authoringChoices, availability: ai.availability(),
    allowance: ai.allowance() });
  function setupAuthority(request) {
    authorize(request); noQuery(request);
    if (request.headers.origin !== undefined && request.headers.origin !== origin) throw new AppError(403, 'Use the same local app origin.');
  }
  app.get('/api/authoring/setup', request => { setupAuthority(request); return setupResponse(); });
  app.post('/api/authoring/setup', { bodyLimit: 8192 }, request => {
    setupAuthority(request);
    const next = settings.prepare(request.body);
    ai.configure(next.config, next.persist);
    return setupResponse();
  });
  const authoringQuery = (request, requireItem = false) => {
    if (Object.keys(request.query).some(key => !['extensionId', 'before'].includes(key))
        || requireItem && request.query.extensionId === undefined
        || request.query.extensionId !== undefined && !/^[A-Za-z0-9_-]{1,128}$/.test(request.query.extensionId)
        || request.query.before !== undefined && !/^[A-Za-z0-9_-]{1,2048}$/.test(request.query.before)) throw new AppError(400, 'Use an exact extension identity and valid page cursor.');
    return [authorize(request).userId, request.query.extensionId, request.query.before];
  };
  app.get('/api/authoring', request => lifecycleResponse(ai.list(...authoringQuery(request))));
  app.get('/api/authoring/transcript', request => lifecycleResponse(ai.transcript(...authoringQuery(request, true))));
  app.get('/api/authoring/conversations/:id', request => { noQuery(request); return lifecycleResponse(ai.read(authorize(request).userId, request.params.id)); });
  app.get('/api/authoring/conversations/:id/messages', request => lifecycleResponse(ai.messages(authorize(request).userId, request.params.id, pageQuery(request))));
  app.post('/api/authoring/recover', { bodyLimit: 65536 }, request => {
    noQuery(request); return lifecycleResponse(ai.recover(authorize(request).userId, request.body));
  });
  app.post('/api/authoring/turn', { bodyLimit: 65536 }, async (request, reply) => {
    noQuery(request); const session = authorize(request), lease = authoringLease(request);
    const result = await ai.turn(session.userId, request.body, lease); authorize(request);
    reply.code(202); return lifecycleResponse(result);
  });
  app.post('/api/authoring/conversations/:id/cancel', (request, reply) => {
    noQuery(request); const session = authorize(request);
    return lifecycleResponse(ai.cancel(session.userId, request.params.id, request.body, authoringLease(request)));
  });
  app.get('/api/extensions', request => {
    const { userId } = authorize(request), lease = authoringLease(request);
    return lifecycleResponse(lifecycle.collection(userId, { before: pageQuery(request),
      offerReady: (key, row) => !!ai.sharedCompletion?.offerReady(userId, key, lease, row),
      reviewPresentation: key => ai.sharedCompletion?.review(userId, key, lease) }));
  });
  app.get('/api/extensions/creation/:operationId', request => { noQuery(request); return lifecycleResponse(lifecycle.findCreation(authorize(request).userId, request.params.operationId)); });
  app.get('/api/extensions/catalog', request => { authorize(request); noQuery(request); return lifecycleResponse(lifecycle.hostCatalog()); });
  app.get('/api/extensions/:extensionId', request => { noQuery(request); return lifecycleResponse(lifecycle.state(authorize(request).userId, request.params.extensionId)); });
  app.post('/api/extensions/:extensionId/rename', request => {
    noQuery(request); const session = authorize(request), input = request.body;
    if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).length !== 2
        || !['name', 'expectedName'].every(field => Object.hasOwn(input, field))) throw new AppError(400, 'Use only the name and expected name.');
    return lifecycleResponse(lifecycle.rename(session.userId, { ...input, extensionId: request.params.extensionId }, () => authorize(request)));
  });
  app.post('/api/extensions/:extensionId/delete', request => {
    noQuery(request); const session = authorize(request), input = request.body;
    if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).length !== 3
        || !['expectedName', 'draftVersion', 'generation'].every(field => Object.hasOwn(input, field))) throw new AppError(400, 'Use only the exact name, draft version and selection generation.');
    return lifecycleResponse(lifecycle.delete(session.userId, { ...input, extensionId: request.params.extensionId }, () => authorize(request), () => ai.assertItemIdle(session.userId, request.params.extensionId)));
  });
  app.get('/api/extensions/:extensionId/evidence/:id', request => { noQuery(request); return lifecycleResponse(lifecycle.evidence(authorize(request).userId, request.params.id, request.params.extensionId)); });
  for (const [path, method] of [['evidence', 'evidencePage'], ['revisions', 'revisionPage'], ['restore-targets', 'restorePage']]) {
    app.get(`/api/extensions/:extensionId/${path}`, request => lifecycleResponse(lifecycle[method](authorize(request).userId, request.params.extensionId, pageQuery(request))));
  }
  app.get('/api/extensions/:extensionId/revisions/:id', request => {
    noQuery(request); const value = lifecycle.source(authorize(request).userId, request.params.id, request.params.extensionId);
    if (Buffer.byteLength(JSON.stringify(value)) > 1048576) throw new AppError(413, 'Source response exceeds the host limit.');
    return value;
  });
  app.get('/api/extensions/:extensionId/history', request => {
    if (Object.keys(request.query).some(key => key !== 'before') || request.query.before !== undefined && !/^[1-9][0-9]{0,15}$/.test(request.query.before)) throw new AppError(400, 'Use a valid history cursor.');
    const before = request.query.before === undefined ? undefined : Number(request.query.before);
    if (before !== undefined && !Number.isSafeInteger(before)) throw new AppError(400, 'Use a valid history cursor.');
    return lifecycleResponse(lifecycle.history(authorize(request).userId, before, request.params.extensionId));
  });
  const operations = { simulate: ['revisionId', 'draftVersion'], approve: ['revisionId', 'draftVersion', 'evidenceId'],
    activate: ['revisionId', 'draftVersion', 'generation', 'evidenceId'], disable: ['generation'], rollback: ['revisionId', 'generation'], restart: ['revisionId', 'draftVersion', 'generation'] };
  async function withSignal(request, reply, action) {
    const abort = new AbortController();
    const disconnected = () => { if (!reply.raw.writableFinished) abort.abort(); };
    request.raw.once('aborted', disconnected); reply.raw.once('close', disconnected);
    if (request.raw.aborted || reply.raw.destroyed) abort.abort();
    try { return await action(abort.signal); }
    finally { request.raw.removeListener('aborted', disconnected); reply.raw.removeListener('close', disconnected); }
  }
  app.get('/api/personal-review', request => {
    noQuery(request);
    return { views: lifecycle.reviewViews(authorize(request).userId) };
  });
  app.get('/api/personal-review/:extensionId', request => {
    noQuery(request);
    const owner = authorize(request).userId;
    const result = lifecycle.reviewVersions(owner, request.params.extensionId);
    if (ai.sharedCompletion) {
      const conversation = ai.sharedCompletion.read(owner, `PERSONAL:${result.extensionId}`, authoringLease(request)).conversation;
      const offer = conversation?.offer, proposal = offer?.miniApp;
      if (proposal?.view) {
        const labels = new Map(proposal.view.sections.map(({ id, label }) => [id, label]));
        result.versions.push({ kind: 'proposal', id: offer.digest,
          summary: proposal.agreement.outcomes.join(' '), examples: proposal.cases.map(({ expected }) =>
            expected.map(({ facts }) => facts.visible ? `${labels.get(facts.sectionId)}: ${facts.reason}` : 'Hidden').join(' · ')) });
      }
    }
    return result;
  });
  app.get('/api/personal-review/:extensionId/settings', request => {
    const { revisionId, ...extra } = request.query;
    if (Object.keys(extra).length || revisionId !== undefined && (typeof revisionId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(revisionId)))
      throw new AppError(400, 'Choose an exact saved view.');
    const settings = lifecycle.reviewSettings(authorize(request).userId, request.params.extensionId, revisionId);
    return settings && { ...settings, canUseSaved: settings.canActivate && ai.sharedCompletion?.allowsCombinedDecisions() === true };
  });
  if (ai.sharedCompletion) {
    const studio = ai.sharedCompletion;
    const reviewContext = request => {
      noQuery(request);
      const actor = authorize(request).userId;
      return { actor, key: `PERSONAL:${request.params.extensionId}`, lease: authoringLease(request) };
    };
    const settingsToken = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);
    app.post('/api/personal-review/:extensionId/settings-preview', { bodyLimit: 65536 }, (request, reply) => {
      const context = reviewContext(request);
      return withSignal(request, reply, signal => studio.settingsPreview({ ...context, input: request.body,
        signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]) }));
    });
    for (const command of ['apply', 'save']) app.post(`/api/personal-review/:extensionId/settings-${command}`, { bodyLimit: 2048 }, (request, reply) => {
      const context = reviewContext(request), { operationId, token } = request.body ?? {};
      if (!request.body || Object.keys(request.body).length !== 2 || !settingsToken(operationId) || !settingsToken(token))
        throw new AppError(400, 'Use the exact checked settings.');
      return withSignal(request, reply, signal => studio.applySettings({ ...context, input: { operationId, token },
        signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]) }, command === 'apply'));
    });
    app.post('/api/personal-review/:extensionId/settings-use', { bodyLimit: 2048 }, (request, reply) => {
      const context = reviewContext(request), { operationId, revisionId, evidenceId, draftVersion, generation } = request.body ?? {};
      if (!request.body || Object.keys(request.body).length !== 5 || ![operationId, revisionId, evidenceId].every(settingsToken)
          || !Number.isSafeInteger(draftVersion) || !Number.isSafeInteger(generation))
        throw new AppError(400, 'Use the exact saved and checked view.');
      return withSignal(request, reply, signal => studio.useSavedSettings({
        ...context, input: { operationId, revisionId, evidenceId, draftVersion, generation }, signal,
      }));
    });
    app.get('/api/personal-review/:extensionId/settings-operations/:operationId', request => {
      const context = reviewContext(request);
      if (!settingsToken(request.params.operationId)) throw new AppError(400, 'Use the original decision.');
      const receipt = studio.settingsReceipt(context, request.params.operationId);
      if (!receipt) throw new AppError(404, 'That settings decision is unavailable.');
      return receipt;
    });
    app.post('/api/personal-review/:extensionId/settings-operations/:operationId', { bodyLimit: 2048 }, request => {
      const context = reviewContext(request);
      if (!settingsToken(request.params.operationId) || !emptyObject(request.body)) throw new AppError(400, 'Use the original decision.');
      return lifecycleResponse(studio.settleSettingsDecision(context, request.params.operationId));
    });
  }
  app.post('/api/personal-review/:extensionId/settings', async (request, reply) => {
    noQuery(request);
    const owner = authorize(request).userId;
    return withSignal(request, reply, signal => lifecycle.editReviewSettings(owner, request.params.extensionId, request.body, () => authorize(request),
      AbortSignal.any([signal, AbortSignal.timeout(15000)])));
  });
  app.post('/api/personal-review/:extensionId/restore', request => {
    noQuery(request);
    const owner = authorize(request).userId;
    const { revisionId, draftVersion, generation } = request.body ?? {};
    if (!request.body || Object.keys(request.body).length !== 3 || typeof revisionId !== 'string'
        || !Number.isSafeInteger(draftVersion) || !Number.isSafeInteger(generation)) throw new AppError(400, 'Use the exact saved view and version.');
    return lifecycle.restoreReview(owner, request.params.extensionId, { revisionId, draftVersion, generation }, () => authorize(request));
  });
  app.post('/api/task-impact/preview', { bodyLimit: 24576 }, (request, reply) => {
    noQuery(request);
    const owner = authorize(request).userId;
    return withSignal(request, reply, signal => previewTaskImpact(owner, request.body, () => authorize(request), signal));
  });
  app.get('/api/task-impact/runs', request => {
    noQuery(request);
    return { runs: taskImpact.list(authorize(request).userId, () => authorize(request)) };
  });
  app.get('/api/task-impact/runs/:id', request => {
    noQuery(request);
    return taskImpact.read(authorize(request).userId, request.params.id, () => authorize(request));
  });
  for (const action of ['confirm', 'resume', 'cancel', 'reconcile', 'checkConfirmation']) {
    app.post(`/api/task-impact/runs/:id/${action}`, (request, reply) => {
      noQuery(request);
      if (!request.body || Array.isArray(request.body) || typeof request.body !== 'object' || Object.keys(request.body).length)
        throw new AppError(400, 'Use the exact reviewed run.');
      const { userId } = authorize(request);
      const socket = request.raw.socket, originalTimeout = socket?.timeout;
      const dispatch = typeof socket?.setTimeout === 'function' && (action === 'confirm' || action === 'resume');
      if (dispatch) socket.setTimeout(35_000);
      return withSignal(request, reply, signal => taskImpact[action](userId, request.params.id, () => authorize(request), signal))
        .finally(() => { if (dispatch && !socket.destroyed) socket.setTimeout(originalTimeout ?? 10_000); });
    });
  }
  app.get('/api/personal-review/:extensionId/revisions/:revisionId', async (request, reply) => {
    noQuery(request);
    const owner = authorize(request).userId, { extensionId, revisionId } = request.params;
     const { artifactBytes, sections, view, readPin, ...options } = lifecycle.personalReviewRevision(owner, extensionId, revisionId);
    let evaluate;
    try { evaluate = preparePersonalReview(artifactBytes, options); }
    catch { throw new AppError(503, 'The exact review is unavailable.'); }
    const clock = { nowMs: () => Math.floor(performance.now()) };
    return withSignal(request, reply, async signal => {
       const snapshot = service.personalReviewSnapshot(owner, { collection: !!view });
       const assertCurrent = () => {
         if (JSON.stringify(service.personalReviewSnapshot(owner, { collection: true })) !== JSON.stringify(snapshot))
           throw new AppError(409, 'Your tasks changed. Retry the review.');
       };
       const deadline = { clock, expiresAtMs: clock.nowMs() + 1000 };
       const result = await evaluatePersonalReviewPresentation({ snapshot, sections, view, evaluate, assertCurrent,
        authorize: () => authorize(request), signal, deadline });
      if (lifecycle.personalReviewRevision(owner, extensionId, revisionId).readPin !== readPin)
        throw new AppError(409, 'The exact task view changed. Retry the review.');
      const authorized = db.prepare("SELECT 1 FROM projects WHERE id=? AND owner_id=? AND mode='PERSONAL' AND deleted_at IS NULL");
      if ([...new Set(snapshot.tasks.map(task => task.projectId))].some(id => !authorized.get(id, owner)))
        throw new AppError(409, 'Your Personal projects changed. Retry the review.');
      const statuses = new Map(snapshot.tasks.map(({ id, status }) => [id, status]));
      const presented = result.sections.map(section => ({ ...section,
        tasks: section.tasks.map(task => ({ ...task, status: statuses.get(task.id) })),
      }));
      authorize(request);
      signal.throwIfAborted();
      return { ...result, sections: presented, truncated: result.truncated || clock.nowMs() >= deadline.expiresAtMs };
    });
  });
  app.get('/api/personal-review/:extensionId/revisions/:revisionId/tasks/:taskId', async (request, reply) => {
    noQuery(request);
    const owner = authorize(request).userId, { extensionId, revisionId, taskId } = request.params;
    const exact = () => {
      authorize(request);
      if (!lifecycle.reviewVersions(owner, extensionId).versions.some(item => item.kind === 'live' && item.id === revisionId))
        throw new AppError(409, 'The task view changed. Refresh it before opening the task.');
      return lifecycle.personalReviewRevision(owner, extensionId, revisionId);
    };
     const { artifactBytes, sections, view, readPin, ...options } = exact();
     const snapshot = service.personalReviewSnapshot(owner, { collection: !!view });
    const task = snapshot.tasks.find(row => row.id === taskId);
    if (!task) throw new AppError(404, 'That task is unavailable in this view.');
     const evaluate = preparePersonalReview(artifactBytes, options), clock = { nowMs: () => Math.floor(performance.now()) };
     return withSignal(request, reply, async signal => {
       const deadline = { clock, expiresAtMs: clock.nowMs() + 1000 };
       const requireTime = () => {
         signal.throwIfAborted();
         if (clock.nowMs() >= deadline.expiresAtMs) throw new AppError(503, 'The complete task view is unavailable.');
       };
       if (view) {
         const assertCurrent = () => {
           if (exact().readPin !== readPin || JSON.stringify(service.personalReviewSnapshot(owner, { collection: true })) !== JSON.stringify(snapshot))
             throw new AppError(409, 'The tasks or view changed. Refresh before opening the task.');
         };
         const result = await evaluatePersonalReviewPresentation({ snapshot, view, evaluate, assertCurrent,
           authorize: () => authorize(request), signal, deadline });
         if (result.truncated) throw new AppError(503, 'The complete task view is unavailable.');
         assertCurrent();
         requireTime();
         if (!result.sections.some(section => section.tasks.some(item => item.id === taskId)))
           throw new AppError(404, 'That task is unavailable in this view.');
         const exactTask = service.getTask(owner, taskId);
         requireTime();
         return exactTask;
       }
       const result = await evaluatePersonalReview({ snapshot: { tasks: [task], truncated: false }, sections, evaluate,
         authorize: () => authorize(request), signal, deadline });
      if (exact().readPin !== readPin
          || JSON.stringify(service.personalReviewSnapshot(owner).tasks.find(row => row.id === taskId)) !== JSON.stringify(task))
        throw new AppError(409, 'The task or view changed. Refresh before opening the task.');
      requireTime();
      if (result.shown !== 1) throw new AppError(409, 'The task or view changed. Refresh before opening the task.');
      const exactTask = service.getTask(owner, taskId);
      requireTime();
      return exactTask;
    });
  });
  app.get('/api/personal-review/:extensionId/compare/:liveId/:draftId', async (request, reply) => {
    noQuery(request);
    const owner = authorize(request).userId, { extensionId, liveId, draftId } = request.params;
    const pinned = lifecycle.personalReviewPair(owner, extensionId, liveId, draftId);
     const prepare = ({ artifactBytes, sections, view, readPin, ...options }) =>
       ({ sections, view, evaluate: preparePersonalReview(artifactBytes, options) });
    let live, draft;
    try { live = prepare(pinned.live); draft = prepare(pinned.draft); }
    catch { throw new AppError(503, 'The exact task views are unavailable.'); }
    const clock = { nowMs: () => Math.floor(performance.now()) };
    return withSignal(request, reply, async signal => {
       const collection = !!(live.view || draft.view);
       const snapshot = service.personalReviewSnapshot(owner, { collection });
       const assertCurrent = () => {
         const current = lifecycle.personalReviewPair(owner, extensionId, liveId, draftId);
         if (current.generation !== pinned.generation || current.selectionPins !== pinned.selectionPins
             || current.draftVersion !== pinned.draftVersion || current.draft.readPin !== pinned.draft.readPin
             || JSON.stringify(service.personalReviewSnapshot(owner, { collection })) !== JSON.stringify(snapshot))
           throw new AppError(409, 'Your tasks or saved task views changed. Retry the comparison.');
       };
       const context = { snapshot, authorize: () => authorize(request), signal, deadline: { clock, expiresAtMs: clock.nowMs() + 1000 } };
       const incomplete = counts => ({ liveId, draftId, truncated: true, rows: [], counts: Object.fromEntries(
         Object.keys(counts).map(key => [key, ['failed', 'unprocessed'].includes(key) ? counts[key] : 0])),
       });
       if (collection) {
          const compared = await comparePersonalReviewCollections({ ...context, assertCurrent }, live, draft);
         if (!compared.definitive) return incomplete(compared.counts);
         const tasks = new Map(snapshot.tasks.map(task => [task.id, task]));
         const side = result => {
           const labels = new Map(result.groups.flatMap(group => group.shown.map(id => [id, group.label])));
           return (id, state) => ({ state, ...(state === 'SHOWN' && { sectionLabel: labels.get(id), reason: result.reasons.get(id) }) });
         };
          const before = side(compared.left), after = side(compared.right);
         const rows = compared.rows.map(row => {
           const { title, projectName } = tasks.get(row.id);
           return { ...row, title, projectName, sectionLabelChanged: row.groupLabelChanged,
             live: before(row.id, row.live), draft: after(row.id, row.draft) };
         });
         signal.throwIfAborted();
         return clock.nowMs() >= context.deadline.expiresAtMs ? incomplete(compared.counts)
           : { liveId, draftId, counts: compared.counts, truncated: false, rows };
       }
       const { pairs, truncated } = await evaluatePersonalReviewPair({ ...context, live, draft });
       assertCurrent();
      authorize(request);
      signal.throwIfAborted();
      const { counts, rows } = compareReviewRows(pairs);
      const labels = side => new Map(side.sections.map(({ id, label }) => [id, label]));
      const liveLabels = labels(live), draftLabels = labels(draft);
      const label = (side, names) => side.state === 'SHOWN' ? { ...side, sectionLabel: names.get(side.sectionId) } : side;
      const presented = rows.map((row, index) => {
        const { title, projectName } = snapshot.tasks[index];
        const left = label(row.live, liveLabels), right = label(row.draft, draftLabels);
        const sectionLabelChanged = left.state === 'SHOWN' && right.state === 'SHOWN'
          && left.sectionId === right.sectionId && left.sectionLabel !== right.sectionLabel;
        return { ...row, live: left, draft: right, sectionLabelChanged, title, projectName };
      });
      return clock.nowMs() >= context.deadline.expiresAtMs ? incomplete(counts)
        : { liveId, draftId, counts, truncated, rows: presented };
    });
  });
  for (const [operation, fields] of Object.entries(operations)) app.post(`/api/extensions/:extensionId/${operation}`, async (request, reply) => {
    const session = authorize(request), input = request.body;
    noQuery(request);
    if (operation !== 'disable') lifecycle.assertWritable(session.userId, request.params.extensionId);
    if (operation === 'restart') closedLegacyIssuance();
    if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).length !== fields.length
        || !fields.every(field => Object.hasOwn(input, field) && (['draftVersion', 'generation'].includes(field)
          ? Number.isSafeInteger(input[field]) && input[field] >= 0
          : (operation === 'activate' && field === 'evidenceId' && input[field] === null)
            || (typeof input[field] === 'string' && /^[A-Za-z0-9-]{1,128}$/.test(input[field])))))
      throw new AppError(400, 'Use only the supported customization fields.');
    if (['activate', 'rollback'].includes(operation) && !effects.availability().available)
      throw new AppError(503, effects.availability().message);
    const result = await withSignal(request, reply, signal => lifecycle[operation](session.userId, { ...input, extensionId: request.params.extensionId }, () => authorize(request), { signal }));
    authorize(request);
    return lifecycleResponse(result);
  });
  for (const operation of ['compile', 'scenarios']) app.post(`/api/extensions/:extensionId/${operation}`, { bodyLimit: 1048576 }, request => {
    const session = authorize(request);
    noQuery(request);
    lifecycle.assertWritable(session.userId, request.params.extensionId, { earlierOnly: true });
    closedLegacyIssuance();
  });
  app.post('/api/projects', (request, reply) => {
    const result = service.createProject(authorize(request).userId, request.body, { authorize: () => authorize(request).userId });
    reply.code(201); return result;
  });
  app.post('/api/authoring/conversations/:id/confirm', { bodyLimit: 2048 }, (request, reply) => {
    noQuery(request); const session = authorize(request);
    const result = ai.confirm(session.userId, request.params.id, request.body, authoringLease(request));
    reply.code(202);
    return lifecycleResponse(result);
  });
  app.get('/api/projects/:id/members', request => {
    noQuery(request); return teamProjects.members(authorize(request).userId, request.params.id);
  });
  app.post('/api/projects/:id/members', request => {
    noQuery(request);
    return teamProjects.addMember(authorize(request).userId, request.params.id, request.body, () => authorize(request).userId);
  });
  app.get('/api/projects/:id/rules', request => {
    noQuery(request); return { ...capability.rulesInUse(authorize(request).userId, request.params.id), ...(preparationAdapter?.tasks && { tasks: true }) };
  });
  app.get('/api/projects/:id/capability', request => {
    noQuery(request); const actor = authorize(request).userId;
    return capability.state(actor, request.params.id, () => authorize(request).userId);
  });
  app.get('/api/projects/:id/authoring', request => {
    noQuery(request);
    return lifecycleResponse(ai.team.read(authorize(request).userId, request.params.id, authoringLease(request)));
  });
  app.post('/api/projects/:id/authoring/turn', { bodyLimit: 49152 }, async (request, reply) => {
    noQuery(request);
    const result = await ai.team.turn(authorize(request).userId, request.params.id, request.body, authoringLease(request));
    reply.code(202);
    return lifecycleResponse(result);
  });
  app.post('/api/projects/:id/authoring/cancel', { bodyLimit: 2048 }, request => {
    noQuery(request);
    return lifecycleResponse(ai.team.cancel(authorize(request).userId, request.params.id, request.body, authoringLease(request)));
  });
  app.post('/api/projects/:id/authoring/confirm', { bodyLimit: 2048 }, async (request, reply) => {
    noQuery(request);
    const actor = authorize(request).userId, lease = authoringLease(request);
    const result = await withSignal(request, reply, signal => ai.team.confirm(actor, request.params.id, request.body, lease, signal));
    return lifecycleResponse(result);
  });
  app.get('/api/projects/:id/capability/revisions', request => {
    const actor = authorize(request).userId;
    return capability.revisions(actor, request.params.id, request.query, () => authorize(request).userId);
  });
  for (const [path, method] of [['revisions', 'source'], ['evidence', 'evidence']]) {
    app.get(`/api/projects/:id/capability/${path}/:recordId`, request => {
      noQuery(request); const actor = authorize(request).userId;
      return capability[method](actor, request.params.id, request.params.recordId, () => authorize(request).userId);
    });
  }
  if (ai.sharedCompletion) {
    const studio = ai.sharedCompletion;
    const context = request => [authorize(request).userId, request.params.target, authoringLease(request)];
    const studioResponse = ([actor, key, lease], snapshot) => {
      const result = { ...snapshot, review: studio.review(actor, key, lease) };
      return lifecycleResponse(key.startsWith('TEAM:')
        ? { ...result, ...ai.team.savedWork(actor, key.slice('TEAM:'.length), lease) } : result);
    };
    const discussion = (request, allowBefore = false) => {
      const { discussion, before } = request.query;
      if (Object.keys(request.query).some(key => key !== 'discussion' && !(allowBefore && key === 'before'))
        || discussion !== undefined && (typeof discussion !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(discussion))
        || before !== undefined && (typeof before !== 'string' || !/^[1-9]\d*$/.test(before)))
        throw new AppError(400, 'Use an exact discussion or history cursor.');
      return discussion;
    };
    app.post('/api/shared-studio/new-personal', request => {
      noQuery(request);
      const { operationId, kind, name } = request.body ?? {};
      const personalReview = kind === 'personal-review';
      const named = Object.hasOwn(request.body ?? {}, 'name');
      if (typeof operationId !== 'string' || !/^[a-zA-Z0-9-]{1,128}$/.test(operationId)
          || kind !== undefined && !personalReview || Object.keys(request.body).length !== (personalReview ? 2 + Number(named) : 1)
          || named && (!personalReview || typeof name !== 'string' || !name.isWellFormed() || name.includes('\0')
            || !name.trim() || Array.from(name.trim()).length > 80))
        throw new AppError(400, 'Use an exact creation operation.');
      const actor = authorize(request).userId;
      const state = transaction(db, () => lifecycle.admit(actor, { extensionId: randomUUID(), operationId, personalReview,
        hash: sharedStudioCreationHash(named ? JSON.stringify([kind, name.trim()]) : personalReview ? `review:${operationId}` : operationId),
        name: personalReview ? name?.trim() ?? 'Weekly review' : UNNAMED }, () => authorize(request)));
      return { extensionId: state.extension.id };
    });
    app.get('/api/shared-studio/:target', request => {
      const args = context(request);
      return studioResponse(args, studio.read(...args, discussion(request)));
    });
    app.get('/api/shared-studio/:target/discussions', request => {
      const args = context(request);
      return lifecycleResponse(studio.discussions(...args, pageQuery(request)));
    });
    app.get('/api/shared-studio/:target/discussions/operations/:operationId', request => {
      noQuery(request);
      const args = context(request);
      const result = studio.recoverDiscussion(...args, request.params.operationId);
      return result.firstSubmission ? lifecycleResponse(result) : studioResponse(args, result);
    });
    app.post('/api/shared-studio/:target/discussions/operations/:operationId', { bodyLimit: 2048 }, request => {
      noQuery(request);
      if (!emptyObject(request.body)) throw new AppError(400, 'Use the original discussion operation.');
      const args = context(request);
      const result = studio.recoverDiscussion(...args, request.params.operationId, true);
      return result.firstSubmission ? lifecycleResponse(result) : studioResponse(args, result);
    });
    app.get('/api/shared-studio/:target/discussions/confirmation', request => {
      const args = context(request), { runId, expectedVersion, offerDigest, rejected } = request.query;
      if (Object.keys(request.query).length !== (rejected === undefined ? 3 : 4) || rejected !== undefined && rejected !== 'true'
        || typeof expectedVersion !== 'string' || !/^[1-9]\d*$/.test(expectedVersion))
        throw new AppError(400, 'Use the original confirmation identity.');
      return studioResponse(args, studio.recoverConfirmation(...args, { runId, expectedVersion: Number(expectedVersion), offerDigest, rejected: rejected === 'true' }));
    });
    app.get('/api/shared-studio/:target/history', request => {
      const [actor, key, lease] = context(request), id = discussion(request, true), before = Number(request.query.before);
      if (!Number.isSafeInteger(before) || before < 1) throw new AppError(400, 'Use an exact history cursor.');
      return lifecycleResponse(studio.older(actor, key, before, lease, id));
    });
    app.post('/api/shared-studio/:target/current-discussion', { bodyLimit: 2048 }, request => {
      if (!request.body || Array.isArray(request.body) || typeof request.body !== 'object' || Object.keys(request.body).length)
        throw new AppError(400, 'Open an exact current discussion.');
      return studio.chooseDiscussion(...context(request), discussion(request));
    });
    app.post('/api/shared-studio/:target/prepare-again', { bodyLimit: 2048 }, async (request, reply) => {
      const args = context(request), [actor, key, lease] = args, id = discussion(request);
      const result = await withSignal(request, reply, signal => studio.prepareAgain(actor, key, request.body, lease, signal, id));
      return studioResponse(args, result);
    });
    app.post('/api/shared-studio/:target/undo-suggestion', { bodyLimit: 2048 }, request => {
      const args = context(request), [actor, key, lease] = args;
      return studioResponse(args, studio.undoSuggestion(actor, key, request.body, lease, discussion(request)));
    });
    app.get('/api/shared-studio/:target/suggestion-preview', async (request, reply) => {
      const [actor, key, lease] = context(request);
      const { discussion: id, runId, version, offerDigest, ...extra } = request.query;
      if (Object.keys(extra).length || typeof version !== 'string' || !/^[1-9]\d*$/.test(version))
        throw new AppError(400, 'Open the exact suggestion to check.');
      return lifecycleResponse(await withSignal(request, reply, signal =>
        studio.suggestionPreview(actor, key, { runId, expectedVersion: Number(version), offerDigest }, lease, signal, id)));
    });
    for (const command of ['apply-suggestion', 'save-suggestion']) app.post(`/api/shared-studio/:target/${command}`, { bodyLimit: 2048 }, async (request, reply) => {
      const args = context(request), [actor, key, lease] = args, id = discussion(request);
      return studioResponse(args, await withSignal(request, reply, signal =>
        studio.applySuggestion(actor, key, request.body, lease, signal, id, command === 'apply-suggestion')));
    });
    app.get('/api/shared-studio/:target/suggestion-operations/:operationId', request => {
      const args = context(request), [actor, key, lease] = args;
      return studioResponse(args, studio.suggestionReceipt(actor, key, request.params.operationId, lease, discussion(request)));
    });
    app.post('/api/shared-studio/:target/suggestion-operations/:operationId', { bodyLimit: 2048 }, request => {
      const args = context(request), [actor, key, lease] = args;
      if (!emptyObject(request.body)) throw new AppError(400, 'Use the original decision.');
      return studioResponse(args, studio.suggestionReceipt(actor, key, request.params.operationId, lease, discussion(request), true));
    });
    for (const command of ['turn', 'confirm', 'cancel', 'approve', 'activate', 'disable', 'recheck']) app.post(`/api/shared-studio/:target/${command}`, async (request, reply) => {
      const args = context(request), [actor, key, lease] = args, id = discussion(request);
      if (['approve', 'activate', 'disable', 'recheck'].includes(command)) {
        if (!request.body || Object.keys(request.body).length !== 1 || typeof request.body.token !== 'string')
          throw new AppError(400, 'Use the exact reviewed draft.');
        if (id !== undefined) studio.read(...args, id);
        await withSignal(request, reply, signal => studio.decide(actor, key, lease, command, request.body.token, signal));
        return studioResponse(args, studio.read(...args, id));
      } else if (command === 'confirm') {
        const result = await withSignal(request, reply, signal => studio.confirm(actor, key, request.body, lease, signal, id));
        try { return studioResponse(args, result); }
        catch (cause) {
          if (cause?.status !== 409) throw cause;
          throw new AppError(503, 'Read the saved confirmation before continuing.');
        }
      }
      const result = await withSignal(request, reply, () => command === 'turn'
        ? studio.turn(actor, key, request.body, lease, { discussionId: id }) : studio.cancel(actor, key, request.body, lease, id));
      return studioResponse(args, result);
    });
  }
  app.post('/api/projects/:id/capability/proposals', { bodyLimit: 16384 }, request => {
    noQuery(request); const actor = authorize(request).userId;
    capability.state(actor, request.params.id, () => authorize(request).userId);
    closedLegacyIssuance();
  });
  app.post('/api/projects/:id/capability/simulations', { bodyLimit: 32768 }, async (request, reply) => {
    noQuery(request); const actor = authorize(request).userId;
    const result = await withSignal(request, reply, signal => capability.simulate(
      actor, request.params.id, request.body, () => authorize(request).userId, { signal }));
    authorize(request); return result;
  });
  app.get('/api/projects/:id/capability/operations/:operationId', request => {
    noQuery(request); const actor = authorize(request).userId;
    return capability.readOperation(actor, request.params.id, request.params.operationId, () => authorize(request).userId);
  });
  for (const [path, method] of [['approvals', 'approve'], ['activations', 'activate'], ['deactivations', 'deactivate'], ['revocations', 'revoke']]) {
    app.post(`/api/projects/:id/capability/${path}`, { bodyLimit: ['deactivations', 'revocations'].includes(path) ? 2048 : 40960 }, async (request, reply) => {
      noQuery(request); const actor = authorize(request).userId;
      const result = await withSignal(request, reply, signal => capability[method](
        actor, request.params.id, request.body, () => authorize(request).userId, { signal }));
      authorize(request); return result;
    });
  }
  app.patch('/api/projects/:id', request => service.renameProject(authorize(request).userId, request.params.id, request.body));
  app.delete('/api/projects/:id', request => {
    noQuery(request); return service.deleteProject(authorize(request).userId, request.params.id, () => authorize(request));
  });
  app.get('/api/projects/:id/tasks', request => service.listTasks(authorize(request).userId, request.params.id));
  app.get('/api/projects/:id/tasks/search', request => service.searchTasks(authorize(request).userId, request.params.id, request.query));
  app.get('/api/tasks/:id', request => service.getTask(authorize(request).userId, request.params.id));
  const reactionHook = request => {
    const hook = request.query.trigger ?? TASK_HOOK;
    if (Object.keys(request.query).some(key => key !== 'trigger') || !TASK_EVENT_HOOKS.includes(hook)) throw new AppError(400, 'Choose a task trigger.');
    return hook;
  };
  const reaction = (actor, id, hook, method) => {
    const { project } = taskAccess(db, actor, id);
    return shared.reaction(actor, id, method === 'reconcile', hook)
      ?? (project.mode === 'TEAM' ? team : effects)[method](actor, id, hook);
  };
  app.get('/api/tasks/:id/reaction', request => reaction(authorize(request).userId, request.params.id, reactionHook(request), 'status'));
  app.post('/api/tasks/:id/reaction/reconcile', request => {
    const session = authorize(request), hook = reactionHook(request);
    if (!request.body || typeof request.body !== 'object' || Array.isArray(request.body) || Object.keys(request.body).length) throw new AppError(400, 'Checking a saved outcome takes no fields.');
    return reaction(session.userId, request.params.id, hook, 'reconcile');
  });
  app.post('/api/tasks', async (request, reply) => {
    const owner = authorize(request).userId;
    const result = await withSignal(request, reply, signal => service.createTask(owner, request.body,
      { operationId: request.headers['x-task-create-id'], signal, authorize: () => authorize(request).userId }));
    authorize(request);
    wakeEffects(); reply.code(201); return result;
  });
  app.get('/api/task-create-operations/:operationId', request => {
    noQuery(request);
    return service.getCreateOperation(authorize(request).userId, request.params.operationId,
      { authorize: () => authorize(request).userId });
  });
  app.patch('/api/tasks/:id', request => service.editTask(authorize(request).userId, request.params.id, request.body));
  app.get('/api/tasks/:id/linked-task-replacement', request => {
    noQuery(request);
    const actor = authorize(request).userId;
    return shared.linkedRecovery.availability(actor, request.params.id, () => authorize(request).userId);
  });
  app.get('/api/tasks/:id/linked-task-replacement/:operationId', request => {
    noQuery(request);
    const actor = authorize(request).userId;
    return shared.linkedRecovery.read(actor, request.params.id, request.params.operationId, () => authorize(request).userId);
  });
  app.post('/api/tasks/:id/linked-task-replacement/:operationId', { bodyLimit: 2048 }, request => {
    noQuery(request);
    if (!emptyObject(request.body)) throw new AppError(400, 'Use the original replacement save.');
    const actor = authorize(request).userId;
    return shared.linkedRecovery.read(actor, request.params.id, request.params.operationId, () => authorize(request).userId, true);
  });
  app.post('/api/tasks/:id/linked-task-replacement', { bodyLimit: 32768 }, async (request, reply) => {
    noQuery(request);
    const actor = authorize(request).userId;
    return withSignal(request, reply, signal => shared.linkedRecovery.create(actor, request.params.id, request.body,
      { signal, authorize: () => authorize(request).userId }));
  });
  app.post('/api/tasks/:id/complete', async (request, reply) => {
    const session = authorize(request);
    if (!request.body || Object.keys(request.body).length) throw new AppError(400, 'Completion takes no fields.');
    const result = await withSignal(request, reply, signal => service.completeTask(session.userId, request.params.id,
      { signal, authorize: () => authorize(request).userId }));
    wakeEffects();
    return result;
  });
  await app.register(staticFiles, { root: staticRoot, index: ['index.html'], dotfiles: 'deny',
    allowedPath(path, root) {
      try {
        const location = relative(realpathSync(root), realpathSync(join(root, path)));
        return location === '' || !isAbsolute(location) && location !== '..' && !location.startsWith('..' + sep);
      } catch { return false; }
    },
  });
  return app;
}
