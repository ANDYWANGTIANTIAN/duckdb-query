# CPA Workbench：基于 Pi 插件化的 Cursor 级 AI SQL 与数据分析工作台开发计划（TODO）

> **状态**：规划中 / 待启动  
> **适用分支**：`cpa-workbench`  
> **目标受众**：内网 / 离线 Windows 桌面端注册会计师（CPA）审计人员（接入企业内网部署的 OpenAI / Anthropic 兼容大模型 API）  
> **最后更新**：2026-12-09  

---

## 一、背景、现状与目标

### 1.1 现有基线（已落地能力）

本分支当前已具备以下工作台与 AI 基础设施：

1. **右侧停靠式对话栏骨架**
   - 工作台右侧可拖拽停靠栏：`frontend/src/Query/QueryWorkspace.tsx`（`Panel id="ai"`）+ `frontend/src/Query/SQLQuery/ai/AiChatDrawer.tsx`（快捷键 `Cmd/Ctrl + L`，定义于 `frontend/src/Settings/shortcuts/defaultShortcuts.ts`）。
   - 支持 `@` 选表与本地/联邦作用域范围控制（`frontend/src/Query/SQLQuery/ai/agentScope.ts`）、跨标签页 SQL 总线（`frontend/src/Query/SQLQuery/ai/agentChatBus.ts`）以及 Monaco 左右 Diff 预览弹窗（`frontend/src/Query/SQLQuery/ai/SQLChangePreviewDialog.tsx`）。
2. **统一后端 Agent Engine 与安全闸**
   - 路由与核心实现：`api/routers/ai.py`、`api/core/services/ai_agent.py`、`api/core/services/ai_profiles.py`、`api/core/services/ai_agent_tools.py`、`api/core/services/ai_sql_guard.py`、`api/core/services/llm_client.py`。
   - 已内置 5 个 Profile：`data_qa`（含 `search_tables` / `describe_tables` / `inspect_table` / `run_query`）、`repair_sql`（`ResultPanel.tsx` 报错修复）、`suggest_chart`（`ChartView.tsx` 图表推荐）、`generate_sql`、`explain_sql`。
   - 设置与密钥存储：`frontend/src/Settings/AISettings.tsx` + `api/core/services/ai_config.py`（API Key 经 Fernet 加密存 `system.db`，支持 `openai` / `anthropic` / `ollama` / `openai_compatible` / `anthropic_compatible`）。
3. **外部集成通道**
   - 独立 MCP Server 子包：`mcp/duckquery_mcp/`（`read-only` / `normal` / `full` 门控）。

### 1.2 引入 Pi 作为可选高级引擎插件的核心动机

为避免在现有 450 行 Python Agent 循环上重复造一套复杂 Harness 轮子，本方案引入 `@earendil-works/pi-coding-agent`（简称 **Pi**）独立二进制作为**按需安装的高级 Agent 引擎插件**，同时保留现有内置轻量引擎作为默认兜底：

- **开箱即用的完整 Agent Harness 能力**：原生 Tool Calling（摆脱严格 JSON 字符串信封的转义脆弱性）、Token 级真 SSE 流式输出、自动上下文压缩（Compaction）、可分叉树状会话（Tree Sessions / `/fork`）、Prompt Caching 复用与原生 Markdown Skills。
- **插件化分发保持主包轻量**：主安装包不强绑大体积外部运行时；有条件的用户可一键在线下载或配置内网镜像 URL，完全物理断网的审计现场支持离线 `.zip` 导入（或发版期可选 `-BundlePiAgent` 预装）。
- **零门槛内网适配**：CPA 审计员继续在「设置 → AI / 模型」填内网模型的 `Base URL`、模型名与 API Key，后端自动同步生成隔离配置供 Pi 使用，无需接触 CLI 或 JSON 配置文件。

### 1.3 强制架构红线（继承 `AGENTS.md`）

1. **100% 离线与内网安全红线**
   - 启动 Pi 必须强制传入 `--offline`（并设置 `PI_OFFLINE=1`），禁止自动联网检查更新或拉取云端模型目录。
   - 前端零外部 CDN（延续 Vite `?worker` 本地打包 Monaco 0.58）；专用 Extension `duckquery-cpa.ts` 必须**零第三方 npm 依赖**，仅依赖 Node/Bun 内置 `fetch` 与 Pi SDK API，确保离线 Windows `pi.exe`（Bun 编译单文件）可稳定加载。
2. **Fail-Closed 安全与写审批边界**
   - 启动 Pi 必须强制传入 `-nbt`（`--no-builtin-tools`）、`-ne`（禁用自动发现未知外部扩展）、`--no-mcp`、`--no-approve`，彻底关闭默认 `bash` / `read` / `write` / `edit` 文件系统与命令行工具，防止账套脏数据触发 Prompt Injection 越权访问本机底稿。
   - 所有数据库查数必须通过内部 HTTP 回调经 `duckquery-api` 执行，强制经过 `ai_sql_guard.py`（`sqlglot` AST 只读白名单）与 `ScopeLimits`（前端勾选范围校验），**严禁 Pi 直接打开 `main.db`**（避免 DuckDB 单进程文件句柄锁冲突）。
   - 任何写操作（如建工作表落库）必须通过 Pi Extension UI（`ctx.ui.confirm`）阻塞并由用户在右侧对话栏显式点击确认；API Key 仅在后端同步至隔离配置文件，绝不下发前端。
3. **前端 UI 与编辑器性能红线**
   - 仅使用 `shadcn/ui` + Tailwind CSS v4 标准类 + `lucide-react`，严禁引入 MUI、自定义 CSS 变量或硬编码色值/arbitrary values；用户可见文本全量走 `react-i18next`（`zh` / `en` 成对维护）。
   - 对话栏与结果区中的所有只读 SQL 代码块统一使用 `frontend/src/components/SQLHighlight.tsx`（`monaco.editor.colorize()` 纯静态 DOM），**严禁在气泡列表里实例化 `monaco.editor.create()`**。
4. **前后端契约与财务防失真红线**
   - 任何端点或事件协议新增/变更前，必须先更新 `docs/API_CONTRACT_FE_BE.md`，前端统一经 `frontend/src/api/index.ts` barrel 导出（SSE 流式仅允许封装在 `frontend/src/api/*.ts` 内）。
   - AI 触发的建表或一键送到下方结果区执行后的导出流程，继续严格走 `api/core/data/ingestion_precision.py`（禁升 `DOUBLE`、长编码保文本）与 `api/core/data/financial_excel_export.py`（`openpyxl` 流式导出与 1,048,576 行前置拦截）。

---

## 二、目标架构设计

### 2.1 整体进程边界与数据流

```text
+----------------------------------------------------------------------------------+
| Frontend (React 18 + Monaco 0.58 + TanStack Query)                               |
|  - SQLEditor.tsx / SQLQueryPanel.tsx (选区、右键/悬浮 AI 入口、Diff 应用)          |
|  - ResultPanel.tsx (报错一键修复、结果摘要回传、接收对话 SQL 运行全量网格/导出)     |
|  - AiChatDrawer.tsx (真流式 SSE 渲染、SQLHighlight、确认卡片、会话树/Skill 面板)    |
|  - AISettings.tsx (插件安装/离线导入/内网地址/模型探针/引擎切换 builtin <-> pi)     |
+----------------------------------------+-----------------------------------------+
                                         | HTTP / SSE
                                         | POST /api/ai/agent/stream
                                         | POST /api/ai/agent/ui-response
                                         | /api/ai/plugins/pi/* & /api/ai/sessions/*
                                         v
+----------------------------------------------------------------------------------+
| duckquery-api (PyInstaller Sidecar / FastAPI)                                    |
|  - routers/ai.py            : engine 路由分发 (builtin Fallback <-> PiBridge)      |
|  - routers/ai_plugin.py     : 插件状态 / 在线下载 / 离线 Zip 导入 / SHA-256 校验    |
|  - routers/ai_internal_tools.py : 内部工具回调 (仅 127.0.0.1 + X-Internal-Token)  |
|  - core/services/pi_bridge.py   : 托管常驻 Pi RPC 子进程 + 协议转换 + 优雅停机      |
|  - core/services/pi_config_sync.py : AISettings -> 隔离 models.json 自动同步      |
+----------------------------------------+-----------------------------------------+
                                         | stdin / stdout (JSONL RPC + extension_ui)
                                         v
+----------------------------------------------------------------------------------+
| Pi Agent 子进程 (隔离二进制，无需 Node.js，--offline 零外网)                       |
|  pi.exe --mode rpc --offline -nbt -ne --no-mcp --no-approve                      |
|         --agent-dir   <UserData>/plugins/pi/agent-home                           |
|         --session-dir <UserData>/plugins/pi/sessions                             |
|         -e            <UserData>/plugins/pi/ext/duckquery-cpa.ts                 |
|         --skill       <UserData>/plugins/pi/skills                               |
+----------------------------------------+-----------------------------------------+
                                         | 本地 fetch (X-Internal-Token + run_id)
                                         v
             http://127.0.0.1:<DUCKQUERY_PORT>/api/ai/internal/tools/*
             (复用 ai_sql_guard / ScopeLimits / 联邦 ATTACH / connection_registry)
```

### 2.2 关键架构决策说明

1. **为什么由 `duckquery-api` 托管 Pi RPC 子进程（而不是前端或 Tauri Rust 直调）？**
   - **密钥隔离**：API Key 仍由后端解密并写入隔离目录的 `models.json`，不经 WebView、不暴露给前端。
   - **避免 DuckDB 文件锁**：DuckDB `main.db` 在同一进程外不可并发打开第二个写/读句柄；Pi 通过本地 HTTP 回调 `duckquery-api`，复用共享连接池、联邦 ATTACH 配置及 `connection_registry.interrupt_with_remote` 中断机制。
   - **统一桌面与 Docker 形态**：前端始终只与 `duckquery-api` 通信，不在 `frontend/src-tauri/src/lib.rs` 中额外维护一套子进程状态机；桌面端退出时复用 `api/run.py`（`start_parent_watchdog`）与 `api/core/common/server_control.py` 顺带清理 Pi 子进程，避免僵尸进程。
   - **规避 Windows 冷启动抖动**：Bun 编译版 `pi.exe`（约 60–100 MB）首次启动可能受 Windows Defender 扫描影响；由 `PiBridge` 维护**常驻/按会话复用的长生命周期 RPC 进程**（切会话时使用 RPC 切换指令而非每次对话重起进程）。
2. **为什么用单文件 `duckquery-cpa.ts` 直连内部 HTTP，而不是再启一层 `duckquery-mcp`？**
   - 若走 MCP，Pi 启动时还要再拉起一个 Python `duckquery-mcp` stdio 子进程，增加冷启动时间、进程清理面与环境依赖。
   - `duckquery-cpa.ts` 由 Pi 内置 `jiti` 直接加载，用原生 `fetch` 携带每次后端启动时随机生成的 `X-Internal-Token` 请求 `127.0.0.1:<DUCKQUERY_PORT>`，既少一层进程，也能直接利用 Pi Extension 的 `ctx.ui.confirm` / `tool_call` 拦截 / `appendEntry` 能力。
3. **隔离目录布局（与用户本机可能装过的 `~/.pi` 完全隔离）**
   ```text
   <UserData>/plugins/pi/                 # Windows: %APPDATA%/DuckQuery/plugins/pi/
   ├── bin/
   │   └── pi.exe                         # 受控版本 + SHA-256 校验通过的二进制
   ├── manifest.json                      # 版本号、来源、SHA-256、安装时间、校验状态
   ├── agent-home/                        # --agent-dir 指向此处
   │   ├── models.json                    # 由 pi_config_sync.py 从 AISettings 自动生成
   │   └── settings.json                  # 默认关闭自动遥测/联网特性
   ├── sessions/                          # --session-dir 指向此处（JSONL 树状会话）
   ├── ext/
   │   └── duckquery-cpa.ts               # App 随包内置并同步部署的零依赖 Extension
   └── skills/                            # 内置 CPA 审计 Skills + 事务所自定义 Markdown
   ```

### 2.3 工具集与权限矩阵（替代 Pi 默认 `bash / read / write / edit`）

| 工具名 | 权限级别 | 内部回调 / 行为 | 工作台交互与安全校验 |
|---|---|---|---|
| `search_tables` | 只读自动放行 | `/api/ai/internal/tools/search-tables` | 检索本地表与已授权联邦别名表，受 `ScopeLimits` 裁剪 |
| `describe_tables` | 只读自动放行 | `/api/ai/internal/tools/describe-tables` | 批量查表列名与数据类型（无采样、不耗查询预算） |
| `inspect_table` | 只读自动放行 | `/api/ai/internal/tools/inspect-table` | 本地表列结构 + 少量样例值（远端外表仅提示用受限查询探查） |
| `profile_table` | 只读自动放行 | `/api/ai/internal/tools/profile-table` | 受控执行 `SUMMARIZE` / 空值率 / 基数统计，1 步摸底账表 |
| `validate_sql` | 只读自动放行 | `/api/ai/internal/tools/validate-sql` | `ai_sql_guard` + 联邦 ATTACH + `EXPLAIN` 干跑校验 |
| `run_query` | 只读自动放行 | `/api/ai/internal/tools/run-query` | `ai_sql_guard` + 联邦查询 + 100 行 / 20s 限行可中断；返回 `query_id` 与结构化摘要，气泡可一键「在下方结果区运行全量」 |
| `propose_sql_edit` | 交互预览 | 先过 `validate_sql` 再发射提案事件 | 触发前端 `sql_edit_proposal`，支持局部选区 / 全文 Diff 预览（`SQLChangePreviewDialog`）或新建 Tab |
| `propose_chart` | 只读渲染 | 基于已运行列信息校验 `ChartSpec` | 发射 `chart_proposal`，在对话中展示图表卡片并支持一键切入下方 `ChartView` |
| `propose_save_table` | **显式审批门控** | Extension 调 `ctx.ui.confirm` 阻塞 → 审批后调 `/api/ai/internal/tools/save-table` | 前端渲染确认卡片；仅用户点击确认后才写 `main.db`，完成后触发 `invalidateAfterTableCreate()` |

---

## 三、API 契约与事件协议草案

> **强约束**：任何端点实现前，必须先同步更新 `docs/API_CONTRACT_FE_BE.md` 对应章节，并在 `frontend/src/api/index.ts` barrel 统一导出。

### 3.1 插件管理与引擎设置契约（`api/routers/ai_plugin.py` → `frontend/src/api/aiPluginApi.ts`）

- **`GET /api/ai/plugins/pi`**：返回插件状态 `{ installed, version, expected_version, binary_path, sha256_ok, running, engine_active, last_verified_at, error }`。
- **`POST /api/ai/plugins/pi/install`**：请求 `{ source_url?: string, expected_sha256?: string }`，启动后台异步下载（默认指向锁定版本官方包，支持填内网 HTTP 镜像地址）；返回 `{ task_id, status: "downloading" }`。
- **`POST /api/ai/plugins/pi/import`**：`multipart/form-data` 上传离线 `.zip`（支持可选 `expected_sha256`），安全解压（防 Zip Slip）、校验二进制与版本后启用。
- **`GET /api/ai/plugins/pi/install-progress`**：返回 `{ status: "idle" | "downloading" | "verifying" | "ready" | "error", progress_pct, bytes_done, bytes_total, message }`。
- **`POST /api/ai/plugins/pi/verify`**：执行 `pi --version --offline` + 向当前默认内网模型发送最小 `tool_call` 探针，返回 `{ binary_ok, version, model_tool_call_ok, latency_ms, diagnostic }`。
- **`DELETE /api/ai/plugins/pi`**：先优雅停掉托管的 Pi RPC 进程，再清理 `bin/` 与插件状态（保留可选 `keep_sessions` 控制是否保留历史对话）。
- **`PUT /api/settings/ai` 扩展字段**（`api/routers/ai.py` + `frontend/src/api/aiApi.ts`）：
  - `engine: "builtin" | "pi"`（默认 `"builtin"`，未装插件时强制回落 `"builtin"`）
  - `pi_plugin_source_url: string | null`（持久化机构内网下载源）

### 3.2 Agent 流式与工作台交互契约（扩展 `api/routers/ai.py` & `frontend/src/api/agentApi.ts`）

- **`AgentContext` 扩展字段（向后兼容旧字段）**：
  - `selection?: { sql: string; start_line: number; start_column: number; end_line: number; end_column: number }`
  - `last_execution?: { sql: string; status: "success" | "error"; row_count?: number; columns?: { name: string; type: string }[]; sample_rows?: Record<string, unknown>[]; error_message?: string }`
  - `engine_override?: "builtin" | "pi"`
  - `skill?: string`（如 `"trial-balance-reconcile"`）
- **`POST /api/ai/agent/stream`（SSE）新增事件类型**（保留已有 `run_started` / `tool_started` / `tool_completed` / `answer` / `error` / `done`）：
  - `text_delta`: `{ run_id, delta }`（真流式正文增量）
  - `thinking_delta`: `{ run_id, delta }`（可选折叠思考过程）
  - `tool_update`: `{ run_id, tool_call_id, tool, summary }`（长查询进度更新）
  - `sql_edit_proposal`: `{ run_id, proposal_id, target: "selection" | "full" | "new_tab", sql, summary, validated: boolean }`
  - `chart_proposal`: `{ run_id, spec: ChartSpec, query_id }`
  - `ui_request`: `{ run_id, request_id, method: "confirm" | "select" | "input", title, message, options?, payload? }`（Extension UI 阻塞审批请求）
- **`POST /api/ai/agent/ui-response`**：请求 `{ run_id, request_id, confirmed?: boolean, value?: string, cancelled?: boolean }`，将用户交互结果写入对应 Pi RPC 子进程 stdin。
- **会话管理端点（基于 Pi 原生 JSONL 会话树，只存对话与 SQL Provenance，不存全量表行）**：
  - `GET /api/ai/sessions`
  - `GET /api/ai/sessions/{session_id}`
  - `POST /api/ai/sessions/{session_id}/fork`（基于树节点/条目分叉新对话）
  - `DELETE /api/ai/sessions/{session_id}`

### 3.3 内部工具回调契约（`api/routers/ai_internal_tools.py`）

- 所有接口仅绑定后端本地进程内部鉴权（启动时生成高熵随机 `X-Internal-Token` 经环境变量/内存注入 Pi Extension，仅接受 `127.0.0.1` 来源且携带当前有效 `run_id` 上下文）：
  - `POST /api/ai/internal/tools/search-tables`
  - `POST /api/ai/internal/tools/describe-tables`
  - `POST /api/ai/internal/tools/inspect-table`
  - `POST /api/ai/internal/tools/profile-table`
  - `POST /api/ai/internal/tools/validate-sql`
  - `POST /api/ai/internal/tools/run-query`
  - `POST /api/ai/internal/tools/save-table`（需核验前端 `ui_response` 已记录本次 `confirm=true` 审批令牌，双保险防止绕过前端审批直接写库）

---

## 四、分阶段开发计划与 TODO 清单

### Phase 0：前置 PoC 与内网模型兼容性验证（预估 1–2 天）

> 目标：在不动主仓库核心逻辑前，先在本地用最小实验把“Windows 断网运行 + 零依赖 Extension + 内网大模型 Tool Calling”三大不确定性彻底证伪或坐实。

- [ ] **P0-1 锁定 Pi 基准版本与二进制资产**
  - 在目标平台（Windows x64 + 开发机 macOS）下载并记录指定版本的独立包（`pi-windows-x64.zip` / macOS 对应产物）及其官方 SHA-256，验证包体积与冷启动耗时。
- [ ] **P0-2 验证断网 / 无 Node.js / 无 Git Bash 环境下的 RPC 行为**
  - 在纯净 Windows 环境（无 Node、无 Git Bash、断网）实测：
    `pi.exe --mode rpc --offline -nbt -ne --no-mcp --no-approve --agent-dir <tmp> --session-dir <tmp> -e <test.ts>`
  - 确认：① 零外网请求；② 不报 `No bash shell found` 或 `fd/rg` 下载报错；③ 零第三方 npm 依赖的 `.ts` Extension 能被正常加载；④ 关闭 stdin 或发优雅退出命令后子进程 cleanly 退出、无残留句柄。
- [ ] **P0-3 验证企业内网大模型 `models.json` 适配与 Tool Calling 稳定性**
  - 构造内网模型（如 Qwen / DeepSeek / GLM 托管的 OpenAI 兼容或 Anthropic 兼容网关）的 `models.json` 配置（含 `compat` 参数调优）。
  - 验证多轮工具调用（`search_tables` → `describe_tables` → `run_query` → 报错修正 SQL → 最终中文归纳）以及 `ctx.ui.confirm` 阻塞等待响应在 RPC 模式下稳定工作。
- [ ] **P0-4 输出《Pi 锁版与模型兼容性基线记录》**
  - 确定最终锁定的 Pi 版本号、SHA-256 清单、各内网模型网关所需的 `compat` 默认值模板，以及不支持 Tool Calling 的兜底判定标准。

---

### Phase 1：后端 `PiBridge`、内部工具层与 `duckquery-cpa.ts` Extension

> 目标：在后端打通“Pi RPC 托管 + 安全工具回调 + 原生配置文件同步 + 与现有 `/api/ai/agent/*` 契约对接”。

- [ ] **P1-1 先行更新前后端 API 契约文档**
  - 在 `docs/API_CONTRACT_FE_BE.md` 中新增 §9.3 扩展说明（新 SSE 事件、`ui-response`、会话管理与内部约定说明）以及 `aiPluginApi` 插件管理端点定义。
- [ ] **P1-2 实现内部工具路由 `api/routers/ai_internal_tools.py`**
  - 实现进程内随机 `X-Internal-Token` 生成与强校验（非本地回环或 Token 不匹配一律返回 `403`）。
  - 注册 `search-tables` / `describe-tables` / `inspect-table` / `run-query`（复用 `ai_agent_tools.py`、`ai_sql_guard.py` 与 `ScopeLimits`、`run_id` 绑定当前请求的 `attach_configs` 与授权范围）。
  - 新增 `profile_table`（安全引用标识符后执行 `SUMMARIZE` + 空值/基数统计，严格限列与超时）与 `validate_sql`（过 `ai_sql_guard` + 联邦 `ATTACH` + `EXPLAIN` 干跑）。
  - 新增 `save-table`（复用 `save_as_table` 语义与防撞名安全校验，强制核对一次性审批令牌）。
- [ ] **P1-3 实现隔离配置同步器 `api/core/services/pi_config_sync.py`**
  - 读取 `ai_config.load_ai_settings()` 并解密 Key，自动生成 `<UserData>/plugins/pi/agent-home/models.json` 与 `settings.json`（仅在内存/受限用户目录中更新，文件权限最小化，支持 5 类已有 Provider 映射到 Pi Provider 格式）。
  - 每次用户在 `AISettings` 保存配置时同步触发刷新。
- [ ] **P1-4 实现核心托管桥梁 `api/core/services/pi_bridge.py`**
  - 进程生命周期管理：懒加载拉起常驻 Pi RPC 子进程，维护命令请求 ID 关联、`active_runs` 事件流队列及 `ui_request` Future 挂起表（支持超时回收）。
  - 取消与中断联动：前端断连或 `AbortSignal` 取消时，同时向 Pi stdin 发送 `abort` 并调用 `ai_agent_tools.interrupt_run(run_id)` 中断正在运行的 DuckDB / 联邦查询。
  - 运行态与优雅停机：接入 `api/run.py`（`start_parent_watchdog`）与 `api/core/common/server_control.py` / FastAPI lifespan shutdown，应用退出时先终止 Pi RPC 子进程再关 DuckDB。
  - 将 Pi JSONL 事件流归一化映射为既有 + 新增 SSE 事件（`text_delta` / `tool_started` / `tool_update` / `tool_completed` / `sql_edit_proposal` / `chart_proposal` / `ui_request` / `answer` / `error` / `done`）。
  - 同步落账观测表 `system_agent_runs`（记录 `engine="pi"`、耗时、步数、SQL 次数与终止原因，不落敏感数据）。
- [ ] **P1-5 编写零依赖内置 Extension `api/assets/pi/duckquery-cpa.ts`**
  - 确保不依赖任何第三方 npm 包，仅使用纯 TypeScript + `fetch` + Pi 注入 API。
  - 注册第 2.3 节全部 9 个工具；注入“只读、Grounding 必须基于本次 `run_query` 结果、DuckDB 双引号方言、数值严谨性”系统约束。
  - 为 `propose_save_table` 接通 `ctx.ui.confirm` 审批流，并把 `run_id` / `scope` / `selection` / `last_execution` 从上下文透传至内部工具请求头。
- [ ] **P1-6 扩展 `api/routers/ai.py` 路由分发与会话接口**
  - 在 `_prepare_agent` / `agent_stream_route` 中支持 `engine = "pi"` 分发（当插件不可用或特定一次性模式如 `suggest_chart` 可按配置选择直走内置高速引擎或 Pi）。
  - 新增 `POST /api/ai/agent/ui-response` 与 `/api/ai/sessions*` 路由。
- [ ] **P1-7 后端单元测试与质量门禁**
  - 在 `api/tests/` 新增 `test_pi_bridge.py`、`test_pi_config_sync.py`、`test_ai_internal_tools.py`（使用 mock RPC 进程覆盖流式拼接、断连取消、越权 SQL 拦截、未审批写库拒绝、崩溃自动重启）。
  - 运行全量 `pytest` 与全项目 `pylint`（10/10，保证无 W9020–9023 中文异常/日志）。

---

### Phase 2：插件一键下载 / 内网镜像 / 离线导入与打包支持

> 目标：让内网 CPA 审计员能通过 UI 零命令行完成插件安装、离线导入、探针校验与引擎切换。

- [ ] **P2-1 实现插件管理器 `api/core/services/pi_plugin_manager.py` 与路由 `api/routers/ai_plugin.py`**
  - 维护锁定的平台资产清单（版本号、默认下载 URL、官方 SHA-256、最小文件结构校验）。
  - 参照 `api/routers/duckdb_extensions.py` 实现后台安装任务状态与进度查询（`GET /install-progress`），支持传入自定义内网 URL（校验仅允许 `http://` / `https://`）。
  - 实现断网离线 `.zip` 导入（防 Zip Slip 路径穿越清洗，兼容单 exe 直包或带子目录压缩包，强制 SHA-256 校验与版本探针）。
  - 从包内 `api/assets/pi/` 自动播种同步 `duckquery-cpa.ts` 与默认 CPA Skills 到 `<UserData>/plugins/pi/`（主程序升级时自动更新内置 Extension 与内置 Skills，不动用户自建 Skill）。
  - 实现 `verify` 动作：检查 `pi --version` 与向当前配置的模型发送最小 `tool_call` 探针，返回明确中英文诊断建议。
- [ ] **P2-2 同步 PyInstaller Spec 与打包脚本**
  - 更新 `api/duckquery.spec`，将 `api/assets/pi/`（`duckquery-cpa.ts` 与默认 Skills Markdown）打入 `datas` 中随 sidecar 下发。
  - 在 `scripts/build-windows-offline.ps1` 增加可选参数 `-BundlePiAgent`（及可选 `-PiArchivePath`），支持在需要“开箱全量内网大包”时将锁定版 `pi-windows-x64.zip` 预置进构建产物并在首次启动 seed 到用户目录。
  - 更新 `api/scripts/frozen_smoke.py` 验证冻结包内 `assets/pi/` 资源可读且插件状态路由正常返回。
- [ ] **P2-3 前端 API 模块与 TanStack Query Hooks**
  - 在 `frontend/src/api/aiPluginApi.ts` 封装插件状态、安装、离线导入、进度轮询、校验与卸载 API，并同步在 `frontend/src/api/index.ts` barrel 导出；扩展 `frontend/src/api/aiApi.ts` 的 `AiSettings` 类型。
  - 新增 `frontend/src/hooks/usePiPluginStatus.ts`（TanStack Query 管理状态与轮询）。
- [ ] **P2-4 在设置页 `frontend/src/Settings/AISettings.tsx` 增加「高级 Agent 引擎（Pi）」面板**
  - 展示引擎选择开关：**内置轻量引擎（默认）** vs **Pi 高级分析引擎（需安装插件）**。
  - 插件状态卡片：未安装 / 下载中进度条 / 已就绪（显示版本号与校验状态）/ 异常报错。
  - 提供三个零门槛操作入口：**「一键下载安装」**、**「配置内网下载地址」**、**「导入离线安装包（.zip）」**。
  - 提供**「测试模型工具调用（Tool Calling 探针）」**按钮，帮审计员确认所配内网模型支持工具调用；否则提示切换模型或回退内置引擎。
- [ ] **P2-5 补齐 i18n（`zh` / `en`）与前端单测**
  - 在 `frontend/src/i18n/locales/{zh,en}/common.json` 成对补齐词条。
  - 补充 `usePiPluginStatus` 与 `AISettings` 相关 Vitest 测试。

---

### Phase 3：工作台 Cursor 级交互打通（编辑器 ↔ 结果区 ↔ 右侧栏）

> 目标：无论使用内置引擎还是 Pi 插件，用户在工作台都拥有完整的 Cursor 级 SQL 编辑与数据分析闭环体验。

- [ ] **P3-1 扩展前端工作台上下文总线与状态同步**
  - 扩展 `frontend/src/Query/SQLQuery/ai/agentChatBus.ts`：除 `sqlByTab` 外，同步当前激活编辑器选区 `selectionByTab`、最近一次执行结果/报错摘要 `lastExecution`、以及注册「发送到对话」与「局部选区替换」方法。
  - 在 `frontend/src/Query/SQLQuery/SQLQueryPanel.tsx` 与 `frontend/src/hooks/useQueryRunner.ts`（`useQueryWorkspace.ts`）中将选区坐标与最近执行列/行数/前 10 行样例或报错同步入总线。
  - 扩展 `frontend/src/api/agentApi.ts`：`streamAgent` 支持透传 `selection` / `last_execution` 与解析新 SSE 事件（`text_delta`、`thinking_delta`、`sql_edit_proposal`、`chart_proposal`、`ui_request`），新增 `sendAgentUiResponse` 与会话 CRUD 函数并入 `index.ts` barrel。
- [ ] **P3-2 升级 `SQLEditor.tsx` 右键菜单与划选悬浮操作**
  - 在 `frontend/src/Query/SQLQuery/SQLEditor.tsx` 自定义右键菜单及划选悬浮条中新增：
    - **「添加到 AI 对话」**（快捷键 `Cmd/Ctrl + Shift + L`，将选区引用标签带入右侧栏输入框并聚焦）
    - **「AI 解释选中 SQL」**
    - **「AI 改写 / 优化选中 SQL」**
- [ ] **P3-3 升级 `ResultPanel.tsx` 报错闭环**
  - 在 `frontend/src/Query/ResultPanel/ResultPanel.tsx` 的 `renderErrorPanel` 中：
    - 为 `repair_sql` 产出的 `fixed_sql` 增加**「预览 Diff 并应用」**按钮（复用 `SQLChangePreviewDialog.tsx`，不再只是干展示代码块）；
    - 增加**「转入右侧 AI 深入排查」**按钮，自动带入失败 SQL 与报错打开右侧栏并发起分析。
- [ ] **P3-4 升级 `AiChatDrawer.tsx` 与 `QueryTabs/index.tsx` 交互闭环**
  - **真流式文本渲染**：消费 `text_delta` 增量更新消息内容（有真流式事件时跳过 `setInterval` 假打字机；仅对旧版 `builtin` 非流式回包保留平滑展示）。
  - **SQL 卡片合规高亮与多动作**：用 `frontend/src/components/SQLHighlight.tsx`（`monaco.editor.colorize()`）替换裸 `<pre><code>`，提供 3 个按钮：
    1. **「预览 Diff / 应用修改」**（支持识别 `target === "selection"` 做局部区间替换，或整篇替换，复用并扩展 `SQLChangePreviewDialog.tsx`）
    2. **「新建 SQL 标签打开」**
    3. **「在结果区运行」**（直接调用 `handleQueryExecute` 进下方列表式运行记录，免费联动 DataGrid 筛选、ChartView 图表与财务级 `.xlsx` 导出）
  - **交互式确认卡片与内嵌图表**：
    - 收到 `ui_request`（如 `propose_save_table`）时在气泡内渲染确认卡片，用户点「确认落表 / 取消」后调 `sendAgentUiResponse`，落表成功触发 `invalidateAfterTableCreate()`。
    - 收到 `chart_proposal` 时在对话内渲染轻量预览卡片，并带「在下方图表区打开」按钮。
  - **会话历史与分叉管理**：在 `AiChatDrawer.tsx` 顶部接入历史会话下拉列表（新建 / 切换 / 删除 / 分叉会话 `/fork`）。
- [ ] **P3-5 补齐前端组件与集成测试**
  - 扩展 `QueryWorkspace.aiDock.test.tsx`、`QueryTabs.aiPreview.test.tsx`、`agentApi.sse.test.ts` 与 `AiChatDrawer` 新增单测（流式增量、选区局部应用、一键送结果区、UI 审批回传、会话切换）。

---

### Phase 4：CPA 审计专属 Skills 资产与进阶体验（按需迭代）

> 目标：沉淀开箱即用的审计分析方法论，提升长程审计工作效率。

- [ ] **P4-1 预置首批 CPA 审计 Markdown Skills（`api/assets/pi/skills/`）**
  - `financial-sql-rules.md`：科目编码文本匹配、借贷方向、红冲/负数处理、金额精度校验等 DuckDB 规范。
  - `trial-balance-reconcile.md`：科目余额表试算平衡勾稽（期初/发生/期末与上下级汇总核对）。
  - `journal-entry-testing.md`：序时账风险测试（大额异常、整数金额、非工作日/深夜过账、摘要敏感词与借贷异常组合）。
  - `ar-ap-aging.md`：往来款项账龄重分类与大额长期挂账识别。
  - `revenue-cutoff.md`：资产负债表日前后收入确认截止性抽样检查。
- [ ] **P4-2 右侧栏 Skill 快捷选择器与底稿导出**
  - 在 `AiChatDrawer.tsx` 输入框接入 `/` 指令与 Skill 选择芯片（`/skill:name`），支持将事务所自定义 `.md` 模板放入用户目录即时生效。
  - 支持将单次分析对话一键导出为**可审计分析底稿（`.md`）**：包含分析问题、结论、每一步实际执行过的 SQL 与引用数据表清单（`evidence`）。
- [ ] **P4-3 进阶：Monaco 编辑器内 Inline Edit（`Cmd/Ctrl + K`）**
  - 基于 Monaco `IContentWidget` 在选中 SQL 上方弹出迷你指令输入框，调用轻量 `generate_sql` / `repair_sql` 或 Pi 快速单轮指令，在编辑器内以 Diff 装饰直接 Accept / Reject（不新增第二个常驻编辑器实例）。

---

## 五、关键工程风险与缓解清单

| 风险项 | 具体表现 | 缓解策略 |
|---|---|---|
| **Windows 杀软冷启动延迟** | Bun 编译的 `pi.exe`（60–100 MB）首次运行被 Defender 实时扫描导致前 5–10 秒超时 | `PiBridge` 维护常驻单 RPC 进程并跨会话复用；仅在用户真正触发分析或启用插件时预热；首次自检给出加载中明确提示 |
| **Pi 上游协议 / 包结构漂移** | Pi 迭代较快，CLI 参数或 RPC 事件字段跨大版本可能微调 | 插件管理器硬锁定经冒烟测试通过的具体版本号与 SHA-256，绝不自动拉取 `latest`；对 `rpc-types` 做宽松解析并保留 `builtin` 回退开关 |
| **内网小模型 Tool Calling 不稳定** | 部分内网本地部署模型（如旧版量化模型）不支持原生 `tools` 或参数格式易错 | 插件自检页内置 `tool_call` 最小探针；支持在 `models.json` 细粒度配置 `compat`；对确实不支持的模型自动提示切回 `builtin` 引擎 |
| **离线 Extension 加载外部依赖失败** | `.ts` 扩展若 `import` 外部 npm 包，断网机器因无 `node_modules` 启动即报错 | 架构红线强制 `duckquery-cpa.ts` 零第三方依赖，仅用原生 `fetch` 与 Pi 运行时注入 API，并在 Phase 0 断网虚拟机实测 |
| **子进程僵尸与本地回调端口安全** | 应用异常退出留下孤儿 `pi.exe`，或本机其他程序探测内部工具端口 | `PiBridge` 绑定 `api/run.py` parent watchdog + `server_control` 停机钩子；内部工具路由强制仅限 `127.0.0.1` + 启动随机 `X-Internal-Token` + 写操作一次性确认令牌 |

---

## 六、验收与质量门禁清单（合并前必过，对应 `AGENTS.md` §11）

### 6.1 后端与打包验收

- [ ] `docs/API_CONTRACT_FE_BE.md` 已先于代码完成更新并与实现逐字段一致
- [ ] `cd api && ../.venv/bin/python -m pytest tests -q` 全部通过（含 `test_pi_bridge` / `test_ai_internal_tools` / 插件导入与安全校验测试）
- [ ] `cd api && ../.venv/bin/python -m pylint --rcfile=.pylintrc routers/ core/ models/ utils/ services/` 达到 **10.00/10**（无 W9020–9023）
- [ ] `api/scripts/frozen_smoke.py` 在 PyInstaller 打包产物上执行通过（验证 `assets/pi/` 随包可用）
- [ ] `scripts/build-windows-offline.ps1`（及可选 `-BundlePiAgent`）打包 NSIS 安装包成功并通过断网验证

### 6.2 前端与交互验收

- [ ] 仅使用 `shadcn/ui` + Tailwind v4 标准类 + `lucide-react`，无硬编码颜色 / arbitrary values / `!important`
- [ ] 所有后端 API 请求经 `@/api` barrel 导出与消费；服务端状态走 TanStack Query，落表后触发 `cacheInvalidation.ts`
- [ ] 所有用户可见文案已补齐 `zh` / `en` i18n 词条
- [ ] 对话栏 SQL 展示使用 `SQLHighlight.tsx`（`monaco.editor.colorize()`），无额外常驻 Monaco 实例，零外部 CDN
- [ ] `cd frontend && npm run lint && npx tsc --noEmit && npm run test && npm run build` 全部零错误零警告通过
