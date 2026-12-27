import { createCompiler as compiler } from '@keir/authoring/compiler';
import { definitionForPins } from './extension-catalog.mjs';

export * from '@keir/authoring/compiler';
export const createCompiler = (options, seams) => compiler(options, { ...seams, definitionForPins });
