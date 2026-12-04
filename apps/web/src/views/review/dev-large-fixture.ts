/**
 * §18.13 dev sample `sample-large`: a large batched view shaped like the one
 * that prompted the group drill-down (the grouped sample — 14 groups, 75 units,
 * 527 hunks of which 20 are generated, 23 test-only units, 10 one-hunk units).
 * Only the shape is copied: titles, paths and code are invented, so no
 * production data lives here. Deterministic, built in memory.
 */
import type { DiffFile, DiffHunk, DiffLine, NormalizedReviewView, NormalizedUnit, ReviewGroup, SelfAssessmentLevel, UnitRole } from "@ci-agent/shared";

type Kind = UnitRole | "test";

interface UnitSpec {
  title: string;
  kind: Kind;
  hunks: number;
  level: SelfAssessmentLevel;
  /** `group.unit`, 1-based: units read before this one. */
  dependsOn?: string[];
  conflict?: boolean;
  risk?: "subtle" | "breaking" | "race" | "perf";
}

interface GroupSpec {
  title: string;
  summary: string;
  dir: string;
  units: UnitSpec[];
}

const u = (title: string, kind: Kind, hunks: number, level: SelfAssessmentLevel = "clean", extra: Partial<UnitSpec> = {}): UnitSpec => ({ title, kind, hunks, level, ...extra });

/** 13 agent groups, 74 units, 507 hunks (24 units of ≤ 3 hunks, 10 of one). */
export const LARGE_GROUPS: GroupSpec[] = [
  {
    title: "配置项与特性开关",
    summary: "新增改写开关与沙箱配置项，默认关闭；其余组都从这里读取开关。",
    dir: "src/config",
    units: [
      u("新增 rewrite.enabled 开关，默认关闭", "core", 9),
      u("沙箱配置项改为分层合并", "core", 12, "concern"),
      u("配置 schema 补充新字段说明", "mechanical", 3),
      u("开关读取改走统一的 settings 入口", "wiring", 6),
      u("配置合并的单元测试", "test", 5),
    ],
  },
  {
    title: "命令解析器重写",
    summary: "把手写的分词器换成基于状态机的解析器，保留旧的 AST 形状。",
    dir: "src/parser",
    units: [
      u("分词改为状态机，支持多行续行", "core", 24, "concern", { dependsOn: ["1.4"], risk: "subtle" }),
      u("AST 节点补充源码位置", "core", 11),
      u("管道与重定向的解析拆成独立函数", "core", 9),
      u("旧解析器入口改为调用新实现", "wiring", 4, "clean", { dependsOn: ["2.1"] }),
      u("错误信息带上列号", "mechanical", 1),
      u("解析器对外类型重新导出", "mechanical", 1),
      u("状态机分词的单元测试", "test", 14, "clean", { dependsOn: ["2.1"] }),
      u("多行续行的回归用例", "test", 3, "clean", { dependsOn: ["2.1"] }),
    ],
  },
  {
    title: "Shell 引用与转义",
    summary: "统一单双引号与反斜杠的处理，修复引号内变量展开的边界。",
    dir: "src/shell",
    units: [
      u("引号内变量展开遵循 POSIX 规则", "core", 21, "defect", { dependsOn: ["2.1"], conflict: true }),
      u("反斜杠转义集中到 escape()", "core", 8, "clean", { dependsOn: ["2.3"] }),
      u("$'…' ANSI-C 引用的支持", "core", 7, "concern"),
      u("调用方改用新的 quote()", "wiring", 10),
      u("转义表格式化", "mechanical", 1),
      u("引号展开的单元测试", "test", 9, "clean", { dependsOn: ["3.1"] }),
      u("更新测试覆盖限定改写，但遗漏 Shell 引用边界", "test", 3, "concern", { dependsOn: ["3.1"] }),
    ],
  },
  {
    title: "限定改写规则",
    summary: "改写只作用于白名单命令，参数位置受限；拒绝时给出原因。",
    dir: "src/rewrite",
    units: [
      u("改写只作用于白名单命令", "core", 20, "concern", { dependsOn: ["1.1", "2.1"] }),
      u("参数位置限定，越界拒绝改写", "core", 12, "defect", { dependsOn: ["3.1"], risk: "breaking" }),
      u("拒绝原因写进结果对象", "core", 6, "clean", { dependsOn: ["4.1"] }),
      u("规则表从 JSON 加载", "wiring", 7, "clean", { dependsOn: ["1.4"] }),
      u("规则表字段重命名", "mechanical", 1),
      u("白名单规则的单元测试", "test", 10, "clean", { dependsOn: ["4.1"] }),
      u("参数限定的单元测试", "test", 8, "clean", { dependsOn: ["4.2"] }),
      u("拒绝原因的快照更新", "test", 3, "clean", { dependsOn: ["4.3"] }),
    ],
  },
  {
    title: "执行沙箱",
    summary: "子进程放进受限环境执行，超时与输出上限统一处理。",
    dir: "src/sandbox",
    units: [
      u("子进程改为在受限环境里执行", "core", 21, "concern", { dependsOn: ["1.2", "4.1"], risk: "race" }),
      u("超时与输出上限统一处理", "core", 9, "clean", { dependsOn: ["5.1"] }),
      u("环境变量白名单", "core", 6, "concern", { dependsOn: ["1.2"] }),
      u("沙箱启动参数接线", "wiring", 5, "clean", { dependsOn: ["5.1"] }),
      u("沙箱超时的单元测试", "test", 7, "clean", { dependsOn: ["5.2"] }),
      u("环境变量白名单的单元测试", "test", 2, "clean", { dependsOn: ["5.3"] }),
    ],
  },
  {
    title: "会话状态存储",
    summary: "会话历史改存 SQLite，旧的 JSON 文件在首次启动时迁移。",
    dir: "src/session",
    units: [
      u("会话历史改存 SQLite", "core", 18, "concern", { dependsOn: ["1.2"] }),
      u("写入改为批量事务", "core", 8, "clean", { dependsOn: ["6.1"], risk: "perf" }),
      u("读取接口保持旧签名", "wiring", 6, "clean", { dependsOn: ["6.1"] }),
      u("存储路径常量提取", "mechanical", 1),
      u("会话存储的单元测试", "test", 11, "clean", { dependsOn: ["6.1"] }),
      u("批量事务的单元测试", "test", 3, "clean", { dependsOn: ["6.2"] }),
    ],
  },
  {
    title: "插件加载",
    summary: "插件按清单懒加载，加载失败不再中断主流程。",
    dir: "src/plugins",
    units: [
      u("插件按清单懒加载", "core", 10, "clean", { dependsOn: ["1.4"] }),
      u("加载失败降级为警告", "core", 5, "concern", { dependsOn: ["7.1"] }),
      u("插件可以注册改写规则", "wiring", 6, "clean", { dependsOn: ["4.4", "7.1"] }),
      u("清单类型补全", "mechanical", 2),
      u("插件懒加载的单元测试", "test", 6, "clean", { dependsOn: ["7.1"] }),
    ],
  },
  {
    title: "输出渲染",
    summary: "终端输出改为流式渲染，被拒绝的改写在输出里标注原因。",
    dir: "src/render",
    units: [
      u("终端输出改为流式渲染", "core", 13, "clean", { dependsOn: ["5.2"] }),
      u("被拒绝的改写标注原因", "core", 6, "clean", { dependsOn: ["4.3"] }),
      u("颜色主题读取配置", "wiring", 4, "clean", { dependsOn: ["1.4"] }),
      u("渲染器文件拆分", "mechanical", 8),
      u("宽字符截断修正", "core", 1, "clean"),
      u("流式渲染的快照测试", "test", 9, "clean", { dependsOn: ["8.1"] }),
    ],
  },
  {
    title: "遥测与日志",
    summary: "改写与沙箱事件记入结构化日志，遥测默认不上传命令原文。",
    dir: "src/telemetry",
    units: [
      u("改写事件记入结构化日志", "wiring", 7, "clean", { dependsOn: ["4.1"] }),
      u("遥测不再上传命令原文", "core", 3, "concern", { dependsOn: ["9.1"] }),
      u("日志字段重命名", "mechanical", 1),
      u("日志脱敏的单元测试", "test", 3, "clean", { dependsOn: ["9.2"] }),
    ],
  },
  {
    title: "CLI 入口与参数",
    summary: "新增 --rewrite 与 --sandbox 参数，帮助文本同步更新。",
    dir: "src/cli",
    units: [
      u("新增 --rewrite 参数", "wiring", 8, "clean", { dependsOn: ["4.1", "1.1"] }),
      u("新增 --sandbox 参数", "wiring", 6, "clean", { dependsOn: ["5.4"] }),
      u("帮助文本更新", "mechanical", 3),
      u("参数解析的错误码调整", "core", 2, "concern"),
      u("CLI 参数的单元测试", "test", 5, "clean", { dependsOn: ["10.1"] }),
    ],
  },
  {
    title: "端到端回归用例",
    summary: "补充改写、沙箱和会话的端到端用例。",
    dir: "tests/e2e",
    units: [
      u("改写白名单的端到端用例", "test", 12, "clean", { dependsOn: ["4.1"] }),
      u("沙箱超时的端到端用例", "test", 8, "clean", { dependsOn: ["5.2"] }),
      u("会话迁移的端到端用例", "test", 6, "clean", { dependsOn: ["13.1"] }),
      u("插件加载失败的端到端用例", "test", 3, "clean", { dependsOn: ["7.2"] }),
      u("流式输出的端到端用例", "test", 3, "clean", { dependsOn: ["8.1"] }),
      u("CLI 参数组合的端到端用例", "test", 1, "clean", { dependsOn: ["10.1"] }),
    ],
  },
  {
    title: "文档",
    summary: "用户文档补充改写规则与沙箱的说明。",
    dir: "docs",
    units: [
      u("改写规则的用户文档", "mechanical", 7),
      u("沙箱配置的用户文档", "mechanical", 5),
      u("变更日志", "mechanical", 1),
    ],
  },
  {
    title: "迁移脚本",
    summary: "首次启动把旧的 JSON 会话迁入 SQLite，失败时保留原文件。",
    dir: "src/migrate",
    units: [
      u("JSON 会话迁入 SQLite", "core", 12, "concern", { dependsOn: ["6.1"] }),
      u("迁移失败保留原文件", "core", 5, "clean", { dependsOn: ["13.1"] }),
      u("迁移进度输出", "wiring", 3, "clean", { dependsOn: ["13.1"] }),
      u("迁移版本号常量", "mechanical", 1),
      u("迁移脚本的单元测试", "test", 7, "clean", { dependsOn: ["13.1"] }),
    ],
  },
];

const GENERATED_HUNKS = 20;

function slug(index: number): string {
  return `part${index + 1}`;
}

function hunkLines(start: number, seed: number): DiffLine[] {
  const name = `step${seed}`;
  return [
    { kind: "context", text: `export function ${name}(input: string) {`, oldLine: start, newLine: start },
    { kind: "del", text: `  return legacy(input);`, oldLine: start + 1 },
    { kind: "add", text: `  const parsed = parse(input);`, newLine: start + 1 },
    { kind: "add", text: `  return apply(parsed, ${seed});`, newLine: start + 2 },
    { kind: "context", text: "}", oldLine: start + 2, newLine: start + 3 },
  ] as DiffLine[];
}

function makeFile(fileId: string, path: string, hunkCount: number, generated = false): DiffFile {
  const hunks: DiffHunk[] = Array.from({ length: hunkCount }, (_, index) => {
    const start = 10 + index * 20;
    return {
      hunkId: `${fileId}.h${index + 1}`,
      header: "",
      oldStart: start,
      oldLines: 3,
      newStart: start,
      newLines: 4,
      lines: hunkLines(start, index + 1),
    } as unknown as DiffHunk;
  });
  return {
    fileId,
    oldPath: path,
    newPath: path,
    change: "modified",
    binary: false,
    generated,
    truncated: false,
    additions: hunkCount * 2,
    deletions: hunkCount,
    oldLineCount: 10 + hunkCount * 20,
    newLineCount: 11 + hunkCount * 20,
    hunks,
  } as unknown as DiffFile;
}

/** Test files sit next to their code (`foo.test.ts`); e2e tests under tests/e2e. */
function unitPath(group: GroupSpec, unit: UnitSpec, unitIndex: number, fileIndex: number): string {
  const base = `${slug(unitIndex)}${fileIndex > 0 ? `-${fileIndex}` : ""}`;
  if (group.dir === "docs") return `docs/${base}.md`;
  if (unit.kind === "test") return group.dir.startsWith("tests") ? `${group.dir}/${base}.e2e.ts` : `${group.dir}/${base}.test.ts`;
  return `${group.dir}/${base}.ts`;
}

export interface LargeSample {
  files: DiffFile[];
  content: NormalizedReviewView;
}

/** Splits a unit's hunks over 1–3 files, at most 6 hunks per file. */
function fileSplit(hunks: number): number[] {
  const files = Math.min(3, Math.max(1, Math.ceil(hunks / 6)));
  const sizes = Array.from({ length: files }, (_, index) => Math.floor(hunks / files) + (index < hunks % files ? 1 : 0));
  return sizes;
}

export function largeSample(): LargeSample {
  const files: DiffFile[] = [];
  const units: NormalizedUnit[] = [];
  const groups: ReviewGroup[] = [];
  const readingOrder: string[] = [];
  let fileCounter = 0;
  const unitIdOf = (ref: string) => {
    const [group, unit] = ref.split(".");
    return `g${group}.u${unit}`;
  };
  LARGE_GROUPS.forEach((group, groupIndex) => {
    const groupId = `g${groupIndex + 1}`;
    const unitIds: string[] = [];
    group.units.forEach((spec, unitIndex) => {
      const unitId = `${groupId}.u${unitIndex + 1}`;
      const hunkIds: string[] = [];
      fileSplit(spec.hunks).forEach((size, fileIndex) => {
        fileCounter += 1;
        const file = makeFile(`f${fileCounter}`, unitPath(group, spec, unitIndex, fileIndex), size);
        files.push(file);
        hunkIds.push(...file.hunks.map((hunk) => hunk.hunkId));
      });
      const role: UnitRole = spec.kind === "test" ? "wiring" : spec.kind;
      const verdict = spec.level === "defect" ? "request_changes" : spec.level === "concern" ? "needs_decision" : "approve";
      const reason =
        spec.level === "clean" ? "看了本单元全部 hunk，调用方与测试一致，没有发现问题。" : spec.level === "concern" ? "边界条件没有测试覆盖，需要人确认。" : "与工单的约定相矛盾，见冲突。";
      units.push({
        unitId,
        groupId,
        title: spec.title,
        tier: "human",
        tierReason: "",
        selfAssessment: { level: spec.level, reason, evidenceIds: [] },
        hunkIds,
        hunkCount: hunkIds.length,
        narrative: {
          facts: [{ text: `${spec.title}。` }],
          briefed: [{ text: `${group.summary}本单元：${spec.title}。` }],
          explained: [{ text: `${spec.title}；读的时候留意它和上游单元的约定。` }],
          guided: [{ text: "确认调用方都已跟上新的签名。" }],
        },
        keyLines: [],
        blastRadius: [],
        conflicts: spec.conflict
          ? [
              {
                conflictId: "c1",
                title: "意图冲突",
                anchor: { path: files.find((file) => file.hunks.some((hunk) => hunk.hunkId === hunkIds[0]))!.newPath!, line: 11 },
                sides: [
                  { label: "#41 · 工单", statement: "引号内不展开变量。", evidenceId: "" },
                  { label: "3f2a91c", statement: "历史提交按 POSIX 展开。", evidenceId: "" },
                ],
                current: null,
                note: "需要人决定以哪一方为准。",
              },
            ]
          : [],
        suggestion: { verdict, items: verdict === "approve" ? [] : [{ itemId: `${unitId}.s1`, text: "补一条覆盖边界的测试。", evidenceIds: [], findingIndexes: [] }] },
        role,
        ...(spec.dependsOn ? { dependsOn: spec.dependsOn.map(unitIdOf) } : {}),
        ...(spec.risk ? { risks: [{ kind: spec.risk, note: "并发写入时可能丢失最后一条记录。", evidenceIds: [] }] } : {}),
      } as unknown as NormalizedUnit);
      unitIds.push(unitId);
      readingOrder.push(unitId);
    });
    groups.push({
      groupId,
      title: group.title,
      summary: group.summary,
      unitIds,
      hunkCount: units.filter((unit) => unit.groupId === groupId).reduce((sum, unit) => sum + unit.hunkCount, 0),
      status: "ok",
    });
  });
  // The server's「生成文件」group (§13.1): one static unit over every generated hunk.
  const generatedFiles = [makeFile(`f${++fileCounter}`, "src/demo/part-389.yaml", 14, true), makeFile(`f${++fileCounter}`, "src/parser/grammar.gen.ts", GENERATED_HUNKS - 14, true)];
  files.push(...generatedFiles);
  const generatedGroupId = `g${groups.length + 1}`;
  const generatedHunkIds = generatedFiles.flatMap((file) => file.hunks.map((hunk) => hunk.hunkId));
  units.push({
    unitId: `${generatedGroupId}.u1`,
    groupId: generatedGroupId,
    title: "生成文件",
    tier: "static",
    tierReason: "Synthetic text 1386",
    synthetic: true,
    hunkIds: generatedHunkIds,
    hunkCount: generatedHunkIds.length,
    narrative: { facts: [], briefed: [], explained: [], guided: [] },
    keyLines: [],
    blastRadius: [],
    conflicts: [],
    suggestion: { verdict: "approve", items: [] },
    role: "mechanical",
  } as unknown as NormalizedUnit);
  readingOrder.push(`${generatedGroupId}.u1`);
  groups.push({
    groupId: generatedGroupId,
    title: "生成文件",
    summary: "锁文件和生成代码，由服务端归类。",
    unitIds: [`${generatedGroupId}.u1`],
    hunkCount: generatedHunkIds.length,
    status: "ok",
    synthetic: true,
  });
  const content: NormalizedReviewView = {
    schemaVersion: 1,
    batch: { title: "限定改写与执行沙箱", summary: "命令改写只作用于白名单命令并限定参数位置；子进程改在受限沙箱里执行；会话历史迁入 SQLite。" },
    intent: "命令改写从「全部命令」收窄到白名单，执行改走沙箱，会话改存 SQLite。",
    splitRationale: "按改写链路分组：先配置和解析，再引用与改写规则，然后是沙箱、存储和插件，最后是入口、回归用例和文档。",
    readingOrder,
    groups,
    units,
    evidence: [],
  } as unknown as NormalizedReviewView;
  return { files, content };
}

/**
 * What production stores (§18.13.2, !219 review): a unit round sees only its
 * own group, so units never depend across groups; the plan round's group
 * `dependsOn` carries those links instead. Moves the sample's cross-group
 * unit dependencies onto their groups.
 */
export function withPlannedGroupDeps(content: NormalizedReviewView): NormalizedReviewView {
  const groupOf = new Map(content.units.map((unit) => [unit.unitId, unit.groupId]));
  const declared = new Map<string, Set<string>>();
  const units = content.units.map((unit) => {
    if (!unit.dependsOn) return unit;
    const own = unit.dependsOn.filter((id) => groupOf.get(id) === unit.groupId);
    for (const id of unit.dependsOn) {
      const upstream = groupOf.get(id);
      if (upstream && upstream !== unit.groupId) declared.set(unit.groupId, (declared.get(unit.groupId) ?? new Set()).add(upstream));
    }
    const { dependsOn: _dependsOn, ...rest } = unit;
    return (own.length ? { ...rest, dependsOn: own } : rest) as NormalizedUnit;
  });
  const groups = content.groups.map((group) => (declared.has(group.groupId) ? { ...group, dependsOn: [...declared.get(group.groupId)!] } : group));
  return { ...content, units, groups };
}

/** A batched view planned before group `dependsOn` (the grouped sample as it is): no link between groups at all. */
export function withoutGroupDeps(content: NormalizedReviewView): NormalizedReviewView {
  const planned = withPlannedGroupDeps(content);
  return { ...planned, groups: planned.groups.map(({ dependsOn: _dependsOn, ...group }) => group) };
}
