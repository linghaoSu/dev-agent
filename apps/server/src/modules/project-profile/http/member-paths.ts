import type { AuthenticatedGitLabUser } from "../../../http/gitlab-user-auth.ts";
import type { ViewerAccess } from "./project-dependency.ts";

/** Display only, after authorization. Never block an already readable project on a full membership scan. */
export async function memberPaths(
  user?: AuthenticatedGitLabUser,
  viewerAccess?: (user: AuthenticatedGitLabUser) => Promise<ViewerAccess>,
) {
  if (!user || !viewerAccess) return undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      viewerAccess(user).then((access) => access.paths),
      new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), 1500); }),
    ]);
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}
