# 查询执行流程与引号逻辑

## 部署与 API 入口

| 模式 | 前端 | 后端 | 说明 |
|------|------|------|------|
| Docker（推荐） | http://localhost:48000 | API 经 nginx `/api/` → `:8000` | 见项目 `README.md` |
| 本地开发 | http://localhost:48000（Vite） | http://localhost:48001 | Vite 代理 `/api` |

契约全表：[`docs/API_CONTRACT_FE_BE.md`](../API_CONTRACT_FE_BE.md)。

**已移除（勿再实现）**：`POST /api/execute_sql`、`GET/DELETE /api/duckdb_tables*`。同步查询仅使用 § 统一架构 中的两个端点。

---

## 概述

DuckQuery 使用统一的查询执行模式：

1. **DuckDB 本地查询** - 直接在 DuckDB 中执行
2. **外部数据库查询** - 统一通过 DuckDB ATTACH 机制执行（联邦查询）

## 统一架构（v2.0）

### 设计原则

**所有涉及外部数据库的查询都通过 ATTACH 机制执行**，不再区分"单外部表查询"和"联邦查询"。

| 场景 | API | SQL 格式 |
|------|-----|---------|
| DuckDB 本地表 | `/api/duckdb/execute` | `SELECT * FROM table` |
| 外部表（MySQL/PostgreSQL/SQLite） | `/api/duckdb/federated-query` | `SELECT * FROM mysql_prod.orders` |
| 跨库 JOIN | `/api/duckdb/federated-query` | `SELECT * FROM mysql_prod.orders JOIN local_table` |

### 优点

1. **前端逻辑简化**：只需判断是否涉及外部表
2. **标识符按需引号**：简单名无引号，必要时才用 DuckDB 双引号定界
3. **SQL 语法一致**：用户写的 SQL 始终是 DuckDB 语法
4. **便于扩展**：联邦查询（跨库 JOIN）自然支持
5. **减少 bug**：不会再出现 API 选择错误的问题

---

## 引号规范（按需双引号）

**重要**：引号**不是**联邦查询的识别手段。是否走 `/api/duckdb/federated-query` 由 `attach_databases`、SQL 解析出的 `alias.table` 前缀、选中外部表等决定，与 SQL 中带不带引号无关。

### MySQL / DataGrip 双引号字符串（兼容层）

DuckDB **不能**像 MySQL（非 `ANSI_QUOTES`）那样把 `"literal"` 当字符串；双引号在 DuckDB 里表示**标识符**。

为贴近 DataGrip 手写习惯，联邦查询在**执行前**会做一层归一化（前端 `normalizeMysqlDoubleQuotedStringsForDuckdb`、后端 `normalize_mysql_double_quoted_strings_for_duckdb`）：

| 场景 | 行为 |
|------|------|
| `IN ("A", "B")`、`= "x"` 等 | `"…"` → `'…'` |
| `"schema"."table"` | 保留双引号（限定标识符） |

仍建议新 SQL 优先使用单引号字符串；兼容层不覆盖 `AS "alias"` 等全部 MySQL 方言。

```typescript
// frontend/src/utils/sqlUtils.ts
export function needsQuoting(identifier: string): boolean { /* … */ }
export function quoteIdent(identifier: string, _dialect: SqlDialect): string {
  if (!needsQuoting(identifier)) return identifier;
  const escaped = identifier.replace(/"/g, '""');
  return `"${escaped}"`;
}
```

**规则摘要**：
- 简单标识符（`[a-zA-Z_][a-zA-Z0-9_]*`、非保留字）：生成 SQL 时**不加引号**，如 `mysql_prod.orders`
- 含空格、含 `"`、以数字开头、含 `-` 等非字母数字下划线、SQL 保留字、需保留大小写时：**加双引号**
- 点号仅用于分段拼接（`alias.schema.table`），不对整段 `a.b` 一次性 quote

**原因**：
- 所有查询最终在 DuckDB 执行；`mysql_alias.orders` 与 `"mysql_alias"."orders"` 在常见简单名下均可执行
- 可读 SQL 更接近传统客户端，降低书写心理负担

---

## 外部表引用格式

### 生成函数

```typescript
// frontend/src/utils/sqlUtils.ts
export function generateExternalTableReference(table: SelectedTable): {
  qualifiedName: string;
  attachDatabase: AttachDatabase | null;
}
```

### 示例

| 表类型 | 输入 | 输出 |
|--------|------|------|
| MySQL 表 | `{ name: 'orders', connection: { name: 'prod_db', type: 'mysql' } }` | `mysql_prod_db.orders` |
| PostgreSQL 表（带 schema） | `{ name: 'users', schema: 'public', connection: { name: 'pg_db', type: 'postgresql' } }` | `postgresql_pg_db.public.users` |
| DuckDB 本地表 | `{ name: 'local_table', source: 'duckdb' }` | `local_table` |

---

## 交互与数据流

### 1. DuckDB 本地查询与表浏览（不覆盖编辑区）

```
用户操作左侧表：
  - 单击/双击表名 → 选中表并在左侧底部打开「表详情」抽屉（字段 / 详情；外部数据库按需显示分区，DuckDB 不展示分区，零全表扫描），不向编辑区写入或覆盖 SQL
  - 悬停表行 / 表详情顶部 → 一键复制默认格式化后的 SELECT * FROM ... LIMIT N; 或建表 DDL
  - 右键表名 →「打开预览 SQL（100 行）」（若当前 SQL 标签已有内容则新建标签填入，否则就地填入，均不自动执行）/「预览数据」/「导出数据」（支持 CSV / Parquet / Excel `.xlsx`）等
    ↓
用户编写或划选 SQL 后点击「执行」/「部分运行」（或 Ctrl/Cmd+Enter）
    ↓
调用 executeDuckDBSQL(sql)（分号分隔多语句按序串行调用，遇错或取消即停）
    ↓
POST /api/duckdb/execute { sql, is_preview: true }
    ↓
结果写入底部「运行记录」列表与「结果 / 日志 / 概览」视图
```

### 2. 外部表查询（统一使用 ATTACH）

```
用户引用外部表（如 mysql_sorder.store_order.bschool_order）
    ↓
前端按 AST/词法自动识别别名并生成 attachDatabases: [{ alias: 'mysql_sorder', connectionId: 'xxx' }]
    ↓
调用 executeFederatedQuery({ sql, attachDatabases })
    ↓
POST /api/duckdb/federated-query {
  sql,
  attach_databases: [{ alias: 'mysql_sorder', connection_id: 'xxx' }],
  is_preview: true
}
    ↓
后端执行:
  1. ATTACH 外部数据库到 DuckDB（使用别名 mysql_sorder）
  2. 在 DuckDB 中执行 SQL
  3. DETACH 外部数据库
    ↓
返回结果并记入「运行记录」
```

---

## 关键实现（结构描述 + 指针；不贴长代码，以源码为准）

### 前端执行链（`frontend/src/hooks/useQueryWorkspace.ts`）

- `TableSource.type` 联合类型为 **`'duckdb' | 'federated' | 'quack'`**（`types/queryWorkspace.ts`）；早期的 `'external'` 分支已删除。
- 调用链：`handleQueryExecute`（薄封装，支持 `propagateError` 与 `batch` 元信息）→ `executeQuery` → `runSqlQuery`（按 `source.type` 分支调 `executeDuckDBSQL` / `executeFederatedQuery` / `executeQuackQuery`）。
- **划选「部分运行」与多语句串行执行**（`Query/SQLQuery/SQLQueryPanel.tsx` + `SQLEditor.tsx` + `sqlStatementAtCursor.ts`）：
  - 编辑器有高亮选区时，工具栏主按钮自动切换为「部分运行」（同步提供选区附近悬浮运行按钮与右键菜单），下拉保留「运行全部语句」；`Ctrl/Cmd+Enter` 优先运行选区或光标所在子语句，且**绝不覆盖**编辑器完整脚本。
  - 提交文本按分号（忽略字符串/注释/`$$` 块内分号）拆分后**串行执行**，每条语句带 `propagateError: true` 与 `batch: { batchId, statementIndex, statementTotal }`，遇首个错误（定位映射回编辑器绝对行列）或用户取消立即中止后续语句。
- **槽位化并发控制**：每个结果槽（单结果槽 / 每条运行记录）由 `beginQueryExecution` 独立分配 `requestId` + `AbortController`；响应回来先查 `isStale`，**过期响应直接丢弃**（多记录并发刷新竞态修复）。
- **列表式运行记录**（`DEFAULT_QUERY_RESULT_SETTINGS.retainQueryResults = true`，组件 `ResultPanel` 经 `ExecutionRecordsList` + `ExecutionLogView` + `ExecutionOverviewView` 渲染）：默认开启左侧可折叠、支持鼠标拖拽或键盘方向键调整宽度并持久化至 `localStorage`（`duckquery.executionRecordsWidth`，双击手柄重置 `240px`）的「运行记录」栏（展示实时 `activeExecution` 进度、置顶与最新优先排序、支持悬停/双击/右键内联重命名 `customName` 并同步至搜索、概览与单/多 Sheet Excel 工作表名、重跑/固定/清理）与右侧「结果 | 日志 | 概览」子视图；成功与失败均保留独立记录与日志，工作区级 `lastFailure` 仍支持 `retryLastFailure` 一键重跑。
- **SQL 补全引号修复、中文标点告警与三层报错中文化**：
  - **引号感知补全**：`api/core/services/sql_autocomplete_service.py` 与 `frontend/src/Query/SQLQuery/monacoDuckDBCompletion.ts` 在未闭合双引号上下文中抑制关键字/运算符并消费 Monaco 自动配对的尾引号 `"`，消除 `"中文列名""` 重复引号。
  - **SQL 语义中文/全角标点告警**：`SQLEditor.tsx` 与 `SQLChangePreviewDialog.tsx` 关闭 Monaco 内置 `unicodeHighlight`（因 DuckDB SQL 将 `"..."` 词法归类为 `identifier` 而非 `string`），由 `monacoChinesePunctuation.ts` 统一渲染 `.dq-sql-fullwidth-punct` 黄色方框高亮——完整闭合的 `"..."`、`'...'`、`$$...$$` 与注释内中文符号均不误报，被弯引号破坏定界的错误仍精准标出。
  - **三层报错中文化与原文保留**：后端 `assert_no_dangerous_write`（`api/core/common/sql_syntax_diagnostics.py`）对词法错误、中文/全角标点、多语句与未识别语句开头返回纯英文结构化 `details.error_kind`、`sql_location` 与 `fullwidth_punctuation`（保留只读写保护拒绝文案）；前端 `frontend/src/utils/sqlErrorLocalizer.ts` 按「结构化 `error_kind`/错误码 → DuckDB 2.0 高频报错模式 → DuckDB 错误前缀」三层实时译为中文分类、摘要与排错建议，同步渲染于结果错误区（含可折叠「查看原始报错详情」）、日志、概览、Toast 与 Monaco 诊断提示；传给 AI 修复、引擎自愈横幅与日志复制的仍为原始英文报文。
- 表预览（`QueryWorkspace.tsx` `handlePreview`）：`SELECT * FROM {qualifiedName} LIMIT {maxQueryRows}`——LIMIT 来自 `useAppConfig().maxQueryRows`（**不是**硬编码 10000），带 try/catch + `showErrorToast`。

### 同步查询取消（前后端全链路）

- 前端每个同步请求带 `X-Request-ID` 头；取消时 `useQueryWorkspace.cancelQuery` 按槽位 `abort()` HTTP 请求，**并**调 `cancelSyncQuery(requestId)`（`queryApi.ts`）；多语句串行期间点取消同步置位 `serialCancelledRef` 阻断后续语句调度。
- 后端 `POST /api/query/cancel/{request_id}`（`api/routers/query_cancel.py`）经 `connection_registry.interrupt(f"sync:{request_id}")` **真正中断**服务端正在执行的 DuckDB 连接——不只是断开 HTTP。
- `/api/duckdb/execute` 与 `/api/duckdb/federated-query` 都以 `sync:{X-Request-ID}` 注册连接,取消对两者一致生效。

### 联邦执行的服务端增强（2026-06 起）

- `POST /api/duckdb/federated-query` 在 ATTACH → 执行 → DETACH 基础上接入:下推优化器(`core/database/federated_optimizer.py`,半连接键下推 + 审计列时间界建议)、**超时看门狗**、`connection_id` 归一化(`db_` 前缀容错)。对调用方透明。

---

## 别名生成规则

```typescript
// frontend/src/utils/sqlUtils.ts
export function generateDatabaseAlias(connection: DatabaseConnection): string {
  // 格式: 类型_名称，如 mysql_orders_db
  const baseAlias = `${connection.type}_${connection.name}`
    .toLowerCase()
    .replace(/[^a-z0-9_]/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_|_$/g, "");
  
  // 确保以字母开头
  return /^[a-z]/.test(baseAlias) ? baseAlias : `db_${baseAlias}`;
}
```

---

## 相关文件

- `frontend/src/utils/sqlUtils.ts` - SQL 工具函数（引号处理、别名生成）
- `frontend/src/hooks/useQueryWorkspace.ts` - 查询执行逻辑
- `frontend/src/Query/QueryWorkspace.tsx` - 预览/导入处理
- `frontend/src/Query/SQLQuery/SQLQueryPanel.tsx` - SQL 面板
- `frontend/src/api/queryApi.ts` - 核心查询 API
- `api/routers/duckdb_query.py` - 后端联邦查询 API

---

## 异步查询

外部库异步任务与同步一致：优先 `attach_databases`；仅传 `datasource` 时后端自动推导 ATTACH（`resolve_attach_databases_for_async`，定义于 `api/core/common/connection_alias.py`，`async_tasks` / `join_query` 共用）。入口：`POST /api/async-tasks`（`asyncTaskApi.submitAsyncQuery`）。

**结果表命名与覆盖守卫（2026-07-09 起，commit `62d3add`）**：

| 情况 | 行为 |
|------|------|
| `custom_table_name` 清洗后为空（如 `"!!!"`） | 回退 task_id 派生表名，**绝不建空名表** |
| 自定义名撞 `main` schema 已有表、未传 `overwrite` | **任务失败拒绝**，不再静默 `CREATE OR REPLACE` 覆盖用户表 |
| 请求体显式 `overwrite: true` | 允许覆盖 |
| 重试任务（retry） | 固定 `overwrite=True`（用户显式"重做"语义） |

## 透视查询（Pivot）

- UI：`QueryTabs` → `PivotPanel`（`frontend/src/Query/PivotTable/`）。
- API：`generatePivotQuery` / `previewPivotQuery`（`pivotQueryApi.ts`）→ `POST /api/pivot-query/generate|preview`。
- 请求体：`config`（`table_name`、`filters`、`limit`）+ `pivot_config`；外部库可传 `attach_databases`（与 SQL 联邦一致）。
- 结果：预览数据经 `ResultPanel` → `DataGridWrapper`（TanStack DataGrid）。契约见 [`API_CONTRACT_FE_BE.md`](../API_CONTRACT_FE_BE.md) §7。

## 集合运算

- DuckDB 表：`generateSetOperation` 生成 SQL；**预览** 走 `previewSetOperation`（LIMIT = 后端 `max_query_rows`）→ `displayQueryPreview` 写入结果面板；**执行** 在 SQL 后追加 `maxQueryRows` LIMIT。
- 外部表：仍提示先导入 DuckDB（后端 `set-operations` 仅查 DuckDB 目录）。

## 文件上传

- 小文件（≤ 8MB）：`POST /api/upload`（`uploadFileAuto` → `uploadFileEnhanced`）。
- 大文件（&gt; 8MB）：`POST /api/upload/init` → `chunk` × N → `complete`（`uploadFileChunked`）；失败时 `DELETE /api/upload/cancel/{id}`。
- 上限：前端按 `useAppConfig().maxFileSize` 拦截，与后端 `max_file_size` 一致。

---

## Demo 模式（DuckDB-Wasm）

`VITE_DEMO=true` 构建下,`executeDuckDBSQL` 在 `IS_DEMO` 分支改走**浏览器内 DuckDB-Wasm**（`src/demo/wasmEngine.ts`），不发后端;`executeFederatedQuery`（连 MySQL/PG）在浏览器内不可用、入口已锁。正常 / 自托管构建此分支在**编译期被剥离**,执行流程同上文。详见 `docs/CONFIGURATION.md` → Frontend Build Flags。

---

## 版本历史

- **v2.6** (2026-12-13): 修复双引号中文列名自动补全末尾重复 `"` 与运算符误提示；关闭编辑器内置 `unicodeHighlight` 并以 `monacoChinesePunctuation.ts` 实现 SQL 语义中文/全角标点黄框高亮（`""`/`''`/`$$`/注释内不误报，弯引号破坏定界可识别）；后端补充结构化词法/语法诊断（`sql_syntax_diagnostics.py`）＋前端 `sqlErrorLocalizer.ts` 实现三层报错中文化且保留可折叠原文与 AI 修复输入；「运行记录」支持重命名并同步至概览/Excel Sheet 名及拖拽调整宽度并持久化
- **v2.5** (2026-12-09): 对齐工作台交互升级——点击/双击表仅展开左侧底部 `TableDetailDrawer`（零全表扫描，DuckDB 隐藏分区 Tab，绝不覆盖 SQL）、悬停/详情一键复制默认格式化 SELECT/DDL、右键「打开预览 SQL」在脏草稿时新建 Tab、表右键支持导出 `.xlsx`；`TableSource.type` 补充 `'quack'`；补充划选「部分运行」与分号多语句串行执行；SQL 编辑器右键菜单支持亮/暗主题联动与中英文翻译；结果区改为默认开启的列表式「运行记录」（结果 / 日志 / 概览）
- **v2.4** (2026-07-09): 「关键代码」改为结构描述+指针（旧代码块含已删除的 `'external'` 分支与硬编码 LIMIT）；新增同步取消全链路、槽位化竞态控制、联邦优化器/看门狗、异步结果表命名与 overwrite 守卫
- **v2.3** (2026-06-02): 补充 AI 端点(契约 §9.2)、AI/LLM 配置、Demo(DuckDB-Wasm)旁路
- **v2.2** (2026-05-21): 移除可视化构建器描述；补充透视 `pivot-query` 路径
- **v2.1** (2026-05-21): 文档对齐契约表；`execute_sql` / `duckdb_tables` 路由已删除；异步 ATTACH 单轨
- **v2.0** (2024-12-19): 统一使用 ATTACH 模式，移除单独的外部数据库查询 API
- **v1.0** (2024-12-04): 初始版本，区分外部查询和联邦查询
