import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import Ajv from 'ajv';
import { digest, json } from '../../src/extension-catalog.mjs';
import { PreparationError } from '../../src/mini-app-preparation.mjs';

const record = properties => ({ type: 'object', properties, required: Object.keys(properties), additionalProperties: false });
const lot = { type: 'string', minLength: 1, maxLength: 128, pattern: '\\S' };
const timestamp = { type: 'string', pattern: '^(?!0000)\\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\d\\.\\d{3}Z$' };
const observations = record({ lot, native: { enum: ['RECEIVED', 'MARKED', 'RELEASED', 'ABSENT'] },
  result: { enum: ['CONFIRMED', 'NOT_DISPATCHED', 'NONE', 'DENIED', 'ALLOWED', 'UNAVAILABLE', 'NO_POLICY'] },
  policyRead: { enum: ['NOT_READ', 'RESTRICTED', 'CLEAR'] } });
const isolation = { initial: record({}), operations: [
  { id: 'lots.receive', description: 'Receive a new lot, recording its labels and the UTC receipt time.',
    entrypoints: ['LotReceived'], input: record({ lot, receivedAt: timestamp, labels: { type: 'array', items: { type: 'string' }, maxItems: 16 } }), observation: observations },
  { id: 'lots.release', description: 'Attempt to release the named lot against its current policy.',
    entrypoints: ['BeforeLotRelease'], input: record({ lot }), observation: observations },
] };
const caseFacts = {
  start: 'Each case starts with no lots. A lot can be received once.',
  programs: 'Only the programs in this proposal run.',
  native: 'The state of the lot after the action. ABSENT means the lot was never received.',
  result: 'For lots.receive: CONFIRMED when the lot was marked, NOT_DISPATCHED when the program ran without marking it, NONE when the mark was rejected, NO_POLICY without a LotReceived program. For lots.release: ALLOWED or DENIED from the program, NO_POLICY without a BeforeLotRelease program, UNAVAILABLE when the lot is absent or already released and no program ran.',
  policyRead: 'NOT_READ unless policy.get ran during the action. Then RESTRICTED or CLEAR.',
  failures: 'A valid mark is always confirmed, so a failed or uncertain mark is an unverified limit.',
};
const exampleWords = {
  operations: { 'lots.receive': 'Receive a lot', 'lots.release': 'Release a lot' },
  fields: { lot: 'lot number', labels: 'labels', receivedAt: 'received', native: 'the lot is', result: 'result', policyRead: 'policy' },
  values: { native: { RECEIVED: 'in stock', MARKED: 'marked', RELEASED: 'released', ABSENT: 'not in stock' } },
};
const ajv = new Ajv(), initialValid = ajv.compile(isolation.initial), factsValid = ajv.compile(observations);
const validArgs = new Map(isolation.operations.map(operation => [operation.id, ajv.compile(operation.input)]));
const compilerJar = fileURLToPath(new URL('../../vendor/keir-compiler-java-0.5.0-cli.jar', import.meta.url));
const runtimeDigest = 'sha256:7cbc9bb2eddcbf760ce5ab7a2bd714f1e7d3fd9ba7cdb641ca3c103fd9b0fee5';

const javaExecutable = () => process.env.KEIR_JAVA_BIN ?? 'java';
const execute = promisify(execFile);

// The browser journey observes many cases on the same host. Compile its pinned
// fixture once, but give each case its own process, input and bundle.
export async function compileJvmLotHost({ directory, runtimeJar, java = javaExecutable() }) {
  const classes = await mkdtemp(join(tmpdir(), 'keir-lot-classes-'));
  const clean = () => rm(classes, { recursive: true, force: true, maxRetries: 2, retryDelay: 25 });
  try {
    const host = jvmLotHost({ directory, runtimeJar, java, classes });
    const javac = join(dirname(java), process.platform === 'win32' ? 'javac.exe' : 'javac');
    await execute(javac, ['-proc:none', '-cp', [runtimeJar, compilerJar].join(delimiter),
      '-d', classes, join(directory, 'LotVerification.java')], { timeout: 12000, maxBuffer: 65536, windowsHide: true });
    return Object.assign(host, { [Symbol.asyncDispose]: clean });
  } catch (error) {
    await clean();
    throw error;
  }
}

export function jvmLotHost({ directory, runtimeJar, java = javaExecutable(), mode = 'normal', classes }) {
  if (digest(readFileSync(runtimeJar)) !== runtimeDigest) throw new Error('Expected the packaged Keir Java runtime 0.5.1.');
  const definitions = ['receive', 'release'].map(name => {
    const dcm = JSON.parse(readFileSync(join(directory, `${name}-dcm.json`)));
    const dcmBytes = Buffer.from(json(dcm)), modelDigest = digest(dcmBytes);
    const [hook] = Object.keys(dcm.entrypoints);
    const definitionId = `example.jvm-lot.${name}`;
    return { definitionId, dcmBytes, pins: { definitionId, hook, compiler: 'keir-compiler-java/0.5.0', modelDigest,
      modelRef: { digest: modelDigest, domainId: dcm.domain.id, domainVersion: dcm.domain.version } } };
  });
  const entries = definitions.map(({ dcmBytes, pins }) => {
    const { format, domain, types, entrypoints, capabilities } = JSON.parse(dcmBytes);
    return { model: pins.modelRef, format, domain, types, entrypoints, capabilities };
  });
  const snapshot = digest(json(entries)).slice(7), semantics = JSON.parse(readFileSync(join(directory, 'semantics.json')));
  const classpath = [runtimeJar, compilerJar, ...(classes ? [classes] : [])].join(delimiter);
  const program = classes ? 'LotVerification' : join(directory, 'LotVerification.java');
  const validateActions = (initial, actions, path) => {
    if (!initialValid(initial) || !Array.isArray(actions) || !actions.length || actions.length > 64)
      throw new PreparationError('INVALID_CASE', path);
    const received = new Set(), ids = new Set();
    for (const [index, action] of actions.entries()) {
      const { id, operation, args } = action;
      if (typeof id !== 'string' || !/^[A-Za-z][A-Za-z0-9.]{0,99}$/.test(id) || ids.has(id) || !validArgs.get(operation)?.(args))
        throw new PreparationError('OPERATION_ARGUMENTS_INVALID', `${path}/actions/${index}`);
      ids.add(id);
      if (operation === 'lots.receive') {
        const time = new Date(args.receivedAt);
        if (received.has(args.lot) || !Number.isFinite(+time) || time.toISOString() !== args.receivedAt)
          throw new PreparationError('OPERATION_ARGUMENTS_INVALID', `${path}/actions/${index}/args`);
        received.add(args.lot);
      }
    }
  };
  return {
    id: 'example.jvm-lot.1',
    discover: () => ({ snapshot, status: 'COMPLETE', entries }),
    isolation: () => isolation,
    semantics: () => semantics,
    caseFacts: () => caseFacts,
    exampleWords: () => exampleWords,
    resolveDefinition: ({ model, entrypoint }) =>
      definitions.find(({ pins }) => pins.modelDigest === model && pins.hook === entrypoint),
    validatePlan({ programs, cases }) {
      if (!programs.length || programs.some(({ entrypoint }) => !definitions.some(({ pins }) => pins.hook === entrypoint)))
        throw new PreparationError('CASE_COVERAGE_UNAVAILABLE', '/programs');
      const covered = new Set();
      for (const [index, scenario] of cases.entries()) {
        const path = `/cases/${index}`;
        validateActions(scenario.initial, scenario.actions, path);
        if (!scenario.expected.every(({ facts }) => factsValid(facts))) throw new PreparationError('INVALID_CASE', `${path}/expected`);
        for (const action of scenario.actions) covered.add(action.operation);
      }
      if (programs.some(({ entrypoint }) => !isolation.operations.some(op => covered.has(op.id) && op.entrypoints.includes(entrypoint))))
        throw new PreparationError('CASE_COVERAGE_UNAVAILABLE', '/cases');
    },
    async observeCase({ actor, initial, actions, caseDigest, manifestBytes, artifacts, signal }) {
      validateActions(initial, actions, '/cases');
      const input = json({ caseDigest, initial, actions });
      if (Buffer.byteLength(input) > 32000) throw new PreparationError('CANDIDATE_TOO_LARGE', '/cases');
      const bundle = await mkdtemp(join(tmpdir(), 'keir-lot-check-'));
      try {
        await writeFile(join(bundle, 'manifest.json'), manifestBytes);
        for (const hook of ['LotReceived', 'BeforeLotRelease']) {
          if (artifacts[hook]) await writeFile(join(bundle, `${hook}.json`), artifacts[hook]);
        }
        return await new Promise((resolve, reject) => {
          const child = execFile(java, ['-cp', classpath, program, directory, bundle, actor, mode],
          { signal, timeout: 12000, maxBuffer: 65536, windowsHide: true }, (error, stdout) => {
            if (error) { reject(error); return; }
            try { resolve(JSON.parse(stdout)); } catch (cause) { reject(cause); }
          });
          child.stdin.on('error', () => { /* The child exit settles the check before bundle cleanup. */ });
          child.stdin.end(input);
        });
      } finally { await rm(bundle, { recursive: true, force: true, maxRetries: 2, retryDelay: 25 }); }
    },
  };
}
