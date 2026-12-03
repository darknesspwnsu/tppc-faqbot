import { ComponentType } from "discord.js";

export function componentsOf(payload, type) {
  const result = [];
  function visit(value) {
    const component = typeof value.toJSON === "function" ? value.toJSON() : value;
    if (component.type === type) result.push(component);
    for (const child of component.components || []) visit(child);
    if (component.accessory) visit(component.accessory);
  }
  for (const component of payload.components || []) visit(component);
  return result;
}

export const textOf = payload => componentsOf(payload, ComponentType.TextDisplay).map(component => component.content).join("\n");
export const buttonsOf = payload => componentsOf(payload, ComponentType.Button);
