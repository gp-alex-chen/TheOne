# 测试资产治理与分级验收规范

本规范适用于后续日常开发。已有专项方案若明确要求更严格的验收，仍按该方案执行。测试的目标是发现真实回归，不以测试数量、全绿或覆盖率数字作为独立目标。

## 1. 保留、合并和退休

- **保留有效契约。** 已修复的身份、恢复、持久化、并发、取消、审批隔离、投递去重等回归，即使长期通过也不能只因“老”或“慢”删除。旧状态格式、已发布 Wails 方法与实际仍受支持的兼容行为也属于产品契约。
- **同层重复才合并。** 对同一实现、同一输入风险、同一失败判据的重复断言，由真实负责模块保留；参数化或表驱动不等于减少输入场景。上层保留能够发现接线、先后顺序和跨模块错误的集成测试，不能用只验证 helper 的单测替代。
- **退休已失效约束。** 已完成迁移的旧类名/占位符禁止串、仅描述某次 UI 审批稿的像素/颜色/时长、正式删除功能的行为测试可以退休。仍有效的可达性、键盘焦点、主题变量、布局几何与交互行为继续验证。若设计值确实属于现行产品要求，应保留该断言。
- **测试通过真实入口。** 模块内部细节测试直接调用 owning module；组合层使用实际 UI 事件、history/backend 入口或生命周期回调。使用 fake、虚拟时钟、可控 deferred 和临时目录，不为了旧 mock 增加生产 debug/强制执行接口。
- **失败必须可见。** 修复先复现失败，再修改最小原因。测试夹具与真实协议不兼容时，记录原始失败并判断是产品缺陷还是夹具过时；不得通过删断言、宽松期望或 CLI 版本白名单消除失败。缺少 CLI、交互式 Windows Shell 或专用隔离 fixture 等明确运行条件时才允许说明原因后 skip。

每次删除或合并先记录 `原断言 → 保护的风险/输入 → 接替测试及失败判据`。若行为已退出支持范围，说明退休依据。证据不足时保留原测试，不以机械减少数量为验收目标。

## 2. 默认验证频率

| 场景 | 验收要求 |
| --- | --- |
| 局部编码、调试 | 修改模块的确定性单测与对应回归；先运行红测，再运行修复后的绿测。 |
| 完成一个语义任务、准备提交 | `go test ./...` 和 `cd frontend; npm test`；修改 Go 时 `gofmt -l`、相关 `go vet`，始终检查 `git diff --check`。普通单测成本低，优先保持全量。 |
| 并发、生命周期、PTY、持久化、身份/投递边界 | 相关包或全量 `go test -race ./...`，保留顺序、取消和写盘失败回归；影响全局锁序或恢复时运行完整 race 矩阵。 |
| 前端组合层、Wails 绑定或打包路径 | 对应模块 + bootstrap/绑定合约 + 全量前端；`npm run build`，检查 helper/notice 生成物及 Go 绑定一致性。 |
| Provider RPC、真实 CLI 参数、ConPTY 集成或其夹具变化 | 对应 `-tags integration` 测试，实际使用当前可用 CLI；普通单测与集成结果分别记录。只修改普通断言、文档或无协议变化的 UI，不要求反复重跑约百秒的原生套件。 |
| 阶段里程碑、发布前 | 全量普通单测、全量 race、`go vet ./...`、`go vet -tags "webview2 production" ./...`、前端打包、相关真实集成和 Windows 生产构建；验证 PE `MZ`、非零大小、架构、版本 ldflags 及 SHA256。发布 CI 的既有门槛不降低。 |

常用定向命令（PowerShell）：

```powershell
cd frontend
node --test test/session-pairing.test.js test/session-view.test.js test/session-modules.test.js
node --test test/session-history-restore.test.js test/session-controller.test.js test/app-bootstrap.test.js
node --test test/backend-bindings.test.js
npm test
cd ..
go test ./internal/app -run TestFrontendBindingMethodsRemainPresent -count=1
go test ./internal/provider ./internal/provider/codex -run 'TestBoundedBuffer|TestReviewModelCatalog' -count=1
go test -tags integration ./internal/provider/codex -run 'Integration$' -v -count=1 -timeout 12m
```

普通测试禁止读真实用户历史、凭据或启动外部模型。真实 CLI 集成使用独立临时 `CODEX_HOME`/专用隔离 fixture 和本地模拟模型；不能用真实账号代替 fixture。报告明确区分单测失败、测试环境缺项、真实 CLI 协议失败与 GUI 人工验收未执行。`-count=1` 用于需要确认实际重新执行的定向回归或里程碑，而非每次编辑强制重新编译全项目。

### 浏览器交互回归

在 `frontend/` 中运行 `npm run test:browser`。它先构建 `dist/`，再用 Python Playwright 启动无头 Chrome。需要本机安装 Chrome 和可通过 `python` 调用的 Playwright，本轮用的是 `playwright==1.58.0`。首次可在独立的 Python 环境里运行 `python -m pip install playwright==1.58.0`。普通 `npm test` 与应用运行都不依赖浏览器测试环境。

`test/browser/workspace.py` 从构建出的 HTML、JS、CSS 启动应用。每个场景独立创建浏览器上下文，拦截页面请求，仅放行本地构建资源。`wails.js` 提供合成的 Wails 返回值、事件与调用记录。测试覆盖最小窗口与可点击范围、指针取消、切换文件、标注投递、归档与恢复、四分屏启动与拖换、键盘焦点、设置面板、审核连线和项目用量刷新。测试不会调用真实 Agent、读写本机用户会话或关闭应用窗口。Windows 原生窗口、WebView2、PTY 和系统剪贴板的验收仍需原生环境。

把 `TEMP` 和 `TMP` 指向项目内的临时目录运行 Go 测试时，将当前测试进程的 `GIT_CEILING_DIRECTORIES` 设为该临时目录。这样，非仓库夹具中的 Git 不会向上发现本项目的 `.git`，夹具自己创建的 Git 仓库仍可被识别。

侧栏收起后，闲置历史行会在过渡完成后卸载。历史顺序、筛选和正常退出后的标记在展开后检查，折叠时另验项目总数、在用会话、异常退出和审核关联。行操作通过可冒泡的 DOM 事件触发。浏览器回归还覆盖快速重新展开、键盘焦点和从空搜索结果恢复。大结果集按滚动位置渲染，测试遍历可见区域核对顺序与完整性，并从末条打开会话。控制器测试覆盖滚动跨越审核组、停止后释放监听、筛选不触发历史读取和分屏选择器更新。可选的 [Vue 侧栏试点](sidebar-pilot.md) 与默认构建复用这套浏览器回归。

### 性能与长时间运行

[性能模拟与生命周期记录](performance.md) 包含 Go 基准、`npm run test:perf`、Windows 隔离重启及长时间采样的运行方法和测量边界。它们按需运行，耗时和内存数据用于同机对照。普通 Chrome 回归会检查终端关闭后窗口缩放和屏幕像素比监听是否已释放。

## 3. 2026-12 本轮治理记录

基线 `main/f619205` 加上当时已存在的未提交 Codex 版本门槛修复。前端测试 604 条，普通 Go 顶层 `Test` 518 个（另有 32 个标记 integration 的顶层 `Test`；包含测试夹具入口，未计子用例）。治理后为前端 577 条、普通 Go 517 个、integration 32 个，`session-controller.test.js` 从 132 条收敛为 104 条。数量变化主要来自同层合并与过时约束退休；23 条 pairing/view 测试原样迁移，不属于删除覆盖。

| 原测试/断言 | 处理与接替的失败判据 |
| --- | --- |
| `css-architecture.test.js` 中旧 `--panel-radius`、obsolete settings selector 禁止串；`workspace-design.test.js` 中已移除的 header/brand 文案；`projects-controller.test.js` 中旧项目列表选择器 | 已完成迁移的临时禁止串退休。CSS 入口顺序、所有文件唯一导入、主题 token 唯一且一致、引用有声明/动态 ownership 的检查保留。 |
| footer 顺序在 workspace/CSS 重复；固定 quota 偏移、workspace 40px/14px、对话框 680px/500px、旧背景和项目标题样式 | 合并 footer 唯一挂载及顺序；保留 popover 朝向、窗口可达性、控件唯一、收藏区分、隐藏行不可点击。具体像素和视觉稿值不再是行为断言。 |
| settings 固定动画时长与 update card 样式、token usage 旧布局细节 | app 动画开关、设置面板显隐/焦点、窄窗适配和 update progress track 保留；用量只驻留 pane，详情在有界浮层；现有 settings/update/usage/pane 行为测试验证具体运行时状态。 |
| pane 卡片颜色、固定 inset 与旧 marker；工作图标固定 6s | 保留支持布局与对应 grid-area、divider tracks/CSS 变量、终端挂载与滚动、focus overlay 不截断输入，以及持续工作状态动画；`pane-controller.test.js` 独立验证窗格分配、尺寸与头部身份结构。 |
| `backend-bindings.test.js` 15 条 wrapper/export 正则与 Go 手写方法列表 | `frontend/test/fixtures/wails-contract.json` 是独立明确的 72 个 UI 绑定/实参契约。Go 反射核对全集、参数数量和 JSON 类型兼容（Startup/Shutdown 是生命周期回调）；JS 实际执行 wrapper 与 esbuild 生成的 API，核对一对一调用、参数顺序/身份、结果原样返回。隔离副本交换 RestoreSession 参数可复现明确失败。 |
| controller 文件中 3 条 pairing 和 20 条纯 view 测试 | 原测试名、输入和断言不变，迁至 `session-pairing.test.js` / `session-view.test.js`；共用测试 DOM fixture，不新增生产接口。 |
| 项目反复刷新不重复绑定 | `session-modules.test.js` 重复绑定和加载仍只有一次监听；controller 的真实 chooser → AddProject → 空项目组接线测试保留监听与调用数断言。 |
| 直接 `pairNewSessions` 的 FIFO、标签、失败重试、退出取消 | owner identities 测试保留已有历史排除、FIFO、串行持久化、失败待确认及退出后不重试；controller 通过实际 history reload 验证配对/映射/标签/AdoptSession 顺序。stop 后重启的回归现在明确统计真实 adoption 次数；Codex 临时终端用已注册 provider 的实际历史响应验证不误配。 |
| controller `renderSessions`、`toggleProvider`、`refreshHidden`、`autoRefreshSessions` 测试入口 | 由 mock backend 的实际 history 读取、真实筛选和归档按钮、虚拟时钟的实际 reconciliation callback 接替。保留延迟回调、筛选世代、归档警告、关闭/恢复与预取相关断言；归档删除测试增加删除前目标确实已加载的前置断言。隔离副本去掉删除墓碑后，晚到历史/归档不能复活已删审核的测试明确失败。 |
| Codex `review_models_test.go` 对核心 bounded buffer 的直接 oversized Write/IOCopy | 在 `provider/bounded_writer_test.go` 统一验证首次超限写、1 MiB 多 chunk Copy、两种 Reader 路径和自定义错误/上限。Codex 模型目录的缺 data、循环分页及连接关闭独立测试保持。 |

`sessions/controller.js` 只收敛无外部生产消费者的 12 个返回项，`history.js` 移除仅供旧测试强制刷新的方法及筛选方法的额外返回；内部 history/projects/archive/identity 回调与真实 UI 行为不变。`startNew`、`closeRealSession`、`renameSession` 保留为有明确业务语义的命令测试边界，不为接口减数改写高风险安全回归。已发布 Wails 绑定、状态文件格式、用户数据迁移和 provider 协议不在本轮收缩范围内。

## 4. 前端交互与测试整理（基线 `eb64407`）

| 原测试或风险 | 接替测试与失败判据 |
| --- | --- |
| 归档只检查确认文案和成功提示，异步完成可能关闭新终端 | `session-controller.test.js` 记录归档 ID、实例、审核子会话及刷新结果。取消、拒绝、重开、重启及刷新失败分别检查副作用。Chrome 验证真实点击和 `TermKill` 调用。 |
| 命令只检查可见性，分屏测试预设填充顺序，审核回调缺少接线断言 | `command-palette.test.js` 核对目录、来源、目标与布局参数。`session-controller.test.js` 经真实窗格控制器断言分配，Chrome 按实际启动顺序核对位置。`app-bootstrap.test.js` 经审核按钮检查打开、清理与刷新顺序。 |
| 设置测试给假节点预填 ARIA 属性后读回，旧 localStorage 异常已不经过生产读取路径 | HTML 契约按单个标签核对五组双向关联，Chrome 核对可见面板与焦点。控制器验证开关、重启与清理。偏好读取改为实际的 `LoadPreferences` 拒绝，断言仍可启动且不会覆盖用户配置。 |
| 只读回自己刚写的状态、项目组与用量配对重复准备 | `state-utils.test.js` 验证两个实例的隔离与默认值。项目路径变体、导入和启动、已存在和新建会话、当前与可见窗格分别保留独立输入与结果。用量预取分别验证真实拒绝后重试和停止后的迟到成功。 |
| 列表签名用例同时改动时间与其他属性 | `session-pairing.test.js` 每次只改变一个字段，包含 ID、目录、名称、展示时间、毫秒时间与来源，并检查相同内容的签名不变。 |
| 多处 DOM 与事件模拟，Git Diff 靠固定毫秒数等待 | 共用 `test/fixtures/dom.js` 和 `events.js`，保留专门的布局及终端模拟。通过可控 Promise 或下一轮事件循环检查先后关系。原会话层与应用层的右键防穿透用例都保留。 |
| CSS 直接匹配 `150ms` 导致等价写法误报 | 结构测试保留主题与选择器约束。Chrome 等待分组展开后实际悬停，核对计算后的过渡属性、时长、缓动及移入移出的可见效果。 |

## 5. 精简生产入口与测试夹具（基线 `6f95ae7`）

- Codex 导出的手工分页假数据改为模拟 RPC 字节流。原有跨页时序、角色、循环游标、非法 ID 由真实导出入口验证，另外检查截断、分页上限和中途失败。App 层仍通过三个 Provider 导出快照，检查源 ID 和跨项目内容。
- 用量测试经实际激活、强制刷新和停止后重启，检查同身份请求合并、迟到响应不能回写、失败保留旧值和配对后的真实 ID。取消测试专用的并发开关。
- Claude 启动命令、身份协调、审核观察者、文件任务恢复测试改用生产入口。保留命令与错误、取消和强制协调、恢复时不重发、报告基线与实例失效断言。独立 CLI 进程和传输工厂仅用于隔离测试。
- 窗格测试从实际渲染的窗格取选择器和用量节点；终端经输出事件创建，挂载后检查异常退出仍可本地适配、不可通知后端或写入，重开同名终端拒绝旧输入。文件投递由虚拟时钟触发真实轮询，必须从待核验变为已接收。
- 启动、接管并发测试直接调用所属协调器。Windows 共享父进程快照与进程查询，调用方来源、进程创建时间、退出和异源根进程拒绝仍由审核工具与 AG 各自验证。
- 窗格、用量、技能设置、终端和退出测试复用 DOM 基础能力，保留拖动重挂载、布局和按键差异。慢回调下的两组输出期限共用可控 PTY，在关闭前核对 A、B、C 的顺序和 C 的实际送达时刻，分别为第 25 和第 28 毫秒。
- 项目添加和打开共享空路径、缺失目录、普通文件输入，分别断言拒绝且无落盘或打开副作用。配置删除仍允许磁盘目录已经不存在。会话查询使用历来发布的结构化响应，旧版本缺少归档字段仍补查；非法列表不能冒充成功并清空已显示的会话。

## 6. 前端 DOM 与事件测试夹具（P3，基线 `6289c14`）

- 普通节点用 `frontend/test/fixtures/dom.js` 的 `element`，需要文档树和焦点时用 `createDom()`。各用例独立创建节点，只在局部补充可控尺寸、滚动、计时器和终端行为。简单选择器用于定位节点，实际布局、焦点移动与可见性由 Chrome 场景核对。
- `fixtures/events.js` 允许同一目标上的同名事件保留多个回调。通过 `click()`、`dispatch()` 或 `dispatchEvent()` 触发交互，需要验证文档捕获和冒泡时用 `installDocumentEvents`。保留 CSS 热更新中对过期回调的直接调用，模拟取消后仍到达的加载事件。
- 弹窗键盘测试向文档发送 Escape 和 Tab，并检查销毁后监听已移除。通知停止后分别检查文档和窗口。终端路径菜单分别验证滚动来源、重复打开和关闭后的清理。
- 搜索滚动用例先打开右键菜单，再检查菜单关闭、120 组审核会话都能访问、停止后释放滚动监听。隔离进程中让新注册的 `scroll` 回调覆盖旧回调，可复现只看到 12 组的失败。Chrome 用例同时检查关闭菜单、滚回首行、遍历 260 条结果和激活末项。
