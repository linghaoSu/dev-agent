# §18.5 第 4 期 spike：代码索引（用完即弃）

[review-view-design.md §18.5.1](../../../docs/design/review-view-design.md) 的原型脚本。不参与构建、lint 和测试，不是生产代码。

| 文件 | 作用 |
| --- | --- |
| `index.mjs` | 索引本体：复用 `docker/ci-agent-hover-ts.mjs` 的 `loadTypescript` / `loadVue`，在仓库自带 TypeScript（Vue 经 Volar）的 Program + TypeChecker 上逐文件遍历，产出符号表、边、路由片段、meta 权限读取；按文件内容 sha1 缓存，两阶段失效。也导出查询函数 `assemble`、`symbolAt`、`findCallPath`、`callersOf`、`routeTree` |
| `build.mjs` | 冷启动或带缓存增量建索引，耗时打到 stderr |
| `sample.mjs` | 抽样给人工标注：`edges`（准确率）、`funcs`（召回） |
| `routes.mjs` | 路由与权限覆盖表：Vue Router 路由树 + meta 权限键的读取位置；Fastify / Express 路由 + hook + handler 里的鉴权调用 |
| `deps.mjs` | 用索引推出审查视图单元之间的依赖，与 agent 声明的 `dependsOn` 对比 |

## 运行

用 Node 26（`nvm use 26`）。目标仓库用只读 worktree 检出到仓库外的临时目录，并准备好 `node_modules`（悬停类型那一期的依赖缓存在生产里也是这样提供的）。

```bash
node build.mjs <base 检出> base.json                 # 冷启动
node build.mjs <head 检出> head.json --cache base.json  # 缓存命中增量
node build.mjs <head 检出> head-cold.json             # 对照：增量结果应与冷启动逐文件一致
node routes.mjs head.json > routes.tsv
node deps.mjs head.json <GET /api/review-views/:id 的响应>.json
node sample.mjs edges head.json 35 7 > edges.json
node sample.mjs funcs head.json 8 11 > funcs.json
```

## 与正式实现的关系

这里保留的是 spike 第二轮标注时测量的版本（§18.5.1 的数字都出自它）。正式实现在 `docker/ci-agent-code-index.mjs`（项目发现改用悬停提取器的 `Side`，检出没有 `.git` 时按目录遍历），并修正了第二轮发现的 4 处错误，两者不再同步。
