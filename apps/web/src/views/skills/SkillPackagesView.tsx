import { useState } from "react";
import { Route, Routes } from "react-router-dom";

import { PackageDetailPage } from "./PackageDetailPage.tsx";
import { PackageListPage, type CatalogReturn } from "./PackageListPage.tsx";
import { RegisterWizard } from "./RegisterWizard.tsx";

export { listRows, skillOwnerLabel } from "./model.ts";

/**
 * Skill packages (prompt-skill-separation stage 3, D10; redesign brief):
 * the list at `/skills`, the register wizard at `/skills/new`, and one
 * package at `/skills/:name`, which slot settings and task provenance link to.
 */
interface SkillPackagesProps {
  userId: number;
  canAdmin: boolean;
  onUnauthorized: () => void;
}

export function SkillPackagesView(props: SkillPackagesProps) {
  return <SkillRoutes key={`${props.userId}:${props.canAdmin}`} {...props} />;
}

function SkillRoutes({ userId, canAdmin, onUnauthorized }: SkillPackagesProps) {
  // Only for the current visit to Skills. No search text in URLs, history state or storage.
  const [catalog, remember] = useState<CatalogReturn>();
  const registered = (name?: string) => remember(name
    ? { owner: "all", text: "", attentionOnly: false, target: `package:${name}` }
    : undefined);
  const detailProps = { canAdmin, onUnauthorized, userId };
  return (
    <Routes>
      <Route index element={<PackageListPage canAdmin={canAdmin} onUnauthorized={onUnauthorized} userId={userId}
        catalog={catalog} remember={remember} />} />
      <Route path="new" element={<RegisterWizard canAdmin={canAdmin} onUnauthorized={onUnauthorized} onRegistered={registered} />} />
      <Route path="package/:name" element={<PackageDetailPage {...detailProps} />} />
      <Route path=":name" element={<PackageDetailPage {...detailProps} />} />
    </Routes>
  );
}
