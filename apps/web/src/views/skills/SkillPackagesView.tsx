import { Route, Routes } from "react-router-dom";

import { PackageDetailPage } from "./PackageDetailPage.tsx";
import { PackageListPage } from "./PackageListPage.tsx";
import { RegisterWizard } from "./RegisterWizard.tsx";

export { listRows, skillOwnerLabel } from "./model.ts";

/**
 * Skill packages (prompt-skill-separation stage 3, D10; redesign brief):
 * the list at `/skills`, the register wizard at `/skills/new`, and one
 * package at `/skills/:name`, which slot settings and task provenance link to.
 */
export function SkillPackagesView({
  userId,
  canAdmin,
  onUnauthorized,
}: {
  userId: number;
  canAdmin: boolean;
  onUnauthorized: () => void;
}) {
  return (
    <Routes>
      <Route index element={<PackageListPage canAdmin={canAdmin} onUnauthorized={onUnauthorized} userId={userId} />} />
      <Route path="new" element={<RegisterWizard canAdmin={canAdmin} onUnauthorized={onUnauthorized} />} />
      <Route path=":name" element={<PackageDetailPage canAdmin={canAdmin} onUnauthorized={onUnauthorized} userId={userId} />} />
    </Routes>
  );
}
