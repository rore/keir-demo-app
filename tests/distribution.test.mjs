import test from 'node:test';
import assert from 'node:assert/strict';
import fs, { readFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { createHash } from 'node:crypto';
import { loadHost, withRuntimePackageCheck } from '../src/extension-catalog.mjs';

const hash = (algorithm, bytes, encoding) => createHash(algorithm).update(bytes).digest(encoding);

function checkPackageArchive(name, version, provenance) {
  const lock = JSON.parse(readFileSync('package-lock.json'));
  const dependency = `file:vendor/${provenance.archive}`;
  const archive = readFileSync(`vendor/${provenance.archive}`);
  const installed = JSON.parse(readFileSync(`node_modules/${name}/package.json`));
  const entry = lock.packages[`node_modules/${name}`];
  assert.equal('sha256:' + hash('sha256', archive, 'hex'), provenance.sha256);
  assert.equal('sha512-' + hash('sha512', archive, 'base64'), provenance.integrity);
  assert.equal(entry.integrity, provenance.integrity);
  assert.equal(entry.resolved, dependency);
  assert.equal(entry.version, version);
  assert.equal(lock.packages[''].dependencies[name], dependency);
  assert.equal(JSON.parse(readFileSync('package.json')).dependencies[name], dependency);
  assert.equal(installed.name, name);
  assert.equal(installed.version, version);
  for (const file of provenance.files) assert.equal('sha256:' + hash('sha256',
    readFileSync(`node_modules/${name}/${file.path}`), 'hex'), file.sha256, file.path);
}

for (const [name, version, file] of [['@keir/runtime-node', '0.6.0', 'keir-runtime-provenance.json'], ['@keir/authoring', '0.2.0', 'keir-authoring-provenance.json']])
  test(`${name} archive, lock integrity and installed bytes match its provenance`, () => {
    const provenance = JSON.parse(readFileSync('vendor/' + file));
    assert.equal(provenance.package, name);
    assert.equal(provenance.version, version);
    checkPackageArchive(name, version, provenance);
  });

test('both packages come from the same Core revision', () => {
  const [runtime, authoring] = ['runtime', 'authoring'].map(name => JSON.parse(readFileSync(`vendor/keir-${name}-provenance.json`)));
  assert.equal(runtime.revision, authoring.revision);
});

test('a runtime check is shared within a synchronous batch and repeated across batches', t => {
  const read = fs.readFileSync;
  let checks = 0, changed = false;
  t.mock.method(fs, 'readFileSync', (file, ...args) => {
    if (String(file).endsWith('/@keir/runtime-node/src/mini-app.js')) {
      checks++;
      if (changed) return Buffer.from('Unexpected installed bytes');
    }
    return read(file, ...args);
  });
  syncBuiltinESMExports();
  try {
    withRuntimePackageCheck(() => {
      loadHost();
      loadHost();
    });
    assert.equal(checks, 1);
    changed = true;
    withRuntimePackageCheck(() => {
      assert.throws(() => loadHost(), /Invalid installed runtime files/);
      assert.throws(() => loadHost(), /Invalid installed runtime files/);
    });
    assert.equal(checks, 2);
    changed = false;
    loadHost();
    assert.equal(checks, 3);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});
