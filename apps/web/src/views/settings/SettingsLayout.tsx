import { useCallback, useEffect, useState } from "react";
import { Outlet, useOutletContext } from "react-router-dom";

import { fetchAuthSources, fetchRunners, type AuthSourcesOverview, type RunnerStatusResponse } from "../../api.ts";
import type { ApprovalActorFilter } from "../../task-status.ts";
import type { ThemeMode } from "../../hooks.ts";

export interface SettingsContext {
  approvalNotificationsEnabled: boolean;
  approvalNotificationScope: ApprovalActorFilter;
  canManageAgentAuth: boolean;
  canWriteCredentials?: boolean;
  /** The server has a skill package registry, so slot bindings can be edited. */
  skillRegistryEnabled: boolean;
  gitlabUserId?: number;
  gitlabUsername?: string;
  runnersRefreshToken: number;
  theme: ThemeMode;
  overview: AuthSourcesOverview | null;
  overviewError: string | null;
  /** Null until the first `GET /api/runners` settles — "unknown", not "absent". */
  runners: RunnerStatusResponse | null;
  runnersError: string | null;
  readOnly: boolean;
  onReloadOverview: () => void;
  /** Re-reads the runner status after a write that changes the default agent. */
  onReloadRunners: () => void;
  onApprovalNotificationsChange: (enabled: boolean) => void;
  onApprovalNotificationScopeChange: (scope: ApprovalActorFilter) => void;
  onToggleTheme: () => void;
  onUnauthorized?: (error: unknown) => void;
}

export function useSettingsContext(): SettingsContext {
  return useOutletContext<SettingsContext>();
}

/**
 * Shell for the three settings sub-pages.
 *
 * Owns the single `GET /api/auth-sources` and `GET /api/runners` reads: the
 * Runner cards, the 认证来源 section and the 运行偏好 block all consume them,
 * and independent fetches would let the same badge disagree with itself on the
 * same screen. Keeping them here also survives navigation between the
 * sub-pages.
 */
export function SettingsLayout({
  approvalNotificationsEnabled,
  approvalNotificationScope,
  canManageAgentAuth,
  canWriteCredentials = false,
  skillRegistryEnabled = false,
  gitlabUserId,
  gitlabUsername,
  runnersRefreshToken,
  theme,
  onApprovalNotificationsChange,
  onApprovalNotificationScopeChange,
  onToggleTheme,
  onUnauthorized,
}: {
  approvalNotificationsEnabled: boolean;
  approvalNotificationScope: ApprovalActorFilter;
  canManageAgentAuth: boolean;
  canWriteCredentials?: boolean;
  skillRegistryEnabled?: boolean;
  gitlabUserId?: number;
  gitlabUsername?: string;
  runnersRefreshToken: number;
  theme: ThemeMode;
  onApprovalNotificationsChange: (enabled: boolean) => void;
  onApprovalNotificationScopeChange: (scope: ApprovalActorFilter) => void;
  onToggleTheme: () => void;
  onUnauthorized?: (error: unknown) => void;
}) {
  const [overview, setOverview] = useState<AuthSourcesOverview | null>(null);
  const [overviewError, setOverviewError] = useState<string | null>(null);
  const [runners, setRunners] = useState<RunnerStatusResponse | null>(null);
  const [runnersError, setRunnersError] = useState<string | null>(null);
  const [overviewBump, setOverviewBump] = useState(0);
  // Bumped by a write that changes the default agent, so the runner cards and
  // the preference block stop disagreeing about it on the same screen.
  const [runnerBump, setRunnerBump] = useState(0);

  const reloadOverview = useCallback(() => {
    let cancelled = false;
    void fetchAuthSources()
      .then((data) => {
        if (cancelled) return;
        setOverview(data);
        setOverviewError(null);
      })
      .catch((caught: unknown) => {
        if (cancelled) return;
        setOverview(null);
        setOverviewError(caught instanceof Error ? caught.message : String(caught));
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => reloadOverview(), [reloadOverview, runnersRefreshToken, overviewBump]);

  useEffect(() => {
    let cancelled = false;
    void fetchRunners()
      .then((data) => {
        if (cancelled) return;
        setRunners(data);
        setRunnersError(null);
      })
      .catch((caught: unknown) => {
        if (cancelled) return;
        // The status is now UNKNOWN, not "the previous answer": a consumer that
        // kept the stale object would present a guess as a fact.
        setRunners(null);
        setRunnersError(caught instanceof Error ? caught.message : String(caught));
      });
    return () => {
      cancelled = true;
    };
  }, [runnersRefreshToken, runnerBump]);

  // The server decides read-only (it knows the allowlist); the session flag is
  // only a second signal, so a manager whose session claim is stale still gets
  // the honest answer from the resource itself.
  const readOnly = overview ? overview.readOnly || !canManageAgentAuth : !canManageAgentAuth;

  const context: SettingsContext = {
    approvalNotificationsEnabled,
    approvalNotificationScope,
    canManageAgentAuth,
    canWriteCredentials,
    skillRegistryEnabled,
    ...(gitlabUserId !== undefined ? { gitlabUserId } : {}),
    ...(gitlabUsername !== undefined ? { gitlabUsername } : {}),
    runnersRefreshToken,
    theme,
    overview,
    overviewError,
    runners,
    runnersError,
    readOnly,
    onReloadOverview: () => setOverviewBump((current) => current + 1),
    onReloadRunners: () => setRunnerBump((current) => current + 1),
    onApprovalNotificationsChange,
    onApprovalNotificationScopeChange,
    onToggleTheme,
    ...(onUnauthorized ? { onUnauthorized } : {}),
  };

  return (
    <div className="settings-view">
      <Outlet context={context} />
    </div>
  );
}
