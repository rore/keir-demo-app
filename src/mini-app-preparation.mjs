import { admissionModel as admit } from './extension-catalog.mjs';
import { preparePublishedMiniApp as prepare, admitPublishedMiniApp as read } from '@keir/authoring/mini-app-preparation';

export * from '@keir/authoring/mini-app-preparation';
export const PREPARED_MINI_APP = 'daymark.prepared-mini-app/1';
export const preparePublishedMiniApp = (candidate, options) => prepare(candidate, { ...options, admit });
export const admitPublishedMiniApp = (programs, artifacts, resolve, registered, params) => read(programs, artifacts, resolve, registered, admit, params);
