import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { access, cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { CompilerError, createCompiler } from '../src/compiler.mjs';
import { loadHost, authoringDefinition, TASK_HOOK } from '../src/extension-catalog.mjs';
import { daymarkFeasibilityCatalog, daymarkPublishedDefinition } from '../src/feasibility-catalog.mjs';
import { compileBatchInTurn, compileInTurn } from '../src/mini-app-preparation.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const model = readFileSync(join(root, 'extensions/task-effect/current/dcm.json'));
const vendor = join(root, 'vendor');
const jarName = 'keir-compiler-java-0.5.0-cli.jar';
const jarDigest = '1561dd1cce36c2eb3521442dcedbfd3a0ba4f1781b1e052a079ecdab32366c36';
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const source = Buffer.from(JSON.stringify({
  language: 'keir/2', domain: { ...JSON.parse(model).domain, fingerprint: 'sha256:' + sha(model) },
  entrypoint: TASK_HOOK, name: 'daymark-title-probe',
  steps: [
    { id: 'eligibleProject', let: { literal: 'project1', type: 'ProjectId' } },
    { id: 'source', call: 'tasks.get', args: { taskId: { cel: 'input.taskId' } } },
    { id: 'eligible', let: { cel: 'source.status == "COMPLETED" && source.projectId == eligibleProject' } },
    { id: 'created', call: 'tasks.create', when: 'eligible', args: {
      projectId: { cel: 'eligibleProject' }, title: { cel: 'source.title + " – follow-up"' },
    } },
  ],
  return: { record: { status: { cel: 'eligible ? "CREATED" : "NO_OP"' } } },
}));
const isError = (code, status) => error => error instanceof CompilerError && error.code === code && error.status === status;
const unavailable = isError('COMPILER_UNAVAILABLE', 503);
const limit = isError('COMPILER_LIMIT', 413);
const failed = isError('COMPILER_FAILED', 500);
const okScript = "process.stdout.end(Buffer.from('raw artifact bytes'));";

async function temporary(t) {
  const directory = await mkdtemp(join(tmpdir(), 'keir-compiler-test-'));
  t.after(async () => {
    assert.ok(resolve(directory).startsWith(resolve(tmpdir()) + '/'.replace('/', process.platform === 'win32' ? '\\' : '/')));
    await rm(directory, { recursive: true, force: true, maxRetries: 2, retryDelay: 25 });
  });
  return directory;
}

function fixture(t, script = okScript, { holdClose = false, ignoreTerm = false } = {}) {
  const calls = [];
  let started, exited;
  const onStart = new Promise(resolve => { started = resolve; });
  const onHeldClose = new Promise(resolve => { exited = resolve; });
  const launch = (java, args, options) => {
    const selected = Array.isArray(script) ? script[Math.min(calls.length, script.length - 1)] : script;
    const child = spawn(process.execPath, ['-e', selected], options);
    const call = { child, java, args, options, signals: [], release: () => {} };
    calls.push(call);
    const kill = child.kill.bind(child);
    child.kill = signal => {
      call.signals.push(signal);
      return ignoreTerm && signal === 'SIGTERM' ? true : kill(signal);
    };
    if (holdClose && calls.length === 1) {
      const emit = child.emit.bind(child);
      child.emit = (name, ...values) => {
        if (name === 'close') { call.release = () => emit(name, ...values); exited(); return true; }
        return emit(name, ...values);
      };
    }
    queueMicrotask(started);
    return child;
  };
  t.after(() => { for (const call of calls) { if (call.child.exitCode === null && call.child.signalCode === null) call.child.kill('SIGKILL'); call.release(); } });
  return { calls, launch, onStart, onHeldClose };
}

async function cleaned(call) {
  await assert.rejects(access(call.options.cwd), { code: 'ENOENT' });
  assert.throws(() => process.kill(call.child.pid, 0), { code: 'ESRCH' });
}

test('distribution is the pinned independent compiler and notice metadata resolves', async () => {
  const info = JSON.parse(await readFile(join(vendor, 'compiler-provenance.json')));
  assert.equal(sha(await readFile(join(vendor, jarName))), info.artifact.sha256.slice(7));
  assert.equal(info.artifact.file, jarName);
  assert.equal(info.artifact.sha256, 'sha256:' + jarDigest);
  assert.equal(info.artifact.bytes, 8_826_669);
  assert.equal(info.compiler, 'keir-compiler-java/0.5.0');
  assert.equal(info.status, 'verified-candidate');
  assert.equal(info.release, null);
  assert.equal(info.source.revision, 'b9782d1cb7dd7106d44878f7199cbd4774e91510');
  assert.deepEqual(info.distribution, { file: 'keir-compiler-cli-0.5.0.zip',
    sha256: 'sha256:ec36271caaa55714257601c2f8bc7aa19f2ced76858f02b15021dacd3a138e76' });
  const notices = await readFile(join(vendor, info.notices), 'utf8');
  assert.equal((notices.match(/ sha256:[a-f0-9]{64}/g) ?? []).length, 19);
  assert.match(await readFile(join(vendor, 'compiler-0.5.0-notices/LICENSE'), 'utf8'), /Apache License/);
  assert.match(await readFile(join(vendor, 'compiler-0.5.0-notices/third-party/protobuf-java-4.35.1-LICENSE'), 'utf8'), /Redistribution/);
});

test('safe direct argv, immutable byte snapshots and minimal JVM environment', async t => {
  const f = fixture(t, "if (process.env.NODE_V8_COVERAGE || process.env.COMPILER_TEST_CREDENTIAL) throw Error('unexpected environment'); " + okScript);
  const bytes = Buffer.from('submitted bytes');
  const hostModel = Buffer.from(model);
  const prior = process.env.COMPILER_TEST_CREDENTIAL;
  process.env.COMPILER_TEST_CREDENTIAL = 'secret';
  t.after(() => { if (prior === undefined) delete process.env.COMPILER_TEST_CREDENTIAL; else process.env.COMPILER_TEST_CREDENTIAL = prior; });
  const compiler = createCompiler({ modelBytes: hostModel, javaExecutable: 'operator path with spaces;&' }, { launch: f.launch });
  hostModel.fill(0);
  const pending = compiler.compile(bytes);
  bytes.fill(0);
  await f.onStart;
  const call = f.calls[0];
  assert.equal(call.java, 'operator path with spaces;&');
  assert.equal(call.options.shell, false);
  assert.equal(call.options.windowsHide, true);
  assert.equal(call.args[0], '-Xmx256m');
  assert.equal(call.args[1], '-XX:-UsePerfData');
  assert.equal(call.args.length, 8);
  assert.equal(sha(await readFile(call.args[5])), jarDigest);
  assert.deepEqual(await readFile(call.args[6]), Buffer.from('submitted bytes'));
  assert.deepEqual(await readFile(call.args[7]), model);
  assert.deepEqual(Object.keys(call.options.env).filter(key => call.options.env[key] !== undefined && !['PATH', 'SystemRoot', 'WINDIR', 'SystemDrive', 'TEMP', 'TMP'].includes(key)), []);
  assert.equal(call.options.env.NODE_V8_COVERAGE, undefined);
  assert.equal(call.options.env.TEMP, call.options.cwd);
  assert.equal(call.options.env.COMPILER_TEST_CREDENTIAL, undefined);
  const result = await pending;
  assert.deepEqual(result, { artifact: Buffer.from('raw artifact bytes'), diagnostics: [] });
  await cleaned(call);
});

test('one slot is held across exit until close and cleanup, then recovers', async t => {
  const f = fixture(t, okScript, { holdClose: true });
  const compiler = createCompiler({ modelBytes: model }, { launch: f.launch });
  let settled = false;
  const pending = compiler.compile(source).finally(() => { settled = true; });
  await f.onHeldClose;
  assert.equal(settled, false);
  await access(f.calls[0].options.cwd);
  await assert.rejects(compiler.compile(source), isError('COMPILER_BUSY', 429));
  assert.equal(f.calls.length, 1);
  f.calls[0].release();
  await pending;
  await cleaned(f.calls[0]);
  await compiler.compile(source);
  await cleaned(f.calls[1]);
});

test('source ceiling is inclusive and rejects overflow before child launch', async t => {
  const f = fixture(t);
  const compiler = createCompiler({ modelBytes: model }, { launch: f.launch });
  await assert.rejects(compiler.compile(Buffer.alloc(65_537)), limit);
  assert.equal(f.calls.length, 0);
  const result = await compiler.compile(Buffer.alloc(65_536, 32));
  assert.ok(Buffer.isBuffer(result.artifact));
  assert.equal(f.calls.length, 1);
  const invalid = await compiler.compile('not bytes');
  assert.equal(invalid.artifact, null);
  assert.equal(invalid.diagnostics[0].code, 'SYNTAX_INVALID');
  assert.equal(f.calls.length, 1);
});

test('stdout limit is inclusive and overflow is a whole-tool failure', async t => {
  const exact = fixture(t, 'process.stdout.end(Buffer.alloc(1048576, 65));');
  assert.equal((await createCompiler({ modelBytes: model }, { launch: exact.launch }).compile(source)).artifact.length, 1_048_576);
  await cleaned(exact.calls[0]);
  const over = fixture(t, 'process.stdout.end(Buffer.alloc(1048577, 65));');
  await assert.rejects(createCompiler({ modelBytes: model }, { launch: over.launch }).compile(source), limit);
  await cleaned(over.calls[0]);
});

test('stderr overflow defeats even previously emitted successful output', async t => {
  const f = fixture(t, "process.stdout.write('artifact'); process.stderr.end(Buffer.alloc(20098, 65));");
  await assert.rejects(createCompiler({ modelBytes: model }, { launch: f.launch }).compile(source), limit);
  await cleaned(f.calls[0]);
});

test('stderr diagnostic ceiling is inclusive and one extra byte rejects the entire output', async t => {
  const make = size => {
    const item = [{ code: 'TYPE_MISMATCH', path: '/source', message: '' }];
    item[0].message = 'x'.repeat(size - Buffer.byteLength(JSON.stringify(item)));
    const bytes = JSON.stringify(item);
    assert.equal(Buffer.byteLength(bytes), size);
    return `process.stderr.end(${JSON.stringify(bytes)}); process.exitCode=1;`;
  };
  const exact = fixture(t, make(16_384));
  const accepted = await createCompiler({ modelBytes: model }, { launch: exact.launch }).compile(source);
  assert.equal(accepted.artifact, null);
  assert.equal(accepted.diagnostics[0].message, 'The value does not match the required type.');
  const over = fixture(t, make(16_385));
  await assert.rejects(createCompiler({ modelBytes: model }, { launch: over.launch }).compile(source), limit);
  await cleaned(over.calls[0]);
});

test('native rejection is safe data with only validated structural locations', async t => {
  const native = [{ code: 'FIELD_UNKNOWN', path: '/source/steps/0/args/SECRET_VALUE', message: 'SECRET filesystem path and source snippet' }];
  const f = fixture(t, `process.stderr.end(${JSON.stringify(JSON.stringify(native))}); process.exitCode=1;`);
  const result = await createCompiler({ modelBytes: model }, { launch: f.launch }).compile(source);
  assert.equal(result.artifact, null);
  assert.deepEqual(result.diagnostics, [{ code: 'FIELD_UNKNOWN', path: '/source/steps/0/args', message: 'The document contains an unknown field.' }]);
  assert.equal(JSON.stringify(result).includes('SECRET'), false);
  assert.equal(Object.isFrozen(result.diagnostics[0]), true);
  await cleaned(f.calls[0]);
});

test('empty, malformed, unknown and nonzero process responses fail safely', async t => {
  for (const script of [
    '', "process.stderr.end('private exception'); process.exitCode=1;",
    "process.stdout.end('prefix'); process.exitCode=1;",
    "process.stdout.end('artifact'); process.stderr.end('warning');",
    `process.stderr.end(${JSON.stringify(JSON.stringify([{ code: 'UNKNOWN', path: '/source', message: 'x' }]))}); process.exitCode=1;`,
    `process.stderr.end(${JSON.stringify(JSON.stringify([{ code: 'TYPE_MISMATCH', path: 'C:/private', message: 'x' }]))}); process.exitCode=1;`,
    `process.stderr.end(${JSON.stringify(JSON.stringify([{ code: ['TYPE_MISMATCH'], path: '/source', message: 'x' }]))}); process.exitCode=1;`,
    "process.stderr.end(Buffer.from([255])); process.exitCode=1;",
    `process.stderr.end(${JSON.stringify('\uFEFF' + JSON.stringify([{ code: 'TYPE_MISMATCH', path: '/source', message: 'x' }]))}); process.exitCode=1;`,
    "process.stderr.end('[]'); process.exitCode=2;",
  ]) {
    const f = fixture(t, script);
    await assert.rejects(createCompiler({ modelBytes: model }, { launch: f.launch }).compile(source), error => failed(error) && !error.message.includes('private'));
    await cleaned(f.calls[0]);
  }
});

test('pre-cancellation and malformed signals never start a child', async t => {
  const f = fixture(t);
  const compiler = createCompiler({ modelBytes: model }, { launch: f.launch });
  const signal = AbortSignal.abort();
  await assert.rejects(compiler.compile(source, { signal }), isError('COMPILER_CANCELLED', 499));
  await assert.rejects(compiler.compile(source, { signal: {} }), failed);
  assert.equal(f.calls.length, 0);
});

test('cancellation kills only its child and holds the slot until close', async t => {
  const f = fixture(t, ['setInterval(()=>{},10000);', okScript], { holdClose: true });
  const compiler = createCompiler({ modelBytes: model }, { launch: f.launch });
  const abort = new AbortController();
  const pending = compiler.compile(source, { signal: abort.signal });
  const rejected = assert.rejects(pending, isError('COMPILER_CANCELLED', 499));
  await f.onStart;
  abort.abort();
  await f.onHeldClose;
  await assert.rejects(compiler.compile(source), isError('COMPILER_BUSY', 429));
  await access(f.calls[0].options.cwd);
  f.calls[0].release();
  await rejected;
  await cleaned(f.calls[0]);
  await compiler.compile(source);
  await cleaned(f.calls[1]);
});

test('deadline escalates an unresponsive owned child and reaps before returning', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture(t, ['setInterval(()=>{},10000);', okScript], { ignoreTerm: true });
  const compiler = createCompiler({ modelBytes: model }, { launch: f.launch, killGraceMs: 25 });
  const pending = compiler.compile(source);
  const rejected = assert.rejects(pending, isError('COMPILER_TIMEOUT', 504));
  await f.onStart;
  t.mock.timers.tick(10_001);
  assert.deepEqual(f.calls[0].signals, ['SIGTERM']);
  t.mock.timers.tick(25);
  await rejected;
  assert.deepEqual(f.calls[0].signals, ['SIGTERM', 'SIGKILL']);
  await cleaned(f.calls[0]);
  t.mock.timers.reset();
  await compiler.compile(source);
  await cleaned(f.calls[1]);
});

test('cancellation observed during close/cleanup cannot return an artifact', async t => {
  const f = fixture(t);
  const abort = new AbortController();
  const launch = (...args) => {
    const child = f.launch(...args);
    child.once('close', () => queueMicrotask(() => abort.abort()));
    return child;
  };
  await assert.rejects(createCompiler({ modelBytes: model }, { launch }).compile(source, { signal: abort.signal }), isError('COMPILER_CANCELLED', 499));
  await cleaned(f.calls[0]);
});

test('synchronous launch failure cleans up and recovers without waiting for an absent child', async t => {
  const f = fixture(t);
  let count = 0, directory;
  const launch = (...args) => {
    if (count++ === 0) { directory = args[2].cwd; throw new Error('private launch failure'); }
    return f.launch(...args);
  };
  const compiler = createCompiler({ modelBytes: model }, { launch });
  await assert.rejects(compiler.compile(source), unavailable);
  await assert.rejects(access(directory), { code: 'ENOENT' });
  await compiler.compile(source);
  await cleaned(f.calls[0]);
});

test('late events after close cannot change a result or poison the next slot', async t => {
  const f = fixture(t);
  const compiler = createCompiler({ modelBytes: model }, { launch: f.launch });
  const first = await compiler.compile(source);
  f.calls[0].child.emit('error', new Error('private late exception'));
  f.calls[0].child.emit('close', 1);
  f.calls[0].child.stderr.emit('data', Buffer.alloc(20_000));
  assert.deepEqual(first.artifact, Buffer.from('raw artifact bytes'));
  await compiler.compile(source);
  await cleaned(f.calls[1]);
});

test('missing Java is compile-only unavailability and leaves no occupied slot', async t => {
  const directory = await temporary(t);
  const compiler = createCompiler({ modelBytes: model, javaExecutable: join(directory, 'missing-java') });
  await assert.rejects(compiler.compile(source), unavailable);
  await assert.rejects(compiler.compile(source), unavailable);
});

test('bad or missing distribution pins never execute and recover after repair', async t => {
  const directory = await temporary(t);
  const f = fixture(t);
  const compiler = createCompiler({ modelBytes: model }, { launch: f.launch, distributionDirectory: directory });
  await assert.rejects(compiler.compile(source), unavailable);
  for (const name of [jarName, 'compiler-provenance.json']) await cp(join(vendor, name), join(directory, name));
  const info = JSON.parse(await readFile(join(directory, 'compiler-provenance.json')));
  info.artifact.sha256 = 'sha256:' + '0'.repeat(64);
  await writeFile(join(directory, 'compiler-provenance.json'), JSON.stringify(info));
  await assert.rejects(compiler.compile(source), unavailable);
  await cp(join(vendor, 'compiler-provenance.json'), join(directory, 'compiler-provenance.json'));
  const altered = await readFile(join(directory, jarName)); altered[0] ^= 1;
  await writeFile(join(directory, jarName), altered);
  await assert.rejects(compiler.compile(source), unavailable);
  assert.equal(f.calls.length, 0);
  await cp(join(vendor, jarName), join(directory, jarName));
  await compiler.compile(source);
  await cleaned(f.calls[0]);
});

test('trusted test budgets cannot widen production ceilings or use a missing model', async () => {
  await assert.rejects(createCompiler({ modelBytes: model }, { timeoutMs: 10_001 }).compile(source), unavailable);
  await assert.rejects(createCompiler({ modelBytes: model }, { killGraceMs: 251 }).compile(source), unavailable);
  await assert.rejects(createCompiler().compile(source), unavailable);
});

test('explicit trusted definition retains the same compiler slot and exact model bytes', async t => {
  const f = fixture(t, okScript, { holdClose: true });
  const compiler = createCompiler({}, { launch: f.launch });
  const definition = authoringDefinition(TASK_HOOK, 'sha256:' + sha(model));
  const pending = compiler.compile(source, { definition });
  definition.dcmBytes.fill(0);
  definition.pins.modelDigest = 'changed';
  await f.onHeldClose;
  await assert.rejects(compiler.compile(source, { definition: loadHost(TASK_HOOK) }), isError('COMPILER_BUSY', 429));
  assert.deepEqual(await readFile(f.calls[0].args[7]), model);
  assert.equal(f.calls[0].args.length, 8);
  f.calls[0].release();
  await pending;
  await cleaned(f.calls[0]);
});

test('untrusted definition/profile/model is rejected without launching a compiler', async t => {
  const f = fixture(t), compiler = createCompiler({}, { launch: f.launch }), definition = loadHost();
  for (const changed of [
    { ...definition, definitionId: 'customer-definition' },
    { ...definition, pins: { ...definition.pins, profile: 'keir-effect/3' } },
    { ...definition, pins: { ...definition.pins, hook: 'TaskRead' } },
    { ...definition, pins: { ...definition.pins, modelRef: { ...definition.pins.modelRef, format: 'keir-dcm/1' } } },
    { ...definition, dcmBytes: Buffer.from('{}') },
    { ...definition, pins: { ...definition.pins, consumer: { id: 'customer-consumer', version: '1', kind: 'EVENT_REPORT' } } },
  ]) await assert.rejects(compiler.compile(source, { definition: changed }), unavailable);
  assert.equal(f.calls.length, 0);
});

const java = process.env.KEIR_JAVA_BIN ?? (process.env.JAVA_HOME ? join(process.env.JAVA_HOME, 'bin', process.platform === 'win32' ? 'java.exe' : 'java') : 'java');
const checked = spawnSync(java, ['-version'], { encoding: 'utf8', timeout: 5000, windowsHide: true });
const qualifiedJava = checked.status === 0 && /version "(?:2[1-9]|[3-9][0-9])\./.test(checked.stderr ?? '');

test('actual pinned compiler works from a standalone directory and preserves raw/canonical identity distinction', { skip: !qualifiedJava && !process.env.CI }, async t => {
  assert.ok(qualifiedJava, 'Qualified Java 21 is required for compiler qualification in CI.');
  const directory = await temporary(t);
  await cp(join(root, 'src/compiler.mjs'), join(directory, 'src/compiler.mjs'));
  for (const name of [jarName, 'compiler-provenance.json']) await cp(join(vendor, name), join(directory, 'vendor', name));
  const imported = await import(pathToFileURL(join(directory, 'src/compiler.mjs')));
  const compiler = imported.createCompiler({ modelBytes: model, javaExecutable: java });
  // Keep the original golden oracle on its exact old compiler/model/source. Never relabel its bytes.
  const oldJar = await readFile(join(vendor, 'keir-compiler-java-0.4.0-cli.jar'));
  assert.equal(sha(oldJar), 'd008f1ac152888e504f2753359caa98ba20af55d44d765edba60157858c9b413');
  await writeFile(join(directory, 'old.jar'), oldJar);
  await writeFile(join(directory, 'old.source'), source);
  await writeFile(join(directory, 'old.dcm'), model);
  const old = spawnSync(java, ['-Xmx256m', '-XX:-UsePerfData', '-Djava.io.tmpdir=' + directory, '-Duser.home=' + directory,
    '-jar', join(directory, 'old.jar'), join(directory, 'old.source'), join(directory, 'old.dcm')], {
    cwd: directory, shell: false, windowsHide: true, timeout: 10_000, killSignal: 'SIGKILL', maxBuffer: 1_048_576,
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: directory, TMP: directory, NODE_V8_COVERAGE: undefined },
  });
  assert.equal(old.status, 0); assert.equal(old.stderr.length, 0);
  assert.equal(sha(old.stdout), 'c0a3997154cc164fb9fa855207f013a601b5a46211cf9c474c065cf259ced71e');
  const first = await compiler.compile(source);
  assert.deepEqual(first.diagnostics, []);
  assert.ok(first.artifact instanceof Uint8Array);
  const artifact = JSON.parse(first.artifact);
  assert.equal(artifact.format, 'keir-artifact/4');
  assert.equal(artifact.compiler, 'keir-compiler-java/0.5.0');
  assert.deepEqual(artifact, { ...JSON.parse(old.stdout), format: 'keir-artifact/4', compiler: 'keir-compiler-java/0.5.0' });
  assert.equal(Object.hasOwn(artifact, 'profile'), false);
  const changed = Buffer.concat([source, Buffer.from('\n  \n')]);
  const second = await compiler.compile(changed);
  assert.notEqual(sha(source), sha(changed));
  assert.deepEqual(second.artifact, first.artifact);
  const invalid = await compiler.compile(Buffer.from('{'));
  assert.equal(invalid.artifact, null);
  assert.equal(invalid.diagnostics[0].code, 'SYNTAX_INVALID');
  for (const language of ['keir/1', 'keir/v0']) {
    const oldSource = await compiler.compile(Buffer.from(JSON.stringify({ ...JSON.parse(source), language })));
    assert.equal(oldSource.artifact, null);
    assert.equal(oldSource.diagnostics[0].code, 'PROFILE_UNSUPPORTED');
  }
  for (const path of ['title', 'workflow']) {
    const oldModel = await readFile(join(root, 'extensions/task-effect', path, 'dcm.json'));
    const rejectedModel = await imported.createCompiler({ modelBytes: oldModel, javaExecutable: java }).compile(source);
    assert.equal(rejectedModel.artifact, null);
    assert.equal(rejectedModel.diagnostics[0].path, '/dcm/format');
  }
  const excessiveDiagnostic = Buffer.from(JSON.stringify({ language: 'keir/2', ['x'.repeat(20_000)]: false }));
  await assert.rejects(compiler.compile(excessiveDiagnostic), error => error.code === 'COMPILER_LIMIT' && error.status === 413);
});

// ---- Several sources in one process.
const batchDefinition = () => authoringDefinition(TASK_HOOK, 'sha256:' + sha(model));
const frame = (...jobs) => `const int = n => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; };
process.stdout.write(Buffer.concat([${jobs.map(([status, text, size = text.length]) => `int(${status}), int(${size}), Buffer.from(${JSON.stringify(text)})`).join(', ')}, int(${jobs.length})]));`;
const two = () => [{ source, definition: batchDefinition() }, { source: Buffer.from('{'), definition: batchDefinition() }];

test('the batch launcher is pinned to its own bytes and to the unchanged compiler', async () => {
  const info = JSON.parse(await readFile(join(vendor, 'compiler-batch-provenance.json')));
  const bytes = await readFile(join(vendor, info.artifact.file));
  assert.equal('sha256:' + sha(bytes), info.artifact.sha256);
  assert.equal(bytes.length, info.artifact.bytes);
  assert.equal(info.compiler, 'keir-compiler-java/0.5.0');
});

test('a batch of nothing starts no process, and an oversized source is only its own failure', async t => {
  const f = fixture(t, frame([0, 'one'])), compiler = createCompiler({}, { launch: f.launch });
  assert.deepEqual(await compiler.compileBatch([]), []);
  const large = { source: Buffer.alloc(65_537, 32), definition: batchDefinition() };
  assert.deepEqual(await compiler.compileBatch([large]), [{ artifact: null, diagnostics: [] }]);
  assert.equal(f.calls.length, 0);
  assert.deepEqual(await compiler.compileBatch([large, two()[0], large]), [
    { artifact: null, diagnostics: [] }, { artifact: Buffer.from('one'), diagnostics: [] }, { artifact: null, diagnostics: [] }]);
  assert.equal(f.calls.length, 1);
  await assert.rejects(compiler.compileBatch(Array(8_193).fill(two()[0])), limit);
  // Sources and models share one input limit, which is checked before anything is copied.
  const full = Buffer.alloc(65_536, 32), definition = batchDefinition();
  await assert.rejects(compiler.compileBatch(Array(768).fill({ source: full, definition })), limit);
  await assert.rejects(compiler.compileBatch(Array.from({ length: 768 }, () => ({ source, definition: { ...definition, dcmBytes: full } }))), limit);
  await assert.rejects(compiler.compileBatch([{ source, definition: { ...definition, dcmBytes: Buffer.alloc(65_537) } }]), unavailable);
  assert.equal(f.calls.length, 1);
});

test('a batch reads one result for each source and keeps submitted text out of diagnostics', async t => {
  const f = fixture(t, frame([1, 'FIELD_UNKNOWN\n/source/steps/0/args/SECRET_VALUE'], [2, ''], [0, 'artifact']));
  const definition = batchDefinition(), bytes = Buffer.from(source), jobs = [1, 2, 3].map(() => ({ source: bytes, definition }));
  const pending = createCompiler({}, { launch: f.launch }).compileBatch(jobs);
  bytes.fill(0); definition.dcmBytes.fill(0);
  await f.onStart;
  const input = await readFile(join(f.calls[0].options.cwd, 'batch.input'));
  assert.equal(input.indexOf(model), 8, 'One shared model is sent once.');
  assert.equal(input.lastIndexOf(model), 8);
  assert.ok(input.includes(source));
  assert.deepEqual(await pending, [
    { artifact: null, diagnostics: [{ code: 'FIELD_UNKNOWN', path: '/source/steps/0/args', message: 'The document contains an unknown field.' }] },
    { artifact: null, diagnostics: [] }, { artifact: Buffer.from('artifact'), diagnostics: [] }]);
  await cleaned(f.calls[0]);
});

test('an incomplete or ambiguous batch gives no result at all', async t => {
  const good = [0, 'artifact'];
  for (const script of [
    '', frame(good), frame(good, good, good), frame(good, good) + "process.stdout.write('x');", frame(good, good) + "process.stderr.write('warning');",
    frame(good, good) + 'process.exitCode = 2;', frame(good, [0, '']), frame(good, [2, 'text']), frame(good, [3, '']), frame(good, [0, 'artifact', 9_999]),
    frame(good, [1, 'UNKNOWN\n/source']), frame(good, [1, 'TYPE_MISMATCH\nC:/private']), frame(good, [1, 'TYPE_MISMATCH']),
  ]) {
    const f = fixture(t, script);
    await assert.rejects(createCompiler({}, { launch: f.launch }).compileBatch(two()), error => failed(error) && !error.message.includes('private'), script);
    await cleaned(f.calls[0]);
  }
  const over = fixture(t, frame(good, [0, 'x', 1_048_577]));
  await assert.rejects(createCompiler({}, { launch: over.launch }).compileBatch(two()), limit);
  const flood = fixture(t, 'const b = Buffer.alloc(1048576); for (let i = 0; i < 66; i++) process.stdout.write(b);');
  await assert.rejects(createCompiler({}, { launch: flood.launch }).compileBatch(two()), limit);
  await cleaned(flood.calls[0]);
});

test('a batch waits for the one compiler slot, keeps it until close and never outlives the time left', async t => {
  const f = fixture(t, [okScript, frame([0, 'a'], [0, 'b']), okScript], { holdClose: true });
  const compiler = createCompiler({ modelBytes: model }, { launch: f.launch });
  const single = compileInTurn(compiler, source, {}), batch = compileBatchInTurn(compiler, two(), {}), last = compileInTurn(compiler, source, {});
  const late = compileBatchInTurn(compiler, two(), { deadline: performance.now() + 1 });
  const expired = assert.rejects(late, isError('COMPILER_TIMEOUT', 504));
  await f.onHeldClose;
  assert.equal(f.calls.length, 1);
  await assert.rejects(compiler.compileBatch(two()), isError('COMPILER_BUSY', 429));
  f.calls[0].release();
  assert.equal((await single).artifact.toString(), 'raw artifact bytes');
  assert.deepEqual((await batch).map(({ artifact }) => artifact.toString()), ['a', 'b']);
  assert.equal((await last).artifact.toString(), 'raw artifact bytes');
  await expired;
  assert.equal(f.calls.length, 3, 'The late batch started no process.');
});

test('a stopped or slow batch is killed, cleaned up and leaves the slot free', async t => {
  const wait = 'setInterval(()=>{},10000);', f = fixture(t, [wait, wait, frame([0, 'a'], [0, 'b'])]);
  const compiler = createCompiler({}, { launch: f.launch }), abort = new AbortController();
  const pending = compiler.compileBatch(two(), { signal: abort.signal });
  const cancelled = assert.rejects(pending, isError('COMPILER_CANCELLED', 499));
  await f.onStart;
  abort.abort();
  await cancelled;
  await cleaned(f.calls[0]);
  await assert.rejects(compiler.compileBatch(two(), { deadline: performance.now() + 1_000 }), isError('COMPILER_TIMEOUT', 504));
  await cleaned(f.calls[1]);
  assert.equal((await compiler.compileBatch(two())).length, 2);
});

test('time spent before the launch counts against the deadline', async t => {
  const f = fixture(t, frame([0, 'a'], [0, 'b'])), compiler = createCompiler({}, { launch: f.launch });
  const jobs = two(), definition = jobs[0].definition, late = {};
  Object.defineProperty(late, 'source', { get() { for (const end = performance.now() + 60; performance.now() < end;); return source; } });
  await assert.rejects(compiler.compileBatch([{ get source() { return late.source; }, definition }, jobs[1]], { deadline: performance.now() + 50 }), isError('COMPILER_TIMEOUT', 504));
  assert.equal(f.calls.length, 0);
  assert.equal((await compiler.compileBatch(jobs)).length, 2);
});

test('a batch that could not be cleaned up gives no result and keeps the slot', async t => {
  const f = fixture(t, frame([0, 'a'], [0, 'b'])), compiler = createCompiler({ modelBytes: model }, { launch: f.launch, async remove() { throw new Error('In use.'); } });
  t.after(() => rm(f.calls[0].options.cwd, { recursive: true, force: true }));
  await assert.rejects(compiler.compileBatch(two()), failed);
  await assert.rejects(compiler.compileBatch(two()), isError('COMPILER_BUSY', 429));
  await assert.rejects(compiler.compile(source), isError('COMPILER_BUSY', 429));
  assert.equal(f.calls.length, 1);
});

test('a changed launcher, its pin or an untrusted definition stops the batch but not a single source', async t => {
  const directory = await temporary(t), f = fixture(t), batch = 'keir-compiler-batch-0.1.0.jar', provenance = 'compiler-batch-provenance.json';
  for (const name of [jarName, 'compiler-provenance.json']) await cp(join(vendor, name), join(directory, name));
  const compiler = createCompiler({ modelBytes: model }, { launch: f.launch, distributionDirectory: directory });
  await assert.rejects(compiler.compileBatch(two()), unavailable);
  await cp(join(vendor, provenance), join(directory, provenance));
  const altered = await readFile(join(vendor, batch)); altered[0] ^= 1;
  await writeFile(join(directory, batch), altered);
  await assert.rejects(compiler.compileBatch(two()), unavailable);
  await cp(join(vendor, batch), join(directory, batch));
  await assert.rejects(compiler.compileBatch([two()[0], { source, definition: { ...batchDefinition(), dcmBytes: Buffer.from('{}') } }]), unavailable);
  assert.equal(f.calls.length, 0);
  await compiler.compile(source);
  assert.equal(f.calls.length, 1);
});

test('one process gives the same bytes and rejections as the pinned CLI, for several models', { skip: !qualifiedJava && !process.env.CI }, async () => {
  const launches = [], compiler = createCompiler({ javaExecutable: java }, { launch: (...args) => { launches.push(args); return spawn(...args); } });
  const target = 'TEAM:00000000-0000-4000-8000-000000000000', hook = 'TaskBeforeCreate';
  const { domain, model: current } = daymarkFeasibilityCatalog({ target }).entries.find(entry => Object.hasOwn(entry.entrypoints, hook));
  const guard = decision => ({ definition: daymarkPublishedDefinition(target, current.digest, hook), source: Buffer.from(JSON.stringify({ language: 'keir/3', entrypoint: hook, name: 'guard',
    domain: { ...domain, fingerprint: current.digest }, steps: [{ id: 'noted', let: { cel: 'input.hasNotes' } }], return: { record: { decision, message: { literal: 'Add notes – please.' } } } })) });
  const definition = batchDefinition(), effect = change => ({ definition, source: Buffer.from(JSON.stringify({ ...JSON.parse(source), ...change })) });
  const jobs = [effect({}), effect({ steps: [] }), guard({ cel: 'input.hasNotes ? "ALLOW" : "DENY"' }), { definition, source: Buffer.from('{') },
    guard({ cel: 'input.unknown ? "ALLOW" : "DENY"' }), effect({ ['é'.repeat(20)]: 1 }), effect({ ['x'.repeat(20_000)]: 1 }), guard({ cel: 'noted ? "DENY" : "ALLOW"' }), effect({ name: 'last' })];
  const single = [];
  for (const { source, definition } of jobs) {
    try { single.push(await compiler.compile(source, { definition })); }
    catch (error) { assert.ok(limit(error)); single.push({ artifact: null, diagnostics: [] }); }
  }
  launches.length = 0;
  assert.deepEqual(await compiler.compileBatch(jobs), single);
  assert.equal(launches.length, 1);
  assert.deepEqual(single.map(({ artifact }) => !!artifact), [true, false, true, false, false, false, false, true, true]);
});
