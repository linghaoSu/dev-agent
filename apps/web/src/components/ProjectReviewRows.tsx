import { VisualVerificationSetting } from "./VisualVerificationSetting.tsx";
import { ReviewAutoResolveSettingSection } from "./ReviewAutoResolveSettingSection.tsx";
import { ReviewViewSettingSection } from "./ReviewViewSettingSection.tsx";

export function ProjectReviewRows(props: {
  projectId: string;
  projectPath?: string;
  onUnauthorized?: (error: unknown) => void;
}) {
  return <section className="group-settings" aria-label="项目评审设置">
    <section>
      <h3>评审设置</h3>
      <p>展开一项后选择即保存，选择「继承」可恢复上层设置。</p>
      <div className="group-setting-list">
        <ReviewViewSettingSection scope="project" compact {...props} />
        <ReviewAutoResolveSettingSection scope="project" {...props} />
        <VisualVerificationSetting scope={{ kind: "project", projectId: props.projectId, ...(props.projectPath && { projectPath: props.projectPath }) }} onUnauthorized={props.onUnauthorized} />
      </div>
    </section>
  </section>;
}
