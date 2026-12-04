/**
 * 能力模块的注册形态（consolidation-plan-2026-11 §2.3）。
 * 每个能力模块对外只导出一个 CapabilityModule；内核定义类型、不出现模块名，组合根（modules/index.ts，M6d 建立）
 * 是唯一列出模块的地方。将替换 app.ts 里审查视图 / 画像的 register*Routes 与按需查询装配、
 * index.ts 里画像调度（startProfileHarvestScheduler 等）、输出侧过滤与符号扫描（symbolScanIndex）的装配。
 * 平台把同一份 ModulePorts 交给模块的每个入口：registerRoutes、start、评审结果输入的钩子、提示词片段提供方
 * （都作为参数传入，M3 定）。模块不自己保存端口，也不经模块级变量在入口之间传递。
 * 阶段一 1.2 M1 定义类型；M7c 起接线：平台实现是 module-ports.ts 的 createModulePorts，组合根 modules/index.ts 按本类型列出模块，
 * app.ts 把同一份端口交给各模块的 registerRoutes 与 start。modelCredentials 自 P2-1 起必填，settings 自整理期退出漏项 X3 起必填。
 */
import type { FastifyInstance } from "fastify";

import type { ContainerExecutionPort } from "./container-exec.ts";
import type { GitLabAccessPort, ModelCredentialPort } from "./gitlab-access.ts";
import type { CodeImpactProvider, InterfaceChangeImpactProvider, PromptContextProvider } from "./review-context.ts";
import type { ReviewLifecycleHooks } from "./review-lifecycle.ts";
import type { RetentionRule, SettingDefinition, SettingsReadPort, StorageAreaPort } from "./settings-retention.ts";
import type { TaskEnqueuePort } from "./task-enqueue.ts";
import type { TaskConsoleHooks, TaskHandler } from "./task-handler.ts";

/** 平台交给模块的端口实现（模块 → 平台方向）。 */
export interface ModulePorts {
  tasks: TaskEnqueuePort;
  containers: ContainerExecutionPort;
  gitlab: GitLabAccessPort;
  /**
   * 模型凭证（P2-1 起必填，平台实现在 model-credentials.ts）。模块只经 module-port-access.ts 的 modelCredentialsOf 取用：
   * 用例常用 `as ModulePorts` 拼出不完整的假端口，类型拦不住缺失，取用函数缺失即抛明确错误；不得用非空断言。
   */
  modelCredentials: ModelCredentialPort;
  /**
   * 设置读侧（consolidation-plan-2026-11「1.2 的 MR 拆分」M7 行，整理期退出漏项 X3 补上并改回必填；平台实现在 settings/read-port.ts）：
   * 按注册表 key 读某作用域的生效值与来源。模块只经 module-port-access.ts 的 settingsOf 取用（缺失即抛明确错误），不得用非空断言。
   * 目前只能读画像存在项目上的设置，读别的 key 会抛出说明原因的错误。
   */
  settings: SettingsReadPort;
  storage: StorageAreaPort;
  log(message: string): void;
}

export interface CapabilityModule {
  /** 模块标识，与设置注册表的 SettingOwner 取值一致。 */
  key: string;
  settings?: readonly SettingDefinition[];
  retention?: readonly RetentionRule[];
  /** 评审结果输入：平台 → 模块。 */
  reviewLifecycle?: ReviewLifecycleHooks;
  /** 评审上下文：核心流程 → 模块；codeImpact、interfaceChangeImpact 全部模块合计各至多一个。 */
  reviewContext?: { prompt?: PromptContextProvider; codeImpact?: CodeImpactProvider; interfaceChangeImpact?: InterfaceChangeImpactProvider };
  registerRoutes?(fastify: FastifyInstance, ports: ModulePorts): void;
  /** 启动调度器、清理器等；返回停止函数。 */
  start?(ports: ModulePorts): () => void;
  /**
   * 模块注册的任务处理器（阶段一 1.3）。目前平台不读这个字段：注册入口是组合根 modules/index.ts 的 moduleTaskHandlers()，
   * 它交给 index.ts 建注册表（task-handlers.ts）；worker 在 index.ts 里构造，拿不到 app.ts 装配的模块实例。
   */
  taskHandlers?: readonly TaskHandler[];
  /**
   * 模块任务在控制台的展示与单独取消。目前平台不读这个字段：注册入口是组合根 modules/index.ts 的 moduleTaskConsoleHooks()，
   * 交给 app.ts 建控制台钩子表（task-handlers.ts 的 createTaskConsoleRegistry）。
   */
  taskConsole?: readonly TaskConsoleHooks[];
}
