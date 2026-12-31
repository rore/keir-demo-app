export { candidateArgs } from '../../src/mini-app-authoring.mjs';
// The scripted provider receives the tool in its native request shape.
export const requestTool = request => request.tools.find(({ name }) => name === 'prepare_candidate');
// The tool writes program text in one fixed form, so an expected program uses the same form.
export const programSource = ({ domain, entrypoint, name, steps, return: result }) => JSON.stringify({ language: 'keir/5',
  domain: { id: domain.id, version: domain.version, fingerprint: domain.fingerprint }, entrypoint, name,
  steps: steps.map(({ id, call, args, when, ...step }) => call === undefined ? { id, ...step }
    : { id, call, args, ...(when && { when }), ...step }), return: result });
