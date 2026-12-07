import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';

async function loadAuthoringModule(name, suffix, transform) {
  const entry = new URL(`../../src/${name}.mjs?${suffix}`, import.meta.url);
  const app = new URL(`../../src/app.mjs?${suffix}`, import.meta.url);
  const service = new URL(`../../src/authoring-service.mjs?${suffix}`, import.meta.url);
  const authoring = new URL(`../../src/shared-completion-authoring.mjs?${suffix}`, import.meta.url);
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (context.parentURL === app.href && specifier === './authoring-service.mjs') return nextResolve(service.href, context);
      if (context.parentURL === service.href && specifier === './shared-completion-authoring.mjs') return nextResolve(authoring.href, context);
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      const loaded = nextLoad(url, context);
      if (url !== authoring.href) return loaded;
      return { ...loaded, source: transform(readFileSync(authoring, 'utf8')) };
    },
  });
  try { return await import(entry.href); }
  finally { hooks.deregister(); }
}

// Use the pre-reader offer policy in historical authoring fixtures. Confirm and all saved readers stay current.
export function legacyLinkedModule(name = 'authoring-service', readerOnly = false) {
  return loadAuthoringModule(name, readerOnly ? 'reader-only-test' : 'legacy-linked-test', source => {
    const guard = '} else if (linked) {';
    assert.ok(source.includes(guard));
    const off = source.replace('const issueTeamSequence = true;', 'const issueTeamSequence = false;')
      .replace('const issueTeamBusiness = true;', 'const issueTeamBusiness = false;');
    assert.notEqual(off, source);
    return readerOnly ? off : off.replace(guard, '} else if (false) {');
  });
}

export const legacyLinkedAuthoringService = async () => (await legacyLinkedModule()).createAuthoringService;

export function flatOfferModule(name = 'authoring-service') {
  return loadAuthoringModule(name, 'flat-offer-test', source => {
    const active = 'const pairedTeamWire = issueTeamSequence && issueTeamBusiness && issueTeamCoreBusiness;';
    assert.ok(source.includes(active));
    return source.replace(active, 'const pairedTeamWire = false;');
  });
}

export async function teamBusinessModule(issuance, name = 'authoring-service') {
  const source = readFileSync(new URL('../../src/shared-completion-authoring.mjs', import.meta.url), 'utf8');
  const flags = source.match(/^const issueTeamBusiness = (?:true|false);$/gm);
  assert.equal(flags?.length, 1);
  const [flag] = flags, requested = `const issueTeamBusiness = ${issuance};`;
  return flag === requested ? import(`../../src/${name}.mjs`) : loadAuthoringModule(name, `team-business-${issuance}-test`, text => {
    assert.equal(text, source);
    return text.replace(flag, requested);
  });
}

export async function groupedOwnedAuthoringService(issuance) {
  const file = new URL('../../src/shared-completion-authoring.mjs', import.meta.url);
  const source = readFileSync(file, 'utf8');
  const flags = source.match(/^const issueGroupedOwnedGuardLookup = (?:true|false);$/gm);
  assert.equal(flags?.length, 1);
  const [flag] = flags, requested = `const issueGroupedOwnedGuardLookup = ${issuance};`;
  const module = flag === requested ? await import('../../src/authoring-service.mjs')
    : await loadAuthoringModule('authoring-service', `grouped-owned-${issuance}-test`, text => {
      assert.equal(text, source);
      return text.replace(flag, requested);
    });
  return module.createAuthoringService;
}
