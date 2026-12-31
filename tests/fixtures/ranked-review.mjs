import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { PERSONAL_REVIEW_SAMPLE_PROJECT } from '../../src/personal-review.mjs';
import { candidateArgs, requestTool } from './candidate-wire.mjs';

export const rankedRequest = 'Show my open tasks in one section. Put titles containing the whole word renewal or proposal first, ignoring capitalization. Within the matches and within the other tasks, sort by title. Hide completed tasks. Let me edit the search terms and switch between whole words and substrings later.';
export const rankedTitles = [
  ['Supplies', 'Buy supplies'], ['Plural', 'Review proposals'], ['Proposal', 'Send proposal'],
  ['Contract', 'Sign contract'], ['Renewal', 'Write renewal'],
];
export const rankingCriteria = { terms: ['proposal', 'renewal'], mode: 'WHOLE_WORD', ignoreCase: true };
const matchReason = 'Title matches a search term';
const regularReason = 'Title does not match a search term';
export const rankedFacts = (rank, sectionId = 'open') => ({ visible: true, sectionId,
  reason: rank === '0' ? matchReason : regularReason, clientRank: rank });
export const hiddenRankedFacts = { visible: false, sectionId: '', reason: '', clientRank: '1' };

export function rankedReply(request, currentContext, sectionId = 'open') {
  const tool = requestTool(request);
  const scenarios = tool.parameters.properties.candidate.properties.cases.items;
  const collection = (scenarios.anyOf?.[0] ?? scenarios).properties.actions.items.anyOf
    .find(({ properties }) => properties.operation.enum.includes('tasks.reviewCollection'));
  const facts = collection.properties.facts;
  assert.equal(facts.type, 'object');
  assert.deepEqual(facts.properties.clientRank.anyOf.map(part => part.type), ['null', 'string']);
  assert.match(currentContext.isolation.facts.facts, /Every hidden task has rank "1", even if its title matches/);
  const { entries, base, snapshot } = currentContext;
  const entry = entries.find(({ format }) => format === 'keir-dcm/6');
  assert.ok(entry);
  const entrypoint = 'PersonalReview', model = entry.model.digest, sample = PERSONAL_REVIEW_SAMPLE_PROJECT;
  const source = JSON.stringify({ language: 'keir/5', domain: { ...entry.domain, fingerprint: model }, entrypoint,
    name: 'client-work', params: { type: entry.params, defaults: { excludedProjects: [], ...rankingCriteria } },
    steps: [
      { id: 'included', let: { cel: '!(input.projectId in params.excludedProjects)' } },
      { id: 'shown', let: { cel: 'input.status == "OPEN" && included' } },
      { id: 'matched', let: { cel: 'matchesAny(input.title, params.terms, params.mode, params.ignoreCase)' } },
    ],
    return: { record: { visible: { cel: 'shown' }, sectionId: { cel: `shown ? "${sectionId}" : ""` },
      reason: { cel: `shown ? (matched ? "${matchReason}" : "${regularReason}") : ""` },
      clientRank: { cel: 'shown && matched ? 0 : 1' } } },
  });
  const actions = [...rankedTitles, ['Done', 'Filed proposal']].map(([id, title]) => ({ id, operation: 'tasks.reviewCollection', args: {
    projectId: sample, status: id === 'Done' ? 'COMPLETED' : 'OPEN', tags: [], hasDueDate: false, priority: 'normal',
    collection: { group: { id: sample, label: 'Example project' }, keys: {
      title, priority: 1, dueAt: null, completedAt: id === 'Done' ? Date.UTC(2027, 0, 1) : null,
    } },
  } }));
  const order = ['clientRank', 'title'].map(field => ({ field, direction: 'asc', missing: 'last' }));
  const candidate = { base, snapshot, programs: [{ model, entrypoint, source }],
    agreement: { outcomes: ['Put exact client-work title matches first.'], exclusions: ['Hide completed tasks.'] },
     view: { entrypoint, sectionField: 'sectionId', sections: [{ id: sectionId, label: 'Open' }], collection: { groupBy: null, order, limit: null } },
    cases: [{ id: 'ClientWork', initial: {}, actions,
       expected: actions.map(({ id }) => ({ step: id, facts: id === 'Done' ? hiddenRankedFacts : rankedFacts(['Proposal', 'Renewal'].includes(id) ? '0' : '1', sectionId) })),
       collectionExpected: { hidden: 1, belowCutoff: 0, groups: [{ id: sectionId, matched: 5,
        shown: ['Proposal', 'Renewal', 'Supplies', 'Plural', 'Contract'] }] } }],
  };
  return Response.json({ status: 'completed', usage: { input_tokens: 20, output_tokens: 10 }, output: [{ type: 'function_call',
    name: 'prepare_candidate', call_id: randomUUID(), arguments: JSON.stringify(candidateArgs(candidate, tool)) }] });
}
