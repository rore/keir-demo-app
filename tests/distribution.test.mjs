import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';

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

test('runtime archive, lock integrity and installed bytes match staged provenance', () => {
  const provenance = JSON.parse(readFileSync('vendor/keir-0.6.0-provenance.json'));
  assert.equal(provenance.revision, '41472f5554b4f9de43dba1e45c9d722b56f7c087');
  assert.equal(provenance.archive, 'keir-runtime-node-0.6.0.tgz');
  assert.equal(provenance.sha256, 'sha256:ee519725c5ffda9cd65c197e128c95aa796223e0e92859553e584b2e801f7805');
  checkPackageArchive('@keir/runtime-node', '0.6.0', provenance);
  assert.deepEqual(provenance.files.map(file => file.path).sort(),
    ['LICENSE', 'README.md', 'package.json', 'src/canonical.js', 'src/cel.js', 'src/index.js', 'src/mini-app.js', 'src/model.js', 'src/numeric.js', 'src/validation.js']);
});

test('authoring SDK archive, lock integrity and installed bytes match release provenance', () => {
  const provenance = JSON.parse(readFileSync('vendor/keir-authoring-0.1.0-provenance.json'));
  assert.equal(provenance.revision, 'd95df86e894f87e793bf5b92a2091d37353be5e2');
  assert.equal(provenance.archive, 'keir-authoring-0.1.0.tgz');
  assert.equal(provenance.sha256, 'sha256:c0550f81fee8474db5955e1e10db9961e3d2c4593b30354c3649dcf63e6d0d5b');
  assert.equal('sha256:' + hash('sha256', readFileSync('vendor/' + provenance.archive), 'hex'), provenance.sha256);
  const retained = JSON.parse(readFileSync('vendor/keir-authoring-0.1.1-provenance.json'));
  assert.equal(retained.release, 'authoring-sdk-v0.1.1');
  assert.equal('sha256:' + hash('sha256', readFileSync('vendor/' + retained.archive), 'hex'), retained.sha256);
  const current = JSON.parse(readFileSync('vendor/keir-authoring-0.1.2-provenance.json'));
  assert.equal(current.status, 'verified-release');
  assert.equal(current.release, 'authoring-sdk-v0.1.2');
  assert.equal(current.revision, 'b5941c256c653d54fe6a4448bbad257f8dbfe86c');
  assert.equal(current.compilerAndRuntimeBase, 'v0.5.2');
  assert.equal('sha256:' + hash('sha256', readFileSync('vendor/' + current.archive), 'hex'), current.sha256);
  const candidate = JSON.parse(readFileSync('vendor/keir-authoring-0.1.3-provenance.json'));
  assert.equal(candidate.status, 'verified-candidate');
  assert.equal(candidate.release, null);
  assert.equal(candidate.revision, '4c18758c1c217c739075d39c598d8aea450e48b3');
  assert.equal(candidate.sha256, 'sha256:70740f5c1719ee0315ae09220c99a02853d326306552b5b64838f4154433cd15');
  assert.equal('sha256:' + hash('sha256', readFileSync('vendor/' + candidate.archive), 'hex'), candidate.sha256);
  const next = JSON.parse(readFileSync('vendor/keir-authoring-0.1.3-intent-provenance.json'));
  assert.equal(next.status, 'local-candidate');
  assert.equal(next.release, null);
  assert.equal(next.revision, '0b0011a38e2dd5e4bda336340ef7afbf6c645d84');
  assert.equal(next.sha256, 'sha256:93816fe63293a347cc63f8ce7539d5cba79f1798169f7317f62b359e080a9648');
  checkPackageArchive('@keir/authoring', '0.1.3', next);
});

test('the retained 0.5.1 runtime archive still matches its original release provenance', () => {
  const old = JSON.parse(readFileSync('vendor/keir-0.5.1-provenance.json'));
  assert.equal(old.status, 'verified-release');
  assert.equal(old.release, 'v0.5.1');
  assert.equal(old.revision, 'e9bc9b9ee86bb8c138a02df622ca21ef1dd67b70');
  assert.equal(old.qualification, 'https://github.com/rore/keir-core/actions/runs/47694541511/attempts/1');
  assert.equal(old.archive, 'keir-runtime-node-0.5.1.tgz');
  assert.equal(old.sha256, 'sha256:41a28df95aaa74d61bce416de7ecd348a503b83fc0aad83d4a940ede3a1c5366');
  assert.equal('sha256:' + hash('sha256', readFileSync(`vendor/${old.archive}`), 'hex'), old.sha256);
});

test('original 0.4 release archives and provenance remain byte-pinned beside the candidate', () => {
  const old = JSON.parse(readFileSync('vendor/keir-0.4.0-provenance.json'));
  const compiler = JSON.parse(readFileSync('vendor/compiler-0.4.0-provenance.json'));
  assert.equal(old.status, 'verified-release'); assert.equal(old.release, 'v0.4.0');
  assert.equal(old.sha256, 'sha256:b3e9b7fe31437d2fa2795cccc4758ebf1184d0eca6d15cfa93898d2591a67962');
  assert.equal('sha256:' + hash('sha256', readFileSync('vendor/' + old.archive), 'hex'), old.sha256);
  assert.equal('sha256:' + hash('sha256', readFileSync('vendor/' + compiler.artifact.file), 'hex'), compiler.artifact.sha256);
  assert.equal(compiler.compiler, 'keir-compiler-java/0.4.0');
});

test('historical runtime and compiler bytes retain their original release metadata', () => {
  const provenance = JSON.parse(readFileSync('vendor/keir-0.2.0-provenance.json'));
  const compiler = JSON.parse(readFileSync('vendor/compiler-0.2.0-provenance.json'));
  assert.equal(provenance.version, '0.2.0');
  assert.equal(provenance.status, 'verified-release');
  assert.equal(provenance.release, 'v0.2.0');
  assert.equal('sha256:' + hash('sha256', readFileSync(`vendor/${provenance.archive}`), 'hex'), provenance.sha256);
  assert.equal('sha512-' + hash('sha512', readFileSync(`vendor/${provenance.archive}`), 'base64'), provenance.integrity);
  assert.equal(compiler.compiler, 'keir-compiler-java/0.2.0');
  assert.equal(compiler.status, 'verified-release');
  assert.equal('sha256:' + hash('sha256', readFileSync(`vendor/${compiler.artifact.file}`), 'hex'), compiler.artifact.sha256);
});

test('the scenario3 schema has exact source provenance alongside historical schemas', () => {
  const provenance = JSON.parse(readFileSync('vendor/keir-verification/provenance.json'));
  assert.equal(provenance.revision, 'e5e2eb7f4bc4cc6ccd2817511793605eef88a384');
  const schema = provenance.files['scenario-v3.schema.json'];
  assert.equal(schema.status, 'verified-source');
  assert.equal(schema.revision, 'f988c2b147933fcdd8b8f74ce7920f78acd4eca5');
  assert.equal(schema.source, 'schemas/scenario-3/scenario.schema.json');
  assert.equal(schema.sha256, '80761a26039bcf8f33fdc3b16da624f665c855eba48c37fa59f4584f66609161');
  assert.equal(hash('sha256', readFileSync('vendor/keir-verification/scenario-v3.schema.json'), 'hex'), schema.sha256);
  assert.equal(hash('sha256', readFileSync('vendor/keir-verification/scenario.schema.json'), 'hex'), provenance.files['scenario.schema.json'].sha256);
});


test('original 0.3.0 packages, metadata and notices remain available without relabeling', () => {
  const runtime = JSON.parse(readFileSync('vendor/keir-0.3.0-provenance.json'));
  const compiler = JSON.parse(readFileSync('vendor/compiler-0.3.0-provenance.json'));
  assert.equal(runtime.status, 'verified-release'); assert.equal(runtime.release, 'v0.3.0');
  assert.equal(runtime.revision, 'b2329440dd2a25acc547f3ebfea214748d912022');
  assert.equal(runtime.sha256, 'sha256:40d71748bf142872c832e7d48aa6e8f827d0759c6ca5006c1abfd19db52935cc');
  assert.equal('sha256:' + hash('sha256', readFileSync('vendor/' + runtime.archive), 'hex'), runtime.sha256);
  assert.equal('sha512-' + hash('sha512', readFileSync('vendor/' + runtime.archive), 'base64'), runtime.integrity);
  assert.equal(compiler.compiler, 'keir-compiler-java/0.3.0'); assert.equal(compiler.release, 'v0.3.0');
  assert.equal('sha256:' + hash('sha256', readFileSync('vendor/' + compiler.artifact.file), 'hex'), compiler.artifact.sha256);
  assert.equal(compiler.notices, 'compiler-notices/THIRD-PARTY.txt');
  assert.match(readFileSync('vendor/' + compiler.notices, 'utf8'), /Bundled compiler dependencies/);
});


test('original 0.3.1 package identity and candidate provenance stay intact beside 0.4.0', () => {
  const old = JSON.parse(readFileSync('vendor/keir-0.3.1-provenance.json'));
  const compiler = JSON.parse(readFileSync('vendor/compiler-0.3.1-provenance.json'));
  assert.equal(old.status, 'verified-candidate'); assert.equal(old.release, null);
  assert.equal(old.version, '0.3.1');
  assert.equal('sha256:' + hash('sha256', readFileSync('vendor/' + old.archive), 'hex'), old.sha256);
  assert.equal('sha256:' + hash('sha256', readFileSync('vendor/' + compiler.artifact.file), 'hex'), compiler.artifact.sha256);
  assert.equal(compiler.compiler, 'keir-compiler-java/0.3.1');
});
