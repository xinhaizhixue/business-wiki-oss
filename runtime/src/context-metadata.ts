import type { KnowledgeApplicability } from "./contracts.js";

export function excludesActions(app: KnowledgeApplicability, actions: string[]): boolean {
  const relevant = app.actions.length ? actions.filter(id => app.actions.some(item => item.id === id)) : actions;
  return relevant.length > 0 && relevant.every(id => app.excluded_actions.includes(id));
}

export function contextMetadata(value: KnowledgeApplicability | undefined): KnowledgeApplicability | null {
  if (!value || value.version !== 1 || typeof value.required !== "boolean") return null;
  if (
    ![
      value.subjects,
      value.actions,
      value.excluded_subjects,
      value.excluded_actions,
      value.environments,
      value.conditions,
      value.requires,
      value.supersedes,
      value.conflicts,
      value.evidence,
    ].every(Array.isArray)
  )
    return null;
  if (
    ![
      value.excluded_subjects,
      value.excluded_actions,
      value.environments,
      value.conditions,
      value.requires,
      value.supersedes,
      value.conflicts,
    ].every((items) => items.every((item) => typeof item === "string"))
  )
    return null;
  if (
    !value.evidence.length ||
    !value.evidence.every((item) => item && typeof item.source_id === "string" && typeof item.locator === "string")
  )
    return null;
  if (
    !value.subjects.every(
      (item) =>
        item &&
        typeof item.id === "string" &&
        Array.isArray(item.aliases) &&
        item.aliases.every((alias) => typeof alias === "string"),
    ) ||
    !value.actions.every(
      (item) =>
        item &&
        typeof item.id === "string" &&
        Array.isArray(item.aliases) &&
        item.aliases.every((alias) => typeof alias === "string"),
    )
  )
    return null;
  return value;
}
