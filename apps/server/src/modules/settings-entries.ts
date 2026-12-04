/**
 * 设置的组合根（consolidation-plan-2026-11 §2.3、§4.2，阶段一 1.2）：能力模块的设置登记文件经这里交给内核的
 * settings/catalog.ts，内核目录不直接引用模块。边界检查把它和 modules/index.ts 一样当作组合根。
 *
 * 为什么不并进 modules/index.ts：modules/index.ts 引用模块入口，入口引用路由，路由又引回设置注册表——
 * settings/catalog.ts → modules/index.ts → review-view/index.ts → review-view/http/settings.ts
 * → http/settings-effective.ts → settings/catalog.ts。catalog.ts 在顶层构造 settingsRegistry；从 app.ts 一侧开始加载时，
 * catalog.ts 会在 modules/index.ts 求值完成之前读它导出的登记表，落进暂时性死区（TDZ）抛 ReferenceError。
 *
 * 所以本文件只允许 import 各模块的登记文件（modules/<模块>/settings-entries.ts），登记文件只引内核的
 * 设置类型、部署层工具与默认值常量，不引路由或模块入口，保证这条链上没有环。
 * 项目画像的登记文件（settings/entries/profile.ts）随画像接入组合根（P2）搬来。
 */
export { reviewViewSettings } from "./review-view/settings-entries.ts";
