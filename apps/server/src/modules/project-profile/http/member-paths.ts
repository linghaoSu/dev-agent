import type { AuthenticatedGitLabUser } from "../../../http/gitlab-user-auth.ts";
import type { ViewerAccess } from "./project-dependency.ts";

interface MemberPaths { paths?: ViewerAccess["paths"]; pending?: boolean }

/** Display only, after authorization. Only the directory's background follow-up can wait longer. */
export async function memberPaths(
  user?: AuthenticatedGitLabUser,
  viewerAccess?: (user: AuthenticatedGitLabUser) => Promise<ViewerAccess>,
  followup = false,
): Promise<MemberPaths> {
  if (!user || !viewerAccess) return {};
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      viewerAccess(user).then(({ paths }) => ({ paths })),
      new Promise<MemberPaths>((resolve) => {
        timer = setTimeout(() => resolve(followup ? {} : { pending: true }), followup ? 20_000 : 1_500);
      }),
    ]);
  } catch {
    return {};
  } finally {
    clearTimeout(timer);
  }
}
