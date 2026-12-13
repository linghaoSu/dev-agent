import type { AuthenticatedGitLabUser } from "../../../http/gitlab-user-auth.ts";
import type { ViewerAccess } from "./project-dependency.ts";

interface MemberPaths { paths?: ViewerAccess["paths"]; pending?: boolean }

/** Display only, after authorization. Never block an already readable project on a full membership scan. */
export async function memberPaths(
  user?: AuthenticatedGitLabUser,
  viewerAccess?: (user: AuthenticatedGitLabUser) => Promise<ViewerAccess>,
): Promise<MemberPaths> {
  if (!user || !viewerAccess) return {};
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      viewerAccess(user).then(({ paths }) => ({ paths })),
      new Promise<MemberPaths>((resolve) => { timer = setTimeout(() => resolve({ pending: true }), 1500); }),
    ]);
  } catch {
    return {};
  } finally {
    clearTimeout(timer);
  }
}
