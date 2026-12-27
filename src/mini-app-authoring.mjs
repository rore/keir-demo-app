import { admissionModel as admit } from './extension-catalog.mjs';
import { PREPARED_MINI_APP as kind } from './mini-app-preparation.mjs';
import { miniAppAuthoringHandler as handler } from '../sdk/mini-app-authoring.mjs';

export * from '../sdk/mini-app-authoring.mjs';
export const miniAppAuthoringHandler = (packet, options) => handler(packet, { ...options, admit, kind });
