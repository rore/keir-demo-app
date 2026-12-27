import { admissionModel as admit } from './extension-catalog.mjs';
import { PREPARED_MINI_APP as kind } from './mini-app-preparation.mjs';
import { miniAppAuthoringHandler as handler } from '@keir/authoring/mini-app-authoring';

export * from '@keir/authoring/mini-app-authoring';
export const miniAppAuthoringHandler = (packet, options) => handler(packet, { ...options, admit, kind });
