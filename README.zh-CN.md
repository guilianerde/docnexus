# DocNexus

[English README](./README.md)

DocNexus 为 Codex、Claude 等编码智能体提供可跨会话使用的本地项目记忆。把技术决策、项目约定和排障经验保存为 Markdown，后续开发时可以让智能体查找并引用这些知识。项目受 [GBrain](https://github.com/garrytan/gbrain) 启发。

## 为什么用 DocNexus

- **项目知识可以随 Git 维护。** 直接阅读和比较 Markdown，和团队一起审阅变更，克隆后可从已提交的文本重建检索索引。
- **回答可以追溯到来源。** 智能体引用前会阅读完整文档。每份托管文档都有来源和时间线，事实也有出处和生效时间。
- **本地检索，开箱即用。** 默认召回结合关键词、随包 ONNX 模型生成的离线向量和一跳图谱证据。CLI 不调用外部 LLM，默认使用嵌入式 PGLite，也可接入已有的 Postgres＋pgvector 服务。
- **写入前可以审阅。** 先预览封存草稿，再授权入库。审阅期间如果原文档发生变化，版本校验会拒绝过时的更新。
- **在浏览器里查阅项目知识。** 运行 `docnexus view`，按分类浏览、跨页搜索，通过正文目录跳转到具体章节。

全局登记和两种 Git 托管方式见 [1.0.0 更新记录](./CHANGELOG.md#100--2026-12-03)。

## 安装时清理旧版本

npm `postinstall` 会删除项目根目录中识别出的旧版 `docnexus/`（格式 1–6）以及 `.docnexus/` 下的旧数据，包括知识、来源和 Git 历史。npm 清单、锁文件和 `node_modules/` 会保留；无法识别的目录、外部符号链接目标、全局/npx 安装和源码仓库不受影响。该过程没有确认、迁移或备份。使用 `--ignore-scripts` 可跳过清理，但初始化仍会拒绝旧工作区。

## 全局安装与 Git 托管

需要 Node.js 22.13.0+、npm、Git。全局安装一次，在业务项目中选择知识的 Git 托管方式。

全局登记从 DocNexus 1.0.0 开始提供。

### 独立知识仓库

```bash
npm install -g @rowansenne/docnexus
docnexus init --name payments --knowledge-dir ../knowledge/payments \
  --git-remote git@example.com:team/payments-knowledge.git --agent codex
docnexus status
docnexus sync
```

- `--knowledge-dir` 接受绝对路径或相对业务项目根目录的路径。目标目录直接作为 Git 工作区。`init` 会克隆远程，或校验现有独立克隆的 `origin` 后绑定它。推荐放在业务仓库外。如果放在业务仓库内，`init` 会拒绝外层 Git 已跟踪的目录，并将新目录加入外层仓库的忽略规则。
- 在业务项目内手动运行 `docnexus sync`，它只拉取、验证、提交并推送该项目的知识仓库。只更新本地用 `docnexus sync --pull-only`。分支分叉或有重叠改动时，在对应知识仓库中处理后重试。

### 随业务仓库跟踪

```bash
docnexus init --name payments --knowledge-dir docs/knowledge \
  --use-host-git --agent codex
docnexus status
```

知识目录必须在业务项目所属的 Git 仓库内，知识和业务代码可在同一个提交中审阅。用业务仓库自己的 `git add`、`git commit`、`git pull` 和 `git push` 同步。DocNexus 将 `.docnexus/` 忽略规则写在知识目录内，业务 Git hooks 由团队维护。Monorepo 里的子项目可用 `docnexus --project-root <子项目> init ...` 明确绑定位置。首次登记时选择 `--use-host-git` 或 `--git-remote`。

从项目本地模式切换时，先备份并移走旧的 `.docnexus/project.json` 和旧 DocNexus Skills 链接。可用 `--knowledge-dir` 直接登记业务 Git 已跟踪的原知识目录，前提是该目录没有自己的 `.git`，且本地状态没有被业务 Git 跟踪。迁移完成后用 `docnexus status` 确认 `git_mode: host`。已有全局登记的项目保持登记时选择的托管方式。

### 登记与检索

- 全局登记文件默认为 `~/.docnexus/projects.json`，记录项目 ID、本机知识目录和 Git 托管方式。用绝对路径形式的 `DOCNEXUS_HOME` 可更换登记位置。草稿、索引和事务日志保存在每个知识目录下 Git 忽略的 `.docnexus/`。
- 业务仓库可提交只记录项目 ID 的 `.docnexus.json`。新机器用选定的 Git 托管方式运行 `init`。同一台机器可用 `docnexus init --name payments --bind` 连接已登记的目录。默认链接全局包的 Codex 和 Claude Code Skills，用 `--agent none` 跳过接入。
- 自动检索只查询当前项目。用户明确要求扩大范围时，可以用 `docnexus --project payments,billing search "退款"` 或 `docnexus --all-projects recall "退款"` 查询本机已登记项目。结果按项目分组，`--limit` 对每个项目独立生效。用 `docnexus --project billing document get --id <id>` 打开完整文档。
- 全局模式的 `reset --force` 只解除当前业务目录的绑定和接入，保留本机登记、知识、Git 历史和运行状态。

已有项目本地工作区仍可使用。迁移时备份旧知识和草稿，在一个临时业务目录为同一项目 ID 初始化独立知识仓库，把旧工作区的 `library/`、`records/`、`impacts/` 和 `categories.md` 复制到新目录，再运行 `docnexus index sync`、`docnexus doctor` 和 `docnexus sync`。旧工作区也可以是之前单一共享仓库下的 `repo/<项目名>/`。确认后备份移走业务项目的旧 `.docnexus/project.json` 和旧项目本地 Skills 链接（如有），再在业务项目用 `init --name <项目名> --bind` 接入。保留原仓库可继续查看历史。

## 项目本地安装

需要 Node.js 22.13.0 或更高版本及 npm。在目标项目中执行：

```bash
mkdir -p .docnexus
npm install --prefix ./.docnexus --save-exact @rowansenne/docnexus
./.docnexus/node_modules/.bin/docnexus init --output-dir docs/knowledge --agent codex  # 或 claude / all
./.docnexus/node_modules/.bin/docnexus doctor
```

`init --output-dir <父目录>` 会在 `<父目录>/docnexus/` 创建工作区；省略时使用 `docnexus/`。配置保存在 `.docnexus/project.json`，初始化后需显式 reset 才能更换。程序文件、skills、schema、草稿和检索索引都放在 `.docnexus/`。命令从项目根目录执行，其他位置使用 `--project-root <path>`；`status` 返回实际路径。升级使用 `...@latest`，恢复依赖使用 `npm ci --prefix ./.docnexus`。

可以先对智能体说「记住我们关于刷新令牌轮换的决策，入库前给我看草稿」，之后在新会话里问「刷新令牌什么时候要轮换？请引用保存的决策」。按上面的配置，分类导航位于 `docs/knowledge/docnexus/CONCEPTS.md`。

后续示例使用项目本地可执行文件。全局安装时，在已绑定的业务项目内改用 `docnexus`，实际知识目录以 `docnexus status` 为准。

## 工作区

```text
.docnexus/
  package.json, package-lock.json  # isolated npm installation
  node_modules/                   # reinstallable runtime, Git-ignored
  project.json                    # format 7 + output_dir
  skills/                         # packaged skills and version, Git-ignored
  schemas/                        # generated metadata schema, Git-ignored
  drafts/<draft_id>/              # source, document, metadata, manifest; Git-ignored
  .runtime/                       # recovery journal and local usage; Git-ignored
  store/                          # rebuildable PGLite/pgvector index, optional models

docs/knowledge/docnexus/          # --output-dir docs/knowledge; 默认 docnexus/
  .gitattributes                  # preserve LF canonical text across Git clones
  CONCEPTS.md                     # generated readable category map (≤ 3 KB)
  concepts/                       # generated readable category navigation
  categories.md                   # editable starter category suggestions
  impacts/                        # related-page impact history
  library/                        # current knowledge Markdown
  records/<id>/                   # source.md, metadata.json, timeline.md, record.json
```

`library/` 保存当前知识；`records/<id>/` 保存每份文档的来源、metadata 和时间线。时间线日期是入库时间，不是事件发生时间；关键词和向量索引都不包含来源与历史正文。生成的导航有大小上限：`CONCEPTS.md` 不超过 3 KB，每个分类文件不超过 32 KB，超限时按实体类型分页。`categories.md` 是可编辑的建议清单，不是分类枚举，CLI 不会读取它。

每次捕获前，智能体先检索并完整阅读候选文档，再判断更新、新建、跳过或冲突，并把理由和读取版本带入审阅。这是 skill 工作流，不是 CLI 强制语义去重。详见[写入前判定](skills/docnexus-extract/references/capture-resolution.md)。

## 查找与回答

```bash
./.docnexus/node_modules/.bin/docnexus search "Refresh token" --limit 5
./.docnexus/node_modules/.bin/docnexus recall "刷新令牌在什么情况下需要轮换" --limit 5
./.docnexus/node_modules/.bin/docnexus document get --id <id> --include document,metadata
./.docnexus/node_modules/.bin/docnexus document get --id <id> --include document,timeline
```

`search` 对当前正文、路径、标题、摘要、标签、实体名称/别名和有效事实做字面匹配。`recall` 使用本地 `BAAI/bge-small-zh-v1.5` 生成 512 维向量并融合文档排名，返回代表片段、相邻片段和一跳图谱证据。`--category` 精确、区分大小写过滤；`uncategorized` 覆盖未分类文档。分数不是事实置信度。

回答前应阅读完整文档，并引用配置的 `library/` 目录下的文件。用 `docnexus status` 查看该目录。包含生成事实块时，先用 `document get` 刷新因有效时间变化而受影响的正文。证据不足或与代码冲突时应明确说明。

事实只在所属 metadata 中定义一次，带稳定 id、来源和生效时间，正文用独立一行 `{{fact:fact_id}}` 引用。CLI 生成带来源的块，并跟随替代、到期和撤回；`document render` 刷新生成内容，没有后台定时器。

```bash
./.docnexus/node_modules/.bin/docnexus facts list --entity "<规范名或别名>" --include-inactive
./.docnexus/node_modules/.bin/docnexus facts list --at "2026-10-14T12:00:00+08:00" --include-inactive
```

生命周期细节见[事实工作流](skills/docnexus-extract/references/facts.md)。

## 文档浏览与查询

运行 `./.docnexus/node_modules/.bin/docnexus view`，打开输出的本机 URL，即可查看分类分布，按标题、摘要、标签或路径搜索文档。分类分布显示全库各类文档的数量和占比，搜索覆盖全库或所选分类的全部页面。可通过折叠式正文目录跳转章节，也可收起左栏扩大阅读区，展开后继续原来的搜索和页码。阅读区也会展示分类依据和事实来源。可用 `--port 4317` 指定端口，Ctrl+C 停止。浏览页只读，按需加载，每次请求都校验真源与事实时间。

```bash
./.docnexus/node_modules/.bin/docnexus document query --all
./.docnexus/node_modules/.bin/docnexus document query --page 1 --page-size 20 --category architecture
node .docnexus/skills/docnexus-library/scripts/query-documents.mjs --all
```

`document query` 返回完整当前 Markdown、分类计数、判断依据和分页信息。后续页传 `--revision <hash>`；写入、重新分类、删除或事实状态变化会使旧版本失效。`document classify --id <id> --category <name> --reason <basis>` 只更新分类和审计历史。

分类优先级为：调用方显式指定、已有分类、建议清单、新建分类。`init` 会生成 `docnexus/categories.md`（例如 `pitfalls`、`templates`）；智能体只把它当作参考，不是白名单，修改它不会重分类已有文档。

精炼正文上限为 **4000 个 Unicode 字符**（含标题、代码和展开事实）。封存、预览、入库和手改采纳会以 `document_too_long` 拒绝超限正文，应按语义拆分而不是截断。`document get` 默认只返回当前正文，其他材料通过 `--include` 读取。详见[语义拆分规则](skills/docnexus-extract/references/document-length.md)。

## 捕获与 skills

| Skill | 职责 |
| --- | --- |
| `docnexus` | 预检、路由与捕获编排 |
| `docnexus-extract` | 提炼或合并知识，写入并封存草稿 |
| `docnexus-ingest` | 保存已授权的封存草稿并追加时间线 |
| `docnexus-recall` | 查找、阅读全文、回答与引用 |
| `docnexus-library` | 浏览、查看历史、采纳编辑、删除和草稿管理 |
| `docnexus-maintain` | 诊断文本完整性、刷新目录与 skills、重置 |

捕获流程：`draft new` → 写入三份产物 → `draft seal` → `draft preview --id <id>` → 用户审阅 → `document add --draft <id>`。预览返回封存正文、`document_hash` 和 `sealed_version`；事实、目标或产物变化后需合并、重新封存并重新预览。替换已有路径需要显式授权和 `--replace`。

`draft seal --file` 接收相对 library 根目录的 `file_path`，如 `dev/a.md`。封存和预览另返回 `library_path` 供审阅落点。全局模式返回绝对落点，项目本地模式返回项目相对落点。项目本地模式若误传完整 library 前缀，封存会给出保留版本和分类参数的修正命令。

更新草稿使用提炼读取时的 `--base-version <record_version>`；封存冲突后先复读合并再重新封存。封存会固定目标版本，入库会拒绝更新的正文、来源或分类变化。回归回放见[知识维护评估](docs/operations/knowledge-evaluation.zh-CN.md)。

`observed_at` 只取当前来源明确给出且带时区的观察时间，不继承旧值，也不用事件日期或保存时间代替。跨页影响清单随草稿交接，可持久化到 `docnexus/impacts/`：主文档入库后用 `impact save --file <输入文件>` 登记，通过 `impact list/get/set` 续办。两次操作相互独立，也不授权修改相关页。详见[影响清单](skills/docnexus-library/references/impacts.md)。

调用方可以显式指定分类，跳过模型分类：

```bash
./.docnexus/node_modules/.bin/docnexus draft seal --id <draft_id> --file reviews/report.md --base-version new \
  --category codeReview --category-reason "Produced by the code-review skill"
./.docnexus/node_modules/.bin/docnexus draft preview --id <draft_id>
# 用户审阅并授权后执行
./.docnexus/node_modules/.bin/docnexus document add --draft <draft_id>
```

`init --agent` 会把 skills 链接到 `.agents/skills/` 或 `.claude/skills/`，并在 `AGENTS.md` 或 `CLAUDE.md` 写入带标记的指引区块；旧区块需重新运行以刷新。

## 项目本地 Git 与手动编辑

以下 Git 初始化和自动合并修复适用于项目本地安装。全局安装的独立和宿主仓库见[全局安装与 Git 托管](#全局安装与-git-托管)。

默认不创建 Git 仓库。可显式启用独立知识仓库：

```bash
./.docnexus/node_modules/.bin/docnexus init --agent codex --git-remote git@example.com:team/project-memory.git
git -C docnexus status
```

该命令初始化 `docnexus/.git/` 并固定一个分支；分支不符、detached HEAD 或存在额外本地分支时会阻止读取、写入和 reset。它不验证远程连通性，也不提交、拉取或推送。`reset --force` 保留 `.git`、远程配置和历史。

用户可以直接编辑 `library/` 中的人工正文和事实引用；生成的 `<!-- docnexus:fact ... -->` 块只读。`document sync` 会采纳编辑，保留原始 source，并把编辑内容追加到时间线。托管路径拒绝符号链接；写入共享项目锁并支持中断恢复，写入期间不要执行 Git 操作。

npm 安装/升级以及 CLI `init` 会在已初始化的知识工作区属于 Git 仓库时自动安装或更新本地钩子，无需单独运行安装钩子的命令。CLI `init` 返回 `git_hooks` 健康状态，`doctor` 会复查脚本内容、执行权限、CLI 文件及当前 PATH 中的 Node，区分就绪、缺失、过期、不可用和无 Git 时跳过。之后**正常解决并暂存内容**，索引钩子记录冲突（含已解决条目），内容准备好后自动修复并暂存生成文件，`pre-commit` 和 `pre-merge-commit` 统一校验暂存知识，覆盖无文本冲突、自动创建合并提交的 merge。等待就绪提示、审阅暂存 diff 后再提交。未暂存的知识编辑会被拒绝覆盖；已有原生钩子会保留并先执行，自定义 `core.hooksPath` 需显式接入。用 `docnexus git hooks status` 查看状态，`docnexus git hooks uninstall` 恢复原钩子；每个 Git 索引最多一个活动 worker，进程退出后自动释放锁，处理和退出期间的新事件会继续处理；排队工作进程的带时间戳输出在 `.docnexus/.runtime/git-merge.log`，达到 64 KiB 时轮转为 `.log.1`。钩子只在本地生效，克隆后由正常的依赖安装和 CLI `init` 自动恢复；新脚本按项目相对路径和 PATH 中的 Node 定位运行时，升级自动补装 `pre-merge-commit` 并更新旧版绝对路径脚本。无 Git 仓库时跳过；设置失败会警告，不阻断 npm 安装或初始化。禁用 npm 生命周期脚本会跳过安装时更新，CLI `init` 仍会设置钩子。普通代码提交跳过知识校验，普通知识编辑只核对受影响文档的资产哈希，record 变更额外核对全目录路径唯一性，语义变更保留依赖校验。运行时缺失时仅警告并跳过自动采集，只拦截涉及知识或待修复知识合并的提交，提示恢复 Node 和本地依赖；Git 提交和远程操作仍由用户执行。干净拉取无需采纳；rebase、同路径新建、改名和删除冲突需按文档单元人工恢复，详见 [Git 合并流程](skills/docnexus-library/references/git-merge.md)。

提交知识输出目录以及 `.docnexus/project.json` 和 npm 清单。草稿、运行时状态、skills、schema 和检索索引由 Git 忽略。恢复时先运行 `npm ci --prefix ./.docnexus` 和 `init --agent`，再执行 `recall` 或 `index sync`。

## 数据库引擎

PGLite 是零配置默认引擎，首次索引同步或语义召回时在 `status` 返回的 `internal_directory` 下创建 `store/brain.pglite`。已有 Postgres＋pgvector 服务时，设置 `DOCNEXUS_DATABASE_URL` 后运行 `index sync`。两种引擎共用 schema 和 SQL，文本仍是真源。投影可从文本重建，移动或克隆项目会得到独立 schema。项目本地模式的 `reset --force` 会先删除远程 schema；全局模式解除绑定时会保留该 schema。

## 本地使用记录

可选功能，默认关闭。记录命令耗时、错误码、匿名查询/文档标识、召回指标和 embedding 调用；不记录原始问题、正文、路径或凭据，也不上传网络。

```bash
./.docnexus/node_modules/.bin/docnexus usage enable
./.docnexus/node_modules/.bin/docnexus usage status
./.docnexus/node_modules/.bin/docnexus usage feedback --rating miss --reason needs_multihop
./.docnexus/node_modules/.bin/docnexus usage export > .docnexus/.runtime/usage-report.json
./.docnexus/node_modules/.bin/docnexus usage disable
```

详见[观测契约](docs/operations/usage-observation.zh-CN.md)。指标不能证明回答正确。

## CLI

所有命令均使用项目内 `./.docnexus/node_modules/.bin/docnexus`，也可在命令前指定 `--project-root <path>`。

```text
init [--output-dir <directory>] [--agent claude|codex|all] [--git-remote <url>]
doctor
status
protocol
skills sync
skills link --target claude|codex|all

draft new [--slug auth]
metadata validate --file .docnexus/drafts/<draft_id>/metadata.json
draft seal --id <draft_id> --file auth/rotation.md [--base-version <record_version|new>] [--category <name> [--category-reason <basis>]]
draft preview --id <draft_id>
document add --draft <draft_id> [--replace]
draft list [--status open|ready|ingested|invalid]
draft discard --id <draft_id> --force

search "Refresh token" [--limit 5] [--category codeReview]
recall "Refresh token" [--limit 5] [--mode hybrid|vector] [--category codeReview]
concepts [--type component] [--query auth] [--category <name>] [--format json|md]
view [--port <port>]
document query [--all | --page 1 --page-size 20] [--category <name>] [--revision <hash>]
document list [--limit 50] [--tag auth]
document get --id <id> [--include source,document,metadata,timeline,template]
document render
facts list [--entity name] [--at ISO-timestamp] [--include-inactive]
document sync --id <id> [--metadata-file <path>]
git hooks install|status|uninstall
document delete --id <id> --force
document delete --file auth/rotation.md --force
index status
index sync
index rebuild --force
graph audit
graph repair --force
embeddings install --from <model_dir> [--replace]
reset --force
```

工作区命令会在包版本变化时刷新 skills，`doctor` 会报告偏差。`file_path` 相对于配置的 `library/` 目录。写入需要用户授权，要求使用 `--force` 或 `--replace` 的命令以相应参数表示已获得授权。`--json` 提供稳定错误码，可用 `docnexus protocol` 查看定义。需要控制返回证据的大小时，可使用 `recall "问题" --return-unit section --context-budget 4000`。详见[证据交付](docs/architecture/evidence-delivery.zh-CN.md)。

## 开发

```bash
npm ci
npm test
npm run typecheck
npm run build
npm run eval:retrieval
npm run eval:retrieval:quality
npm run eval:knowledge
npm run eval:agent -- prepare
node scripts/tarball-smoke.mjs
```

普通测试使用确定性 hash embedding；real-runtime E2E 启用随包 ONNX 模型并禁止网络请求。安装包检查使用锁文件中的依赖版本。架构、skills、产品范围与发布检查见[文档中心](./docs/README.md)。
