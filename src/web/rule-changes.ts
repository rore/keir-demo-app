// @ts-expect-error Node's TypeScript loader requires the explicit extension for existing tests.
import { ruleChanges as sharedRuleChanges, type ComparedRules } from "../../sdk/studio/rule-changes.ts";
// @ts-expect-error Node's TypeScript loader requires the explicit extension for existing tests.
export * from "../../sdk/studio/rule-changes.ts";

export const ruleChanges = (before: ComparedRules, after: ComparedRules) => sharedRuleChanges(before, after, "Stops the action");
