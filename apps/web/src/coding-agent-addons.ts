import { createContext, useContext } from "react";
import { PREFERENCE_AGENTS, type AuthSession, type ConsoleAddon } from "./api.ts";

export const CodingAgentAddons = createContext<NonNullable<AuthSession["codingAgentAddons"]>>([]);

export function useAgentNames() {
  const addons = useContext(CodingAgentAddons);
  return [...PREFERENCE_AGENTS, ...addons.map(addon => addon.id)];
}

/** The form understands only these methods. New or uninstalled addons must not default to a key field. */
export function addonLoginMethods(addon?: ConsoleAddon): ConsoleAddon["login"] {
  if (!addon || !Array.isArray(addon.login)) return [];
  return addon.login.filter(method => method === "interactive" || method === "json" || method === "apikey");
}
