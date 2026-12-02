import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';

// Use the pre-reader offer policy in historical authoring fixtures. Confirm and all saved readers stay current.
export async function legacyLinkedModule(name = 'authoring-service') {
  const entry = new URL(`../../src/${name}.mjs?legacy-linked-test`, import.meta.url);
  const app = new URL('../../src/app.mjs?legacy-linked-test', import.meta.url);
  const service = new URL('../../src/authoring-service.mjs?legacy-linked-test', import.meta.url);
  const authoring = new URL('../../src/shared-completion-authoring.mjs?legacy-linked-test', import.meta.url);
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (context.parentURL === app.href && specifier === './authoring-service.mjs') return nextResolve(service.href, context);
      if (context.parentURL === service.href && specifier === './shared-completion-authoring.mjs') return nextResolve(authoring.href, context);
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      const loaded = nextLoad(url, context);
      if (url !== authoring.href) return loaded;
      const source = readFileSync(authoring, 'utf8');
      const guard = 'if (team && description[BEFORE_COMPLETE]?.gate?.linked) {';
      assert.ok(source.includes(guard));
      return { ...loaded, source: source.replace(guard, 'if (false) {') };
    },
  });
  try { return await import(entry.href); }
  finally { hooks.deregister(); }
}

export const legacyLinkedAuthoringService = async () => (await legacyLinkedModule()).createAuthoringService;
