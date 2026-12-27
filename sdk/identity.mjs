import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { bindModel } from '@keir/runtime-node';

export const digest = bytes => 'sha256:' + createHash('sha256').update(bytes).digest('hex');
const sorted = value => Array.isArray(value) ? value.map(sorted) : value && typeof value === 'object'
  ? Object.fromEntries(Object.keys(value).sort().map(key => [key, sorted(value[key])])) : value;
export const json = value => JSON.stringify(sorted(value));
export const semanticsIdentity = document => document ? { version: document.version, digest: digest(json(document)) } : undefined;

// The pinned runtime ships the compiler-compatible codec beside its entry point.
const require = createRequire(import.meta.url);
const codec = require(fileURLToPath(new URL('./canonical.js', import.meta.resolve('@keir/runtime-node'))));
export function canonicalSourceDigest(source) {
  return digest(codec.canonicalBytes(codec.parseModelJson(Buffer.from(source))));
}

export function admissionModel(artifactBytes, host, resolveTrustedDefinition) {
  const trusted = resolveTrustedDefinition(host.pins);
  if (!trusted || host.definitionId !== trusted.definitionId || digest(host.dcmBytes) !== trusted.pins.modelRef.digest
      || !Buffer.from(host.dcmBytes).equals(Buffer.from(trusted.dcmBytes))) throw new Error('Host definition mismatch');
  const artifact = JSON.parse(Buffer.from(artifactBytes).toString('utf8'));
  if (artifact.entrypoint !== trusted.pins.hook) throw new Error('Artifact trigger mismatch');
  if (artifact.compiler !== trusted.pins.compiler) throw new Error('Artifact compiler mismatch');
  const model = JSON.parse(trusted.dcmBytes);
  const implementations = Object.fromEntries(Object.entries(model.capabilities).map(([id, cap]) => [id, {
    version: cap.version, mode: 'simulation', keyType: model.hostKey.type,
    invoke: async () => { throw new Error('Admission cannot dispatch'); },
  }]));
  const binding = bindModel(trusted.dcmBytes, implementations);
  if (!binding.boundModel || binding.diagnostic) throw new Error('Invalid host model');
  return { artifact, boundModel: binding.boundModel };
}
