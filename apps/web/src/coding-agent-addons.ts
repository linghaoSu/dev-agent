import { createContext, useContext } from "react";
import { PREFERENCE_AGENTS, type AuthSession } from "./api.ts";

export const CodingAgentAddons = createContext<NonNullable<AuthSession["codingAgentAddons"]>>([]);

export function useAgentNames() {
  const addons = useContext(CodingAgentAddons);
  return [...PREFERENCE_AGENTS, ...addons.map(addon => addon.id)];
}
