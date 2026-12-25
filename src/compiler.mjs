import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, open, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';

const JAR = 'keir-compiler-java-0.5.0-cli.jar';
const JAR_BYTES = 8_826_669;
const JAR_HASH = '1561dd1cce36c2eb3521442dcedbfd3a0ba4f1781b1e052a079ecdab32366c36';
const IDENTITY = 'keir-compiler-java/0.5.0';
// Core's small launcher calls the compiler above for several sources in one process.
const BATCH = { file: 'keir-compiler-batch-0.1.0.jar', bytes: 2537, hash: 'dc1ce1b7163489c0bcd4a80ae52471069034234ed5ac2a0a13295211719e59b5' };
const SOURCE_LIMIT = 65_536, OUTPUT_LIMIT = 1_048_576, ERROR_LIMIT = 16_384;
// The launcher has the same limits. All three count the framing around the documents.
const BATCH_JOBS = 8_192, BATCH_INPUT = 48 * 1_048_576, BATCH_OUTPUT = 64 * 1_048_576;
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const failures = {
  COMPILER_UNAVAILABLE: [503, 'Source compilation is unavailable. Check the qualified Java and compiler setup.'],
  COMPILER_BUSY: [429, 'Another source compilation is running. Try again when it finishes.'],
  COMPILER_LIMIT: [413, 'Source compilation exceeded its input or output limit.'],
  COMPILER_TIMEOUT: [504, 'Source compilation exceeded its time limit.'],
  COMPILER_CANCELLED: [499, 'Source compilation was cancelled.'],
  COMPILER_FAILED: [500, 'Source compilation could not finish safely.'],
};
const messages = {
  SYNTAX_INVALID: 'The document does not match the required syntax.',
  FIELD_UNKNOWN: 'The document contains an unknown field.',
  PROFILE_UNSUPPORTED: 'The construct is outside the supported contract.',
  PIN_MISMATCH: 'The selected model or environment does not match.',
  DCM_INVALID: 'The domain model is invalid.',
  CAPABILITY_UNKNOWN: 'The capability is not declared.',
  ENTRY_GRANT_DENIED: 'The entrypoint does not grant this call.',
  HOST_BINDING_OVERRIDE: 'A protected parameter cannot be supplied by source.',
  NOMINAL_MISMATCH: 'The nominal types do not match.',
  ENUM_MISMATCH: 'The value does not match the required enum.',
  DATAFLOW_UNAVAILABLE: 'The binding name is unavailable.',
  CEL_POLICY_DENIED: 'The checked expression is outside the allowed contract.',
  BUDGET_EXCEEDED: 'A contract admission limit was exceeded.',
  TYPE_MISMATCH: 'The value does not match the required type.',
};
export const isCompilerDiagnosticCode = code => Object.hasOwn(messages, code);
export const compilerDiagnosticMessage = code => messages[code];
const structural = new Set(('domain id version fingerprint entrypoint name language steps return record args call let cel literal type when onError '
  + 'capabilities parameters types fields consumer kind grants capabilityPolicy format effect input output errors values binding').split(' '));
const sourceCollection = /^\/source(\/steps\/(0|[1-9][0-9]?)\/args|\/return\/record)(?:\/([A-Za-z][A-Za-z0-9_]{0,99})(?:\/(cel|literal|type))?)?$/;
// Keep candidate compiler pointers out of the public diagnostic and persisted state.
const collectionPointers = new WeakMap();

export class CompilerError extends Error {
  constructor(code) {
    const chosen = Object.hasOwn(failures, code) ? code : 'COMPILER_FAILED';
    super(failures[chosen][1]);
    this.name = 'CompilerError';
    this.code = chosen;
    this.status = failures[chosen][0];
  }
}
const failure = code => new CompilerError(code);
const hash = bytes => createHash('sha256').update(bytes).digest('hex');

async function readBounded(path, limit) {
  const file = await open(path, 'r');
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > limit) throw failure('COMPILER_UNAVAILABLE');
    const bytes = Buffer.allocUnsafe(limit + 1);
    let length = 0;
    while (length < bytes.length) {
      const next = await file.read(bytes, length, bytes.length - length, null);
      if (!next.bytesRead) break;
      length += next.bytesRead;
    }
    if (length > limit) throw failure('COMPILER_UNAVAILABLE');
    return bytes.subarray(0, length);
  } finally { await file.close(); }
}

function diagnostics(bytes) {
  try {
    const parsed = JSON.parse(utf8.decode(bytes));
    if (!Array.isArray(parsed) || parsed.length !== 1) throw 0;
    return publicDiagnostics(parsed[0]);
  } catch { throw failure('COMPILER_FAILED'); }
}

function publicDiagnostics(item) {
  try {
    if (!item || Object.keys(item).sort().join() !== 'code,message,path' || typeof item.code !== 'string' || !Object.hasOwn(messages, item.code)
      || typeof item.message !== 'string' || typeof item.path !== 'string') throw 0;
    const [empty, root, ...parts] = item.path.split('/');
    if (empty !== '' || !['source', 'dcm'].includes(root)) throw 0;
    let path = '/' + root;
    for (const part of parts) {
      if (!(structural.has(part) || /^(?:0|[1-9][0-9]?)$/.test(part)) || path.length + part.length + 1 > 256) break;
      path += '/' + part;
    }
    const safe = Object.freeze({ code: item.code, path, message: messages[item.code] });
    const collection = sourceCollection.exec(item.path);
    if (collection?.[3]) collectionPointers.set(safe, collection.slice(3));
    return Object.freeze([safe]);
  } catch { throw failure('COMPILER_FAILED'); }
}

function agentParameterType(model, entrypoint, capability, parameter) {
  const hook = model.entrypoints[entrypoint], call = Object.hasOwn(model.capabilities, capability) && model.capabilities[capability];
  const policy = hook?.capabilityPolicy;
  if (!hook || !call || policy?.allow && !policy.allow.includes(capability) || policy?.deny?.includes(capability)
      || policy?.maxCalls?.[capability] === 0 || call.effect === 'WRITE' && (hook.trigger !== 'EVENT' || hook.effectGrant === 0)) return null;
  const slot = Object.hasOwn(call.parameters, parameter) && call.parameters[parameter];
  return slot?.binding === 'agent' ? slot.type : null;
}

export function sourceLiteralRepair(item, source, definition) {
  if (!['TYPE_MISMATCH', 'NOMINAL_MISMATCH'].includes(item.code)) return null;
  const [name, leaf] = collectionPointers.get(item) ?? [];
  if (!name || leaf && !['type', 'literal'].includes(leaf)) return null;
  const model = JSON.parse(definition.dcmBytes);
  const hook = model.entrypoints[definition.pins.hook];
  const match = /^\/source\/steps\/(\d+)\/args(?:\/|$)/.exec(item.path);
  const index = match && Number(match[1]);
  const call = index === null ? null : source.steps?.[index]?.call;
  const path = index === null ? ['return', 'record', name] : ['steps', index, 'args', name];
  if (index === null && !item.path.startsWith('/source/return/record')) return null;
  const expectedType = index === null && Object.hasOwn(model.types[hook.output]?.fields ?? {}, name)
    ? model.types[hook.output].fields[name] : agentParameterType(model, definition.pins.hook, call, name);
  const value = path.reduce((value, key) => Object.hasOwn(value ?? {}, key) ? value[key] : null, source);
  return expectedType && Object.hasOwn(value ?? {}, 'literal') ? { path, expectedType } : null;
}

function childEnvironment(directory) {
  // Node otherwise copies its coverage directory even into an explicit environment.
  const env = { NODE_V8_COVERAGE: undefined };
  for (const key of ['SystemRoot', 'WINDIR', 'SystemDrive', 'PATH']) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  env.TEMP = directory;
  env.TMP = directory;
  return env;
}

const int = value => { const bytes = Buffer.alloc(4); bytes.writeUInt32BE(value); return bytes; };

function batchInput(models, jobs) {
  const document = bytes => [int(bytes.length), bytes];
  return Buffer.concat([int(models.length), ...models.flatMap(document),
    int(jobs.length), ...jobs.flatMap(({ model, source }) => [int(model), ...document(source)])]);
}

// Every job must have exactly one valid result, in order. Otherwise none of them is used.
function batchResults(bytes, count) {
  let at = 0;
  const read = size => {
    if (at + size > bytes.length) throw failure('COMPILER_FAILED');
    return bytes.subarray(at, at += size);
  };
  const results = Array.from({ length: count }, () => {
    const status = read(4).readUInt32BE(), size = read(4).readUInt32BE();
    if (size > (status === 0 ? OUTPUT_LIMIT : ERROR_LIMIT)) throw failure('COMPILER_LIMIT');
    const result = read(size);
    if (status === 0 && size) return { artifact: Buffer.from(result), diagnostics: Object.freeze([]) };
    if (status === 1) {
      const text = utf8.decode(result), end = text.indexOf('\n');
      return { artifact: null, diagnostics: publicDiagnostics({ code: text.slice(0, end), path: text.slice(end + 1), message: '' }) };
    }
    if (status === 2 && !size) return FAILED_JOB;
    throw failure('COMPILER_FAILED');
  });
  if (read(4).readUInt32BE() !== count || at !== bytes.length) throw failure('COMPILER_FAILED');
  return results;
}
// The compiler gave no usable answer for this one source.
const FAILED_JOB = Object.freeze({ artifact: null, diagnostics: Object.freeze([]) });

function runChild(java, directory, program, outputLimit, finish, signal, launch, timeoutMs, killGraceMs) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = launch(java, ['-Xmx256m', '-XX:-UsePerfData', '-Djava.io.tmpdir=' + directory, '-Duser.home=' + directory,
        ...program],
      { cwd: directory, env: childEnvironment(directory), shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch { reject(failure('COMPILER_UNAVAILABLE')); return; }
    let closed = false, stopped, killTimer;
    const stdout = [], stderr = [];
    let outputBytes = 0, errorBytes = 0;
    function stop(reason) {
      if (closed || stopped) return;
      stopped = reason;
      stdout.length = 0; stderr.length = 0;
      try { child.kill('SIGTERM'); } catch { /* Escalation still targets only this child. */ }
      killTimer = setTimeout(() => {
        if (!closed) { try { child.kill('SIGKILL'); } catch { /* Retain ownership until close. */ } }
      }, killGraceMs);
      killTimer.unref?.();
    }
    const cancel = () => stop(failure('COMPILER_CANCELLED'));
    const timer = setTimeout(() => stop(failure('COMPILER_TIMEOUT')), timeoutMs);
    timer.unref?.();
    signal?.addEventListener('abort', cancel, { once: true });
    child.on('error', error => {
      if (!closed) stop(failure(['ENOENT', 'EACCES', 'ENOTDIR'].includes(error.code) ? 'COMPILER_UNAVAILABLE' : 'COMPILER_FAILED'));
    });
    child.stdout?.on('data', chunk => {
      if (closed || stopped) return;
      outputBytes += chunk.length;
      if (outputBytes > outputLimit) stop(failure('COMPILER_LIMIT'));
      else stdout.push(Buffer.from(chunk));
    });
    child.stderr?.on('data', chunk => {
      if (closed || stopped) return;
      errorBytes += chunk.length;
      if (errorBytes > ERROR_LIMIT) stop(failure('COMPILER_LIMIT'));
      else stderr.push(Buffer.from(chunk));
    });
    child.stdout?.on('error', () => stop(failure('COMPILER_FAILED')));
    child.stderr?.on('error', () => stop(failure('COMPILER_FAILED')));
    child.once('close', code => {
      closed = true;
      clearTimeout(timer); clearTimeout(killTimer);
      signal?.removeEventListener('abort', cancel);
      if (stopped) { reject(stopped); return; }
      try {
        resolve(finish(code, Buffer.concat(stdout, outputBytes), Buffer.concat(stderr, errorBytes)));
      } catch (error) { reject(error instanceof CompilerError ? error : failure('COMPILER_FAILED')); }
    });
    if (!child.stdout || !child.stderr) stop(failure('COMPILER_FAILED'));
    if (signal?.aborted) cancel();
  });
}

function singleResult(code, output, errors) {
  if (code === 0 && output.length && !errors.length) return { artifact: output, diagnostics: Object.freeze([]) };
  if (code === 1 && !output.length && errors.length) return { artifact: null, diagnostics: diagnostics(errors) };
  throw failure('COMPILER_FAILED');
}

async function readPinned(directory, provenance, compiler, file, size, digest) {
  try {
    const metadata = JSON.parse(utf8.decode(await readBounded(join(directory, provenance), SOURCE_LIMIT)));
    if (metadata.compiler !== compiler || metadata.artifact?.file !== file
      || metadata.artifact.bytes !== size || metadata.artifact.sha256 !== 'sha256:' + digest) throw 0;
    const jar = await readBounded(join(directory, file), size);
    if (jar.length !== size || hash(jar) !== digest) throw 0;
    return jar;
  } catch { throw failure('COMPILER_UNAVAILABLE'); }
}

// The second argument contains trusted test seams, never request-controlled configuration.
export function createCompiler({ modelBytes, javaExecutable } = {}, {
  launch = spawn, remove = rm, timeoutMs = 10_000, killGraceMs = 250,
  distributionDirectory = fileURLToPath(new URL('../vendor/', import.meta.url)),
} = {}) {
  const model = modelBytes instanceof Uint8Array && modelBytes.byteLength <= SOURCE_LIMIT ? Buffer.from(modelBytes) : null;
  const java = javaExecutable ?? (process.env.JAVA_HOME ? join(process.env.JAVA_HOME, 'bin', process.platform === 'win32' ? 'java.exe' : 'java') : 'java');
  const configured = typeof java === 'string' && java.length > 0
    && Number.isInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= 10_000
    && Number.isInteger(killGraceMs) && killGraceMs > 0 && killGraceMs <= 250;
  let active = false;

  async function trustedModel(definition, resolveTrustedDefinition) {
    const { definitionForPins } = await import('./extension-catalog.mjs');
    const trusted = (resolveTrustedDefinition ?? definitionForPins)(definition.pins);
    if (definition.definitionId !== trusted.definitionId || !(definition.dcmBytes instanceof Uint8Array)
         || !Buffer.from(definition.dcmBytes).equals(trusted.dcmBytes)
         || trusted.dcmBytes.length > SOURCE_LIMIT || trusted.pins.compiler !== IDENTITY
         || trusted.pins.modelRef.digest !== 'sha256:' + hash(trusted.dcmBytes)) throw 0;
    return Buffer.from(trusted.dcmBytes);
  }

  // Holds the only compiler slot from here until the child has closed and its directory is gone.
  // `expires` is on the performance.now() clock and covers everything the caller did since it was set.
  async function inSlot(signal, expires, prepare) {
    active = true;
    let directory;
    function check() {
      if (signal?.aborted) throw failure('COMPILER_CANCELLED');
      if (performance.now() >= expires) throw failure('COMPILER_TIMEOUT');
    }
    const checked = async work => {
      try { return await work(); } catch (error) { check(); throw error instanceof CompilerError ? error : failure('COMPILER_UNAVAILABLE'); }
    };
    try {
      const { files, program, outputLimit, finish } = await prepare(checked);
      const jar = await checked(() => readPinned(distributionDirectory, 'compiler-provenance.json', IDENTITY, JAR, JAR_BYTES, JAR_HASH));
      check();
      directory = await mkdtemp(join(tmpdir(), 'keir-compile-'));
      for (const [name, bytes] of [['compiler.jar', jar], ...files]) {
        await writeFile(join(directory, name), bytes, { flag: 'wx', mode: 0o600 });
        check();
      }
      return await runChild(java, directory, program(directory), outputLimit, finish, signal, launch, expires - performance.now(), killGraceMs);
    } catch (error) {
      if (error instanceof CompilerError) throw error;
      throw failure('COMPILER_FAILED');
    } finally {
      try {
        if (directory) await remove(directory, { recursive: true, force: true, maxRetries: 2, retryDelay: 25 });
      } catch { throw failure('COMPILER_FAILED'); }
      // Failed cleanup deliberately retains the slot instead of accumulating private jobs.
      active = false;
      if (signal?.aborted) throw failure('COMPILER_CANCELLED');
    }
  }
  function admit(signal) {
    if (signal !== undefined && !(signal instanceof AbortSignal)) throw failure('COMPILER_FAILED');
    if (signal?.aborted) throw failure('COMPILER_CANCELLED');
    if (active) throw failure('COMPILER_BUSY');
  }

  return Object.freeze({
    async compile(sourceBytes, { signal, definition, resolveTrustedDefinition } = {}) {
      const expires = performance.now() + timeoutMs;
      admit(signal);
      if (!configured || (!model?.length && definition === undefined)) throw failure('COMPILER_UNAVAILABLE');
      if (!(sourceBytes instanceof Uint8Array)) return { artifact: null, diagnostics: Object.freeze([Object.freeze({ code: 'SYNTAX_INVALID', path: '/source', message: messages.SYNTAX_INVALID })]) };
      if (sourceBytes.byteLength > SOURCE_LIMIT) throw failure('COMPILER_LIMIT');
      const source = Buffer.from(sourceBytes);
      let requestedDefinition;
      try { requestedDefinition = definition === undefined ? undefined : structuredClone(definition); }
      catch { throw failure('COMPILER_UNAVAILABLE'); }
      return inSlot(signal, expires, async checked => ({
        files: [['source.input', source], ['dcm.json', requestedDefinition === undefined ? model
          : await checked(() => trustedModel(requestedDefinition, resolveTrustedDefinition))]],
        program: directory => ['-jar', join(directory, 'compiler.jar'), join(directory, 'source.input'), join(directory, 'dcm.json')],
        outputLimit: OUTPUT_LIMIT, finish: singleResult,
      }));
    },
    // Compiles each {source, definition} in one process and returns one result for each, in order. A rejected source
    // does not affect the others. An unusable run gives no result at all. `deadline` is on the performance.now() clock.
    async compileBatch(requested, { signal, deadline = Infinity, resolveTrustedDefinition } = {}) {
      const expires = Math.min(performance.now() + timeoutMs, deadline);
      admit(signal);
      if (!configured) throw failure('COMPILER_UNAVAILABLE');
      if (requested.length > BATCH_JOBS) throw failure('COMPILER_LIMIT');
      if (performance.now() >= expires) throw failure('COMPILER_TIMEOUT');
      const results = requested.map(() => FAILED_JOB), definitions = new Map(), jobs = [];
      // The exact size of the input, counted before anything is copied.
      let size = 8;
      const grow = bytes => { if ((size += bytes) > BATCH_INPUT) throw failure('COMPILER_LIMIT'); };
      for (const [at, { source, definition }] of requested.entries()) {
        // Each source keeps its own limit. An oversized one is not compiled.
        if (!(source instanceof Uint8Array) || source.byteLength > SOURCE_LIMIT) continue;
        if (!definitions.has(definition)) {
          const model = definition?.dcmBytes;
          if (!(model instanceof Uint8Array) || model.byteLength > SOURCE_LIMIT) throw failure('COMPILER_UNAVAILABLE');
          grow(4 + model.byteLength);
          definitions.set(definition, definitions.size);
        }
        grow(8 + source.byteLength);
        jobs.push({ at, model: definitions.get(definition), source });
      }
      if (!jobs.length) return results;
      for (const job of jobs) job.source = Buffer.from(job.source);
      const compiled = await inSlot(signal, expires, async checked => {
        const models = await checked(() => Promise.all([...definitions.keys()].map(definition => trustedModel(structuredClone(definition), resolveTrustedDefinition))));
        const input = batchInput(models, jobs);
        return { files: [['batch.jar', await checked(() => readPinned(distributionDirectory, 'compiler-batch-provenance.json', IDENTITY, BATCH.file, BATCH.bytes, BATCH.hash))],
          ['batch.input', input]],
          program: () => ['-cp', ['compiler.jar', 'batch.jar'].join(delimiter), 'dev.keir.compiler.batch.BatchCli', 'batch.input'],
          outputLimit: BATCH_OUTPUT,
          finish(code, output, errors) {
            if (code !== 0 || errors.length) throw failure('COMPILER_FAILED');
            return batchResults(output, jobs.length);
          } };
      });
      for (const [index, { at }] of jobs.entries()) results[at] = compiled[index];
      return results;
    },
  });
}
