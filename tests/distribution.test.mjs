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

test('runtime archive, lock integrity and installed bytes match staged provenance', () => {
  const provenance = JSON.parse(readFileSync('vendor/keir-0.6.0-provenance.json'));
  assert.equal(provenance.revision, '41472f5554b4f9de43dba1e45c9d722b56f7c087');
  assert.equal(provenance.archive, 'keir-runtime-node-0.6.0.tgz');
  assert.equal(provenance.sha256, 'sha256:ee519725c5ffda9cd65c197e128c95aa796223e0e92859553e584b2e801f7805');
  assert.equal('sha256:' + hash('sha256', readFileSync(`vendor/${provenance.archive}`), 'hex'), provenance.sha256);
  const configured = JSON.parse(readFileSync('vendor/keir-0.6.0-configured-provenance.json'));
  assert.equal(configured.revision, '1092c49b441f68877cf6bb2e558e2c08d208ed3b');
  assert.equal(configured.sha256, 'sha256:efc4079947ec62b35c995bb4dd54785956a7f9d8dbd2b5d1ca57f6f46372ef52');
  assert.equal('sha256:' + hash('sha256', readFileSync(`vendor/${configured.archive}`), 'hex'), configured.sha256);
  assert.deepEqual(configured.files.map(file => file.path).sort(),
    ['LICENSE', 'README.md', 'package.json', 'src/canonical.js', 'src/cel.js', 'src/index.js', 'src/mini-app.js', 'src/model.js', 'src/numeric.js', 'src/validation.js']);
  const text = JSON.parse(readFileSync('vendor/keir-0.6.0-review-text-provenance.json'));
  checkPackageArchive('@keir/runtime-node', '0.6.0', text);
  assert.deepEqual(text.files.map(({ path }) => path).sort(), [...configured.files.map(({ path }) => path),
    'src/UNICODE-LICENSE.txt', 'src/review-text.js', 'src/unicode-15.1.json'].sort());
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
  const configured = JSON.parse(readFileSync('vendor/keir-authoring-0.1.3-configured-provenance.json'));
  assert.equal(configured.compilerAndRuntimeRevision, '25fbe95d6cb52577dd0fca2c4bb6a02f4d649ccf');
   assert.equal(configured.sha256, 'sha256:29e6ae4795c0dd399bd792694a1adf10f4ac7ebf3dca6f31046a5ca2814f6d84');
   assert.equal(configured.evaluationPacket, 'sha256:c89685ff44644860e9dabdbca61c42c1ee1c03ee3d501eaf81d6b36f40173e20');
   assert.equal(configured.settingsPacket, 'sha256:3badbbf3940ee1820fd2e955f01f1782044a71eb16b74d792fe16356ef49cf44');
   assert.equal(configured.conversationGuide, 'sha256:f52b451cf625c6c46fc074e4f090d739daaddd685f224769c4ad52ceab07f2e8');
  assert.ok(configured.files.some(({ path }) => path === 'dist/compiler-notices/THIRD-PARTY.txt'));
  assert.equal('sha256:' + hash('sha256', readFileSync(`vendor/${configured.archive}`), 'hex'), configured.sha256);
  const shared = JSON.parse(readFileSync('vendor/keir-authoring-0.1.3-shared-loop-provenance.json'));
   assert.equal(shared.sourceTree, 'e6f0d9612d527f23c21b1b6aede99e90c06ec5ab');
   assert.equal(shared.sha256, 'sha256:a357b9672d0de03f38d5fefe5b3460a5f2010b6115d973b075276e6284145ab4');
  assert.equal(shared.preparationPacket, 'sha256:ab35f8471058993f48457862100b2bc73130334f89a44cdf61ff96b2cde7f5b6');
  assert.equal(shared.retainedPreparationPacket, 'sha256:e1f6e73f179ddc4f98334a6479b6d7d226150a2dd0444a6f3b724ac9dc28da39');
  const runtime = JSON.parse(readFileSync('vendor/keir-0.6.0-configured-provenance.json'));
  assert.equal(shared.revision, runtime.revision);
  assert.equal(shared.compilerAndRuntimeRevision, runtime.revision);
  assert.equal(shared.sourceTree, runtime.sourceTree);
  for (const key of ['evaluationPacket', 'settingsPacket', 'conversationGuide']) assert.equal(shared[key], configured[key]);
  assert.equal(shared.files.length, 77);
   assert.equal('sha256:' + hash('sha256', readFileSync(`vendor/${shared.archive}`), 'hex'), shared.sha256);
   const repair = JSON.parse(readFileSync('vendor/keir-authoring-0.1.3-link-repair-provenance.json'));
   assert.equal(repair.basePackage, 'keir-authoring-0.1.3-shared-loop-provenance.json');
   assert.equal(repair.baseRevision, shared.revision);
   assert.equal(repair.compilerAndRuntimeRevision, shared.compilerAndRuntimeRevision);
   assert.deepEqual(repair.changedFiles.map(file => file.path), ['mini-app-authoring.mjs', 'package.json']);
   assert.equal('sha256:' + hash('sha256', readFileSync(`vendor/${repair.archive}`), 'hex'), repair.sha256);
   const nested = JSON.parse(readFileSync('vendor/keir-authoring-0.1.3-nested-proof-provenance.json'));
   assert.equal(nested.basePackage, repair.basePackage);
   assert.equal(nested.baseRevision, shared.revision);
   assert.equal(nested.compilerAndRuntimeRevision, shared.compilerAndRuntimeRevision);
   assert.deepEqual(nested.changedFiles.map(({ path }) => path),
     ['README.md', 'index.d.ts', 'index.mjs', 'mini-app-authoring.mjs', 'mini-app-preparation.mjs', 'package.json', 'verification.mjs']);
    assert.equal('sha256:' + hash('sha256', readFileSync(`vendor/${nested.archive}`), 'hex'), nested.sha256);
    const renewal = JSON.parse(readFileSync('vendor/keir-authoring-0.1.3-renewal-repair-provenance.json'));
    assert.equal(renewal.basePackage, 'keir-authoring-0.1.3-nested-proof-provenance.json');
    assert.equal(renewal.baseRevision, nested.baseRevision);
    assert.equal(renewal.compilerAndRuntimeRevision, nested.compilerAndRuntimeRevision);
    assert.deepEqual(renewal.changedFiles.map(({ path }) => path), ['keir-authoring-agent.mjs', 'package.json']);
     assert.equal('sha256:' + hash('sha256', readFileSync(`vendor/${renewal.archive}`), 'hex'), renewal.sha256);
     const correction = JSON.parse(readFileSync('vendor/keir-authoring-0.1.3-correction-explanation-provenance.json'));
     assert.equal(correction.basePackage, 'keir-authoring-0.1.3-renewal-repair-provenance.json');
     assert.equal(correction.baseRevision, renewal.baseRevision);
     assert.equal(correction.compilerAndRuntimeRevision, renewal.compilerAndRuntimeRevision);
     assert.deepEqual(correction.changedFiles.map(({ path }) => path),
       ['authoring-transcript.mjs', 'index.mjs', 'keir-authoring-agent.mjs', 'package.json']);
      assert.equal('sha256:' + hash('sha256', readFileSync(`vendor/${correction.archive}`), 'hex'), correction.sha256);
       const collections = JSON.parse(readFileSync('vendor/keir-authoring-0.1.3-collections-provenance.json'));
       assert.equal(collections.basePackage, 'keir-authoring-0.1.3-correction-explanation-provenance.json');
       assert.equal(collections.compilerAndRuntimeRevision, correction.compilerAndRuntimeRevision);
       assert.equal(collections.retainedPreparationPacket, shared.preparationPacket);
       assert.equal('sha256:' + hash('sha256', readFileSync(`vendor/${collections.archive}`), 'hex'), collections.sha256);
       const configuredReview = JSON.parse(readFileSync('vendor/keir-authoring-0.1.3-configured-review-provenance.json'));
       assert.equal(configuredReview.basePackage, 'keir-authoring-0.1.3-collections-provenance.json');
       assert.equal(configuredReview.compilerAndRuntimeRevision, collections.compilerAndRuntimeRevision);
       assert.equal(configuredReview.retainedPreparationPacket, collections.preparationPacket);
       assert.equal(configuredReview.changedFiles.find(({ path }) => path === 'dist/configuredV11Manifest').sha256,
         configuredReview.preparationPacket);
       const files = new Map([shared.files, nested.changedFiles, renewal.changedFiles, correction.changedFiles, collections.changedFiles,
         configuredReview.changedFiles]
         .flat().map(file => [file.path, file]));
        assert.equal('sha256:' + hash('sha256', readFileSync(`vendor/${configuredReview.archive}`), 'hex'), configuredReview.sha256);
        const text = JSON.parse(readFileSync('vendor/keir-authoring-0.1.3-review-text-provenance.json'));
        const runtimeText = JSON.parse(readFileSync('vendor/keir-0.6.0-review-text-provenance.json'));
        assert.equal(text.revision, runtimeText.revision);
        assert.equal(text.sourceTree, runtimeText.sourceTree);
        assert.equal(text.retainedPreparationPacket, configuredReview.preparationPacket);
        assert.equal(text.files.find(({ path }) => path === 'dist/textManifest').sha256, text.preparationPacket);
        for (const { path } of files.values()) assert.ok(text.files.some(file => file.path === path), path);
         assert.equal('sha256:' + hash('sha256', readFileSync(`vendor/${text.archive}`), 'hex'), text.sha256);
         const preview = JSON.parse(readFileSync('vendor/keir-authoring-0.1.3-effect-preview-provenance.json'));
         assert.equal(preview.compilerAndRuntimeRevision, text.revision);
         assert.equal(preview.preparationPacket, text.preparationPacket);
         assert.equal(preview.retainedPreparationPacket, text.retainedPreparationPacket);
         const retainedFiles = new Map(preview.files.map(({ path, sha256 }) => [path, sha256]));
         for (const { path, sha256 } of text.files) {
           if (path === 'README.md' || path === 'package.json') assert.ok(retainedFiles.has(path));
           else assert.equal(retainedFiles.get(path), sha256, path);
         }
         assert.ok(retainedFiles.has('effect-preview.mjs'));
         assert.equal('sha256:' + hash('sha256', readFileSync(`vendor/${preview.archive}`), 'hex'), preview.sha256);
         const run = JSON.parse(readFileSync('vendor/keir-authoring-0.1.3-reviewed-effects-provenance.json'));
         assert.equal(run.compilerAndRuntimeRevision, preview.compilerAndRuntimeRevision);
         assert.equal(run.preparationPacket, preview.preparationPacket);
         assert.equal(run.retainedPreparationPacket, preview.retainedPreparationPacket);
         const runFiles = new Map(run.files.map(({ path, sha256 }) => [path, sha256]));
         for (const { path, sha256 } of preview.files) {
           if (path === 'package.json') assert.ok(runFiles.has(path));
           else assert.equal(runFiles.get(path), sha256, path);
         }
         assert.ok(runFiles.has('reviewed-effects.mjs'));
          assert.equal('sha256:' + hash('sha256', readFileSync(`vendor/${run.archive}`), 'hex'), run.sha256);

          const safety = JSON.parse(readFileSync('vendor/keir-authoring-0.1.3-boundary-safety-provenance.json'));
          assert.equal(safety.revision, '872232d57b287f2708847d4a90a3288eff2f2baa');
          assert.equal(safety.compilerAndRuntimeRevision, run.compilerAndRuntimeRevision);
          assert.equal(safety.preparationPacket, run.preparationPacket);
          assert.equal(safety.retainedPreparationPacket, run.retainedPreparationPacket);
          const builtAssets = ({ files }) => files.filter(({ path }) => path.startsWith('dist/')).toSorted((a, b) => a.path.localeCompare(b.path));
          assert.deepEqual(builtAssets(safety), builtAssets(run));
           assert.equal('sha256:' + hash('sha256', readFileSync(`vendor/${safety.archive}`), 'hex'), safety.sha256);
           const wording = JSON.parse(readFileSync('vendor/keir-authoring-0.1.3-bounded-wording.1-provenance.json'));
           assert.equal(wording.revision, '7b0762b95c49ec521fcab8127366c14182026d1e');
           assert.equal(wording.compilerAndRuntimeRevision, safety.compilerAndRuntimeRevision);
           assert.equal(wording.preparationPacket, safety.preparationPacket);
           assert.equal(wording.retainedPreparationPacket, safety.retainedPreparationPacket);
           assert.deepEqual(builtAssets(wording), builtAssets(safety));
           assert.equal('sha256:' + hash('sha256', readFileSync(`vendor/${wording.archive}`), 'hex'), wording.sha256);
           const diagnostics = JSON.parse(readFileSync('vendor/keir-authoring-0.1.3-relationship-diagnostics.1-provenance.json'));
           assert.equal(diagnostics.revision, '361b4feb9930fce17d007a8db91a9e9773d5a3d6');
           assert.equal(diagnostics.compilerAndRuntimeRevision, wording.compilerAndRuntimeRevision);
           assert.equal(diagnostics.preparationPacket, wording.preparationPacket);
           assert.equal(diagnostics.retainedPreparationPacket, wording.retainedPreparationPacket);
           assert.deepEqual(builtAssets(diagnostics), builtAssets(wording));
           assert.equal('sha256:' + hash('sha256', readFileSync(`vendor/${diagnostics.archive}`), 'hex'), diagnostics.sha256);
           const compatibility = JSON.parse(readFileSync('vendor/keir-authoring-0.1.3-semantics-compatibility-provenance.json'));
           assert.equal(compatibility.revision, 'f99ef6f90a100c24875c34e56ece6315aa583b7f');
           assert.equal(compatibility.compilerAndRuntimeRevision, diagnostics.compilerAndRuntimeRevision);
           assert.equal(compatibility.preparationPacket, diagnostics.preparationPacket);
           assert.equal(compatibility.retainedPreparationPacket, diagnostics.retainedPreparationPacket);
           assert.deepEqual(builtAssets(compatibility), builtAssets(diagnostics));
           checkPackageArchive('@keir/authoring', '0.1.3-semantics-compatibility', compatibility);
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
