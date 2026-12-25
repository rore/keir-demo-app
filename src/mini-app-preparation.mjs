import { compareMiniApp, prepareMiniApp } from '@keir/runtime-node/mini-app';
import Ajv from 'ajv';
import { admissionModel, digest, json } from './extension-catalog.mjs';
import { isCompilerDiagnosticCode, sourceLiteralRepair } from './compiler.mjs';
import { canonicalSourceDigest } from './shared-completion-contract.mjs';

export const PREPARED_MINI_APP = 'daymark.prepared-mini-app/1';

export class PreparationError extends Error {
  constructor(code, path) {
    super(code);
    this.code = code;
    this.path = path;
  }
}

// The compiler runs one job at a time and refuses a second one, so callers wait for their turn.
const turns = new WeakMap();
function inTurn(compiler, job) {
  const turn = (turns.get(compiler) ?? Promise.resolve()).then(job);
  turns.set(compiler, turn.catch(() => {}));
  return turn;
}
export const compileInTurn = (compiler, source, options) => inTurn(compiler, () => compiler.compile(source, options));
export const compileBatchInTurn = (compiler, jobs, options) => inTurn(compiler, () => compiler.compileBatch(jobs, options));

const schemas = new Ajv({ ownProperties: true, addUsedSchema: false });
function compileScopedSchema(schema) {
  if (typeof schema !== 'boolean' && (!schema || typeof schema !== 'object' || Array.isArray(schema)))
    throw new PreparationError('INVALID_ISOLATION_DECLARATION', '/cases');
  try { return schemas.compile(schema); }
  catch { throw new PreparationError('INVALID_ISOLATION_DECLARATION', '/cases'); }
  finally { if (typeof schema !== 'boolean') schemas.removeSchema(schema); }
}

export function validateScopedOperations(cases, isolation, entries, { checkExpected = true } = {}) {
  if (!Array.isArray(isolation?.operations)) throw new PreparationError('INVALID_ISOLATION_DECLARATION', '/cases');
  const operations = new Map(isolation.operations.map(operation => [operation?.id, operation]));
  if (operations.size !== isolation.operations.length) throw new PreparationError('INVALID_ISOLATION_DECLARATION', '/cases');
  const publishedHooks = new Set(entries.flatMap(entry => Object.keys(entry?.entrypoints ?? {})));
  const validateInitial = compileScopedSchema(isolation.initial), validators = new Map();
  for (const [index, { initial, actions, expected }] of cases.entries()) {
    if (!validateInitial(initial)) throw new PreparationError('TYPE_MISMATCH', `/cases/${index}/initial`);
    for (const [step, action] of actions.entries()) {
      const path = `/cases/${index}/actions/${step}`;
      const operation = operations.get(action.operation);
      if (!operation) throw new PreparationError('OPERATION_NOT_AVAILABLE', `${path}/operation`);
      if (!validators.has(action.operation)) {
        if (!Array.isArray(operation.entrypoints) || new Set(operation.entrypoints).size !== operation.entrypoints.length
            || operation.entrypoints.some(hook => !publishedHooks.has(hook)))
          throw new PreparationError('INVALID_ISOLATION_DECLARATION', `${path}/operation`);
        validators.set(action.operation, { input: compileScopedSchema(operation.input), observation: compileScopedSchema(operation.observation) });
      }
      const { input, observation } = validators.get(action.operation);
      if (!input(action.args)) throw new PreparationError('TYPE_MISMATCH', `${path}/args${input.errors[0].instancePath}`);
      if (checkExpected && !observation(expected?.[step]?.facts))
        throw new PreparationError('TYPE_MISMATCH', `/cases/${index}/expected/${step}/facts${observation.errors[0].instancePath}`);
    }
  }
}

// The caller parses the Core wire, owns the base/snapshot check and supplies
// current published definitions and the native case validator.
export async function preparePublishedMiniApp(candidate, { compiler, resolveDefinition, validatePlan, check, signal, useHostRegistry }) {
  check(candidate);
  // Freeze the independent expectations before compilation can return anything.
  const cases = candidate.cases.map(scenario => {
    const frozen = json(scenario);
    return { digest: digest(frozen), frozen };
  });
  validatePlan(candidate.programs, cases.map(({ frozen }) => JSON.parse(frozen)));
  const definitions = candidate.programs.map(({ model, entrypoint }, index) => {
    const definition = resolveDefinition(model, entrypoint);
    if (!definition || definition.pins.modelRef.digest !== model || definition.pins.hook !== entrypoint)
      throw new PreparationError('MODEL_NOT_AVAILABLE', `/programs/${index}/model`);
    return definition;
  });
  const artifacts = {};
  for (const [index, { source, entrypoint }] of candidate.programs.entries()) {
    check(candidate);
    const definition = definitions[index];
    const result = await compileInTurn(compiler, Buffer.from(source), { definition, signal,
      ...(useHostRegistry && { resolveTrustedDefinition: pins => resolveDefinition(pins.modelRef.digest, pins.hook) }) });
    check(candidate);
    if (!result.artifact) {
      const diagnostic = result.diagnostics?.[0];
      const code = isCompilerDiagnosticCode(diagnostic?.code) ? diagnostic.code : 'COMPILER_FAILED';
      const location = /^\/source(?:\/[A-Za-z0-9]+)*$/.test(diagnostic?.path) ? diagnostic.path.slice(7) : '';
      const error = new PreparationError(code, `/programs/${index}/source${location}`);
      if (code === 'NOMINAL_MISMATCH' || code === 'TYPE_MISMATCH') {
        try {
          const repair = sourceLiteralRepair(diagnostic, JSON.parse(source), definition);
          if (repair) error.repair = { index, ...repair };
        } catch { /* An unreadable slot cannot be repaired automatically. */ }
      }
      throw error;
    }
    artifacts[entrypoint] = result.artifact;
  }
  const bundle = admitPublishedMiniApp(candidate.programs, artifacts, resolveDefinition, useHostRegistry);
  for (const [index, { digest: caseDigest, frozen }] of cases.entries()) {
    const { expected } = JSON.parse(frozen);
    const identity = { bundleDigest: bundle.bundleDigest, caseDigest };
    const result = compareMiniApp({ ...identity, rows: expected }, {
      ...identity, rows: expected.map(({ step }) => ({ step, state: 'UNKNOWN' })),
    });
    if (result.status !== 'INCONCLUSIVE') throw new PreparationError('CASE_EXPECTATIONS_INVALID', `/cases/${index}/expected`);
  }
  check(candidate);
  return { bundleDigest: bundle.bundleDigest, artifacts, cases };
}

export function admitPublishedMiniApp(programs, artifacts, resolveDefinition, useHostRegistry) {
  const models = {}, hooks = {}, bindings = {};
  if (Object.keys(artifacts).length !== programs.length) throw new PreparationError('ARTIFACT_MISMATCH', '/programs');
  for (const [index, { model, entrypoint, source }] of programs.entries()) {
    const host = resolveDefinition(model, entrypoint);
    const bytes = artifacts[entrypoint];
    if (!host || host.pins.modelRef.digest !== model || host.pins.hook !== entrypoint || !(bytes instanceof Uint8Array))
      throw new PreparationError('ARTIFACT_MISMATCH', `/programs/${index}`);
    const { artifact, boundModel } = admissionModel(bytes, host,
      useHostRegistry ? pins => resolveDefinition(pins.modelRef.digest, pins.hook) : undefined);
    if (artifact.sourceDigest !== canonicalSourceDigest(source))
      throw new PreparationError('ARTIFACT_MISMATCH', `/programs/${index}/source`);
    const artifactDigest = digest(bytes);
    bindings[entrypoint] = { artifact: bytes, host, hook: entrypoint };
    models[entrypoint] = boundModel;
    hooks[entrypoint] = artifactDigest;
  }
  const manifestBytes = Buffer.from(json({ format: 'keir-mini-app/1', hooks }));
  const { bundleDigest } = prepareMiniApp(manifestBytes, artifacts, models);
  return { bundleDigest, manifestBytes, hooks, bindings };
}
