import { describe, expect, it } from "vitest";
import { selectionFull, toggleModifier, validModifierLimits } from "./modifier-selection";
import type { ModifierGroup } from "@/hooks/use-products";

const group: ModifierGroup = {
  label: "Beilagen (max. 2 wählen)", multi: true, max_selections: 2,
  items: ["Pommes frites", "Spinat", "Gemüse", "Rigatoni mit Steinpilz-Rahmsosse"].map((label) => ({ label })),
};
describe("Beilagen der Spezialgerichte", () => {
  it("bietet alle vier Beilagen einzeln an", () => {
    for (const item of group.items) expect(toggleModifier([], item.label, group)).toEqual([item.label]);
  });
  it("erlaubt zwei, aber keine dritte Beilage", () => {
    const selected = toggleModifier(toggleModifier([], "Pommes frites", group), "Spinat", group);
    expect(selected).toEqual(["Pommes frites", "Spinat"]);
    expect(selectionFull(selected, group, "Gemüse")).toBe(true);
    expect(toggleModifier(selected, "Gemüse", group)).toEqual(selected);
    expect(validModifierLimits([...selected, "Gemüse"], [group])).toBe(false);
  });
  it("erlaubt Abwahl und Austausch sowie null oder eine Beilage", () => {
    const remaining = toggleModifier(["Pommes frites", "Spinat"], "Spinat", group);
    expect(toggleModifier(remaining, "Gemüse", group)).toEqual(["Pommes frites", "Gemüse"]);
    expect(validModifierLimits([], [group])).toBe(true);
    expect(validModifierLimits(remaining, [group])).toBe(true);
  });
  it("ändert bestehende Gruppen ohne Limit nicht", () => {
    const unlimited = { ...group, max_selections: undefined };
    expect(toggleModifier(["Pommes frites", "Spinat"], "Gemüse", unlimited)).toHaveLength(3);
  });
});