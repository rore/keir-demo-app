import { admissionModel as admit } from './extension-catalog.mjs';
import { preparePublishedMiniApp as prepare, admitPublishedMiniApp as read } from '../sdk/mini-app-preparation.mjs';

export * from '../sdk/mini-app-preparation.mjs';
export const PREPARED_MINI_APP = 'daymark.prepared-mini-app/1';
export const preparePublishedMiniApp = (candidate, options) => prepare(candidate, { ...options, admit });
export const admitPublishedMiniApp = (programs, artifacts, resolve, registered) => read(programs, artifacts, resolve, registered, admit);
