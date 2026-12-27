import { createCompiler as compiler } from '../sdk/compiler.mjs';
import { definitionForPins } from './extension-catalog.mjs';

export * from '../sdk/compiler.mjs';
export const createCompiler = (options, seams) => compiler(options, { ...seams, definitionForPins });
