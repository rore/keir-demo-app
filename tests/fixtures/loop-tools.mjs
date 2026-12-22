import { AuthoringError } from '../../src/authoring-provider.mjs';
import { TASK_HOOKS } from '../../src/extension-catalog.mjs';
import { clarificationTool as clarify, runAuthoringTurn as runKeirTurn } from '../../src/keir-authoring-agent.mjs';

// Several read and offer tools that exercise the shared turn loop. The app does not load them.
export { createAuthoringState } from '../../src/keir-authoring-agent.mjs';
const string = { type: 'string' };
export const tool = (name, description, properties) => ({ name, description,
  parameters: { type: 'object', properties, required: Object.keys(properties), additionalProperties: false } });
export const discoverTool = tool('discover_catalog', 'Discover the approved contract, limits and exact current draft.', {});
const discoverProjectsTool = tool('discover_projects', 'Page owned project IDs/names. before: empty or exact next cursor.', { before: string });
export const AUTHORING_TOOLS = Object.freeze([
  discoverTool,
  discoverProjectsTool,
  tool('discover_customizations', 'Page OTHER owned saved items; names are labels. before: empty or exact next cursor.', { before: string }),
  tool('inspect_customization', 'Read exact owned draft/approval/selection behavior and check evidence; never retargets.', { extensionId: string }),
  tool('search_tasks', 'Read bounded owned-project tasks. Empty filters sample that project. Notes opt-in only.', {
    projectId: string, query: string, tag: string, after: string, includeNotes: Object.freeze({ type: 'string', enum: ['yes', 'no'] }),
  }),
  tool('offer_customization', 'Offer Open for an inspected owned item; no replay, retargeting, preparation or activation.', { extensionId: string }),
  clarify,
  tool('offer_proposal', 'Offer exact source and independent examples for the opened item. Nothing is saved or checked until human confirmation.', {
    hookId: { type: 'string', enum: TASK_HOOKS }, sourceJson: string, cases: { type: 'array', items: string, minItems: 1, maxItems: 8 },
    expectedDraftVersion: { type: 'integer', minimum: 0 }, summary: string,
  }),
]);

const fail = code => { throw new AuthoringError(code); };
const token = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);
const read = (method, validate, value) => ({
  readOnly: true,
  async run(host, args) {
    if (!validate(args) || typeof host[method] !== 'function') fail('INVALID_TOOL_ARGUMENTS');
    return { output: await host[method](value(args)) };
  },
});
const discoverProjectsHandler = read('projects', args => args.before.length <= 2048, args => args.before);
export const discoverHandler = { readOnly: true, run: async host => ({ output: await host.discover() }) };
const hostTools = {
  discover_catalog: discoverHandler,
  offer_proposal: { invalidOfferCode: 'PERSONAL_OFFER_INVALID', run(host, args, { draft }) {
    const text = (value, max) => typeof value === 'string' && value.isWellFormed() && value.trim() && Buffer.byteLength(value) <= max;
    if (args.expectedDraftVersion !== draft.draftVersion || !text(args.sourceJson, 16384) || !text(args.summary, 2048)
        || !Array.isArray(args.cases) || args.cases.length < 1 || args.cases.length > 8
        || args.cases.some(value => !text(value, 49152)) || Buffer.byteLength(JSON.stringify(args.cases)) > 49152)
      fail('INVALID_TOOL_ARGUMENTS');
    const proposal = { ...args, ...host.offerPins(args.hookId) };
    return { event: { result: { status: 'AWAITING_USER' }, terminal: {
      status: 'AWAITING_USER', proposal, message: args.summary,
    } } };
  } },
  discover_projects: discoverProjectsHandler,
  discover_customizations: read('customizations', args => args.before.length <= 2048, args => args.before),
  inspect_customization: read('inspectCustomization', args => token(args.extensionId), args => args.extensionId),
  search_tasks: read('tasks', args => token(args.projectId) && args.query.isWellFormed() && args.query.length <= 120
    && args.tag.isWellFormed() && args.tag.length <= 128 && args.after.length <= 2048, args => ({ ...args })),
  offer_customization: {
    readOnly: true,
    async run(host, { extensionId }) {
      if (!token(extensionId) || typeof host.offerCustomization !== 'function') fail('INVALID_TOOL_ARGUMENTS');
      const offered = await host.offerCustomization(extensionId);
      if (!offered || typeof offered !== 'object' || Array.isArray(offered) || Object.keys(offered).length !== 2 || offered.extensionId !== extensionId
          || typeof offered.name !== 'string' || !offered.name.isWellFormed() || !offered.name.trim() || Buffer.byteLength(offered.name) > 1024) fail('HOST_RESULT_INVALID');
      const result = { status: 'AWAITING_USER', openCustomization: offered };
      return { event: { result, terminal: { ...result, message: 'Open this customization to review or change it. Your current conversation is kept; opening it does not change what runs.' } } };
    },
  },
};

export function runAuthoringTurn(options) {
  return runKeirTurn({ instructions: 'Use only the supplied test tools.', ...options, tools: AUTHORING_TOOLS, hostTools });
}
