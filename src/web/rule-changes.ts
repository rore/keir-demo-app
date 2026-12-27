import { ruleChanges as sharedRuleChanges, type ComparedRules } from "@keir/authoring/studio/rule-changes";
export * from "@keir/authoring/studio/rule-changes";

export const ruleChanges = (before: ComparedRules, after: ComparedRules) => sharedRuleChanges(before, after, "Stops the action");
