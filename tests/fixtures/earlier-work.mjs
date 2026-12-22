import { createCompiler } from '../../src/compiler.mjs';
import { createLifecycle } from '../../src/extension-lifecycle.mjs';

// The app no longer accepts new source for earlier Personal customizations.
// Tests that read or activate that work save it through the same native lifecycle.
export function earlierWork(db) {
  const lifecycle = createLifecycle(db, { compiler: createCompiler({ javaExecutable: process.env.KEIR_JAVA_BIN }) });
  return (owner, extensionId, operation, data) =>
    lifecycle[operation === 'compile' ? 'compile' : 'proposeScenarios'](owner, { ...data, extensionId }, () => {});
}
