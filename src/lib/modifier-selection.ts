import type { ModifierGroup } from "@/hooks/use-products";

export const modifierLabel = (item: ModifierGroup["items"][number]) =>
  item.price_delta ? `${item.label} (+CHF ${item.price_delta.toFixed(2)})` : item.label;

export function selectionFull(selected: string[], group: ModifierGroup, choice: string) {
  const limit = group.max_selections;
  return !!limit && !selected.includes(choice) &&
    selected.filter((value) => group.items.some((item) => modifierLabel(item) === value)).length >= limit;
}

export function toggleModifier(selected: string[], choice: string, group?: ModifierGroup, single = false) {
  if (selected.includes(choice)) return selected.filter((value) => value !== choice);
  if (group && selectionFull(selected, group, choice)) return selected;
  const retained = group && single
    ? selected.filter((value) => !group.items.some((item) => modifierLabel(item) === value))
    : selected;
  return [...retained, choice];
}

export function validModifierLimits(selected: string[], groups: ModifierGroup[]) {
  return groups.every((group) => !group.max_selections ||
    selected.filter((value) => group.items.some((item) => modifierLabel(item) === value)).length <= group.max_selections);
}