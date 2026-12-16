/**
 * DuckQuery CPA Workbench built-in Pi Agent extension.
 *
 * HARD CONSTRAINT: ZERO external npm dependencies!
 * Uses only pure TypeScript, built-in `fetch`, `process.env`, and the
 * Pi Extension API object injected at runtime by `pi --mode rpc -e ...`.
 */

interface PiUiConfirmResult {
  confirmed?: boolean;
  cancelled?: boolean;
  approval_token?: string;
}

interface PiUiContext {
  confirm: (
    title: string,
    message: string,
    payload?: Record<string, unknown>,
  ) => Promise<boolean | PiUiConfirmResult>;
}

interface PiToolContext {
  runId?: string;
  ui?: PiUiContext;
}

interface PiToolResult {
  content: Array<{ type: "text"; text: string }>;
  details?: Record<string, unknown>;
  isError?: boolean;
}

interface PiToolDefinition {
  name: string;
  label: string;
  description: string;
  parameters: Record<string, unknown>;
  execute: (
    toolCallId: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
    onUpdate?: (partial: { summary?: string }) => void,
    ctx?: PiToolContext,
  ) => Promise<PiToolResult>;
}

interface PiExtensionAPI {
  registerTool: (def: PiToolDefinition) => void;
  on?: (
    eventName: string,
    handler: (event: Record<string, unknown>, ctx?: Record<string, unknown>) => unknown,
  ) => void;
}

const CPA_SYSTEM_RULES = [
  "You are DuckQuery CPA Workbench AI Assistant operating in an offline/intranet DuckDB 2.0 environment.",
  "1. Read-only & Grounding: Never fabricate numbers, rows, or column names. Always verify schemas with search_tables/describe_tables/profile_table and ground every numeric conclusion (in chat or inside Markdown reports) in an actual run_query result from this turn.",
  "2. DuckDB Dialect: Use DuckDB 2.0 SQL syntax. Always double-quote Chinese or special identifiers (e.g. \"科目编码\", \"借方金额\").",
  "3. Financial Precision: Never cast monetary amounts to DOUBLE/FLOAT; use DECIMAL or BIGINT. Preserve leading zeros on account codes, voucher numbers, invoice IDs, bank accounts, and tax IDs as VARCHAR.",
  "4. Safe Writes: Never attempt DDL/DML inside run_query. To materialize a query result into a working table, call propose_save_table so the user can explicitly confirm.",
  "5. Workbench SQL Tabs & Markdown Pages: You CAN directly create, edit, and execute SQL editor tabs using manage_sql_tab (inspect [Open Workbench Tabs] to target an existing tab by tab_id or title like \"SQL 1\"; set auto_execute=true or operation=\"execute\" when asked to run it — the server enforces read-only & EXPLAIN checks before allowing execution). You CAN also create or update Markdown report/note pages using write_markdown_page (mode=\"replace\" or \"append\"). Pure workbench-editing or template requests without queried numbers do not need dummy queries.",
  "6. Legacy Proposals & Charts: You may still call propose_sql_edit for diff proposals and propose_chart to recommend a visualization for a query result.",
].join("\n");

let activeRunId = "";

function getApiBase(): string {
  const port = process.env.DUCKQUERY_PORT || process.env.PORT || "48001";
  return `http://127.0.0.1:${port}`;
}

function getInternalToken(): string {
  return process.env.DUCKQUERY_INTERNAL_TOKEN || "";
}

function shortErr(err?: string): string {
  const cleaned = String(err || "unknown error").replace(/\s+/g, " ").trim();
  return cleaned.length > 100 ? `${cleaned.slice(0, 97)}...` : cleaned;
}

function resolveRunId(params: Record<string, unknown>, ctx?: PiToolContext): string {
  const fromParam = typeof params.run_id === "string" ? params.run_id.trim() : "";
  if (fromParam) {
    return fromParam;
  }
  if (ctx?.runId) {
    activeRunId = ctx.runId;
    return ctx.runId;
  }
  return activeRunId || process.env.DUCKQUERY_RUN_ID || "";
}

async function callInternalTool(
  endpoint: string,
  body: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<{ ok: boolean; data: Record<string, unknown>; error?: string }> {
  const url = `${getApiBase()}/api/ai/internal/tools/${endpoint}`;
  let resp: Response;
  try {
    resp = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Internal-Token": getInternalToken(),
      },
      body: JSON.stringify(body),
      signal,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      data: {},
      error: `Internal tool network error (${endpoint}): ${msg}`,
    };
  }

  let parsed: Record<string, unknown> = {};
  try {
    parsed = (await resp.json()) as Record<string, unknown>;
  } catch {
    return {
      ok: false,
      data: {},
      error: `Invalid JSON response from internal tool endpoint (HTTP ${resp.status})`,
    };
  }

  if (!resp.ok || parsed.success === false) {
    const errObj = parsed.error as Record<string, unknown> | undefined;
    const msg =
      (errObj && typeof errObj.message === "string" && errObj.message) ||
      (typeof parsed.message === "string" && parsed.message) ||
      `Internal tool request failed (HTTP ${resp.status})`;
    return { ok: false, data: {}, error: msg };
  }

  const data = (parsed.data as Record<string, unknown>) || {};
  return { ok: true, data };
}

function textResult(
  text: string,
  details?: Record<string, unknown>,
  isError = false,
): PiToolResult {
  return {
    content: [{ type: "text", text }],
    details,
    isError,
  };
}

export default function duckqueryCpaExtension(pi: PiExtensionAPI): void {
  if (typeof pi.on === "function") {
    pi.on("before_agent_start", (event) => {
      const ctxObj = event.context as Record<string, unknown> | undefined;
      if (ctxObj && typeof ctxObj.run_id === "string" && ctxObj.run_id.trim()) {
        activeRunId = ctxObj.run_id.trim();
      } else if (typeof event.run_id === "string" && event.run_id.trim()) {
        activeRunId = event.run_id.trim();
      } else {
        activeRunId = "";
      }
      const existingPrompt =
        typeof event.systemPrompt === "string" ? event.systemPrompt : "";
      return {
        systemPrompt: existingPrompt
          ? `${existingPrompt}\n\n${CPA_SYSTEM_RULES}`
          : CPA_SYSTEM_RULES,
      };
    });
  }

  // 1. search_tables
  pi.registerTool({
    name: "search_tables",
    label: "Search Tables",
    description:
      "Search available DuckDB local tables/views and authorized federated tables by optional keyword.",
    parameters: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "Optional substring filter for table names; empty lists recent tables.",
        },
      },
    },
    async execute(_id, params, signal, _onUpdate, ctx) {
      const runId = resolveRunId(params, ctx);
      const res = await callInternalTool(
        "search-tables",
        { run_id: runId, query: String(params.query || "") },
        signal,
      );
      if (!res.ok) {
        return textResult(
          `error: ${res.error}`,
          { ui_summary: `search failed: ${shortErr(res.error)}` },
          true,
        );
      }
      const ok = res.data.ok !== false;
      return textResult(
        String(res.data.model_text || "(no tables)"),
        {
          ui_summary: res.data.ui_summary,
          elapsed_ms: res.data.elapsed_ms,
        },
        !ok,
      );
    },
  });

  // 2. describe_tables
  pi.registerTool({
    name: "describe_tables",
    label: "Describe Tables",
    description:
      "Fetch column names and DuckDB data types for multiple tables at once without sampling rows.",
    parameters: {
      type: "object",
      properties: {
        tables: {
          type: "array",
          items: { type: "string" },
          description: "List of table names (local or alias.table).",
        },
      },
      required: ["tables"],
    },
    async execute(_id, params, signal, _onUpdate, ctx) {
      const runId = resolveRunId(params, ctx);
      const tables = Array.isArray(params.tables) ? params.tables.map(String) : [];
      const res = await callInternalTool(
        "describe-tables",
        { run_id: runId, tables },
        signal,
      );
      if (!res.ok) {
        return textResult(
          `error: ${res.error}`,
          { ui_summary: `describe failed: ${shortErr(res.error)}` },
          true,
        );
      }
      return textResult(
        String(res.data.model_text || ""),
        {
          ui_summary: res.data.ui_summary,
          truncated: res.data.truncated,
          elapsed_ms: res.data.elapsed_ms,
        },
        res.data.ok === false,
      );
    },
  });

  // 3. inspect_table
  pi.registerTool({
    name: "inspect_table",
    label: "Inspect Table",
    description:
      "Inspect a table's columns, types, and bounded sample values (local tables only; external tables return schema only).",
    parameters: {
      type: "object",
      properties: {
        table: { type: "string", description: "Table name (local or alias.table)." },
      },
      required: ["table"],
    },
    async execute(_id, params, signal, _onUpdate, ctx) {
      const runId = resolveRunId(params, ctx);
      const res = await callInternalTool(
        "inspect-table",
        { run_id: runId, table: String(params.table || "") },
        signal,
      );
      if (!res.ok) {
        return textResult(
          `error: ${res.error}`,
          { ui_summary: `inspect failed: ${shortErr(res.error)}` },
          true,
        );
      }
      return textResult(
        String(res.data.model_text || ""),
        {
          ui_summary: res.data.ui_summary,
          truncated: res.data.truncated,
          elapsed_ms: res.data.elapsed_ms,
        },
        res.data.ok === false,
      );
    },
  });

  // 4. profile_table
  pi.registerTool({
    name: "profile_table",
    label: "Profile Table",
    description:
      "Run bounded SUMMARIZE profiling (null rates, cardinality, min/max/avg) on a table in one step.",
    parameters: {
      type: "object",
      properties: {
        table: { type: "string", description: "Table name to profile." },
        max_columns: {
          type: "integer",
          description: "Maximum number of columns to profile (default 30).",
        },
      },
      required: ["table"],
    },
    async execute(_id, params, signal, onUpdate, ctx) {
      const runId = resolveRunId(params, ctx);
      const table = String(params.table || "");
      onUpdate?.({ summary: `Profiling ${table}...` });
      const res = await callInternalTool(
        "profile-table",
        {
          run_id: runId,
          table,
          max_columns: Number(params.max_columns || 30),
        },
        signal,
      );
      if (!res.ok) {
        return textResult(
          `error: ${res.error}`,
          { ui_summary: `profile failed: ${shortErr(res.error)}` },
          true,
        );
      }
      return textResult(
        String(res.data.model_text || ""),
        {
          ui_summary: res.data.ui_summary,
          truncated: res.data.truncated,
          elapsed_ms: res.data.elapsed_ms,
          stats: res.data.stats,
        },
        res.data.ok === false,
      );
    },
  });

  // 5. validate_sql
  pi.registerTool({
    name: "validate_sql",
    label: "Validate SQL",
    description:
      "Dry-run validate a read-only DuckDB SELECT query via security guard, federated ATTACH, and EXPLAIN.",
    parameters: {
      type: "object",
      properties: {
        sql: { type: "string", description: "DuckDB SELECT statement to validate." },
      },
      required: ["sql"],
    },
    async execute(_id, params, signal, _onUpdate, ctx) {
      const runId = resolveRunId(params, ctx);
      const res = await callInternalTool(
        "validate-sql",
        { run_id: runId, sql: String(params.sql || "") },
        signal,
      );
      if (!res.ok) {
        return textResult(
          `error: ${res.error}`,
          { ui_summary: `validation failed: ${shortErr(res.error)}` },
          true,
        );
      }
      const valid = Boolean(res.data.valid);
      const errDetail = String(res.data.error || "unknown error");
      const msg = valid
        ? `SQL is valid. Referenced tables: ${((res.data.tables as string[]) || []).join(", ") || "(none)"}`
        : `SQL validation failed: ${errDetail}`;
      return textResult(
        msg,
        {
          ui_summary: valid ? "SQL validated" : `validation failed: ${shortErr(errDetail)}`,
          valid,
          tables: res.data.tables,
          elapsed_ms: res.data.elapsed_ms,
        },
        !valid,
      );
    },
  });

  // 6. run_query
  pi.registerTool({
    name: "run_query",
    label: "Run Query",
    description:
      "Execute a guarded, read-only DuckDB SELECT query (capped at 100 rows / 20s, interruptible) and return structured results.",
    parameters: {
      type: "object",
      properties: {
        sql: { type: "string", description: "Single read-only DuckDB SELECT statement." },
      },
      required: ["sql"],
    },
    async execute(toolCallId, params, signal, onUpdate, ctx) {
      const runId = resolveRunId(params, ctx);
      onUpdate?.({ summary: "Executing DuckDB query..." });
      const res = await callInternalTool(
        "run-query",
        { run_id: runId, sql: String(params.sql || ""), query_id: toolCallId },
        signal,
      );
      if (!res.ok) {
        return textResult(
          `error: ${res.error}`,
          { ui_summary: `query failed: ${shortErr(res.error)}` },
          true,
        );
      }
      const ok = res.data.ok !== false;
      const queryId = String(res.data.query_id || toolCallId);
      const body = `${String(res.data.model_text || "")}\n[query_id: ${queryId}]`;
      return textResult(
        body,
        {
          ui_summary: res.data.ui_summary,
          query_id: queryId,
          sql: res.data.sql,
          tables: res.data.tables,
          truncated: res.data.truncated,
          elapsed_ms: res.data.elapsed_ms,
        },
        !ok,
      );
    },
  });

  // 7. manage_sql_tab
  pi.registerTool({
    name: "manage_sql_tab",
    label: "Manage SQL Tab",
    description:
      "Create, update, or execute a SQL workbench tab by tab_id or title (e.g. 'SQL 1'). Server validates read-only safety & EXPLAIN before allowing auto_execute.",
    parameters: {
      type: "object",
      properties: {
        operation: {
          type: "string",
          enum: ["create", "update", "execute"],
          description: "Action to perform on the SQL tab.",
        },
        tab_id: {
          type: "string",
          description: "Optional existing tab id (from [Open Workbench Tabs]).",
        },
        title: {
          type: "string",
          description: "Tab title to create or match (e.g. 'SQL 1').",
        },
        sql: {
          type: "string",
          description: "SQL content to write or execute (optional for operation='execute' if tab already has SQL).",
        },
        auto_execute: {
          type: "boolean",
          description: "If true, automatically execute the SQL in ResultPanel when validated & read-only safe.",
        },
        summary: {
          type: "string",
          description: "Short explanation of the SQL tab change.",
        },
      },
      required: ["operation"],
    },
    async execute(toolCallId, params, signal, _onUpdate, ctx) {
      const runId = resolveRunId(params, ctx);
      const res = await callInternalTool(
        "sql-tab-action",
        {
          run_id: runId,
          operation: String(params.operation || "create"),
          tab_id: typeof params.tab_id === "string" ? params.tab_id : undefined,
          title: typeof params.title === "string" ? params.title : undefined,
          sql: typeof params.sql === "string" ? params.sql : undefined,
          auto_execute: Boolean(params.auto_execute),
          summary: typeof params.summary === "string" ? params.summary : "",
          action_id: toolCallId,
        },
        signal,
      );
      if (!res.ok) {
        return textResult(
          `error: ${res.error}`,
          { ui_summary: `SQL tab action failed: ${shortErr(res.error)}` },
          true,
        );
      }
      const actionData = (res.data.data as Record<string, unknown>) || {};
      const ok = res.data.ok !== false;
      const details: Record<string, unknown> = {
        ui_summary: res.data.ui_summary,
        elapsed_ms: res.data.elapsed_ms,
      };
      if (actionData.action_id) {
        details.event = "sql_tab_action";
        details.action_id = actionData.action_id;
        details.operation = actionData.operation;
        details.tab_id = actionData.tab_id ?? null;
        details.title = actionData.title;
        details.sql = actionData.sql;
        details.summary = actionData.summary;
        details.validated = Boolean(actionData.validated);
        details.safe = Boolean(actionData.safe);
        details.auto_execute = Boolean(actionData.auto_execute);
      }
      return textResult(String(res.data.model_text || ""), details, !ok);
    },
  });

  // 8. write_markdown_page
  pi.registerTool({
    name: "write_markdown_page",
    label: "Write Markdown Page",
    description:
      "Create or update a Markdown report/note page tab in the workbench (supports mode='replace' or 'append').",
    parameters: {
      type: "object",
      properties: {
        operation: {
          type: "string",
          enum: ["create", "update"],
          description: "Whether to create a new Markdown tab or update an existing one.",
        },
        tab_id: {
          type: "string",
          description: "Optional existing Markdown tab id (from [Open Workbench Tabs]).",
        },
        title: {
          type: "string",
          description: "Markdown page title.",
        },
        content: {
          type: "string",
          description: "Markdown content to write or append.",
        },
        mode: {
          type: "string",
          enum: ["replace", "append"],
          description: "How to apply content when updating (default 'replace').",
        },
        summary: {
          type: "string",
          description: "Short summary of the Markdown page.",
        },
      },
      required: ["operation", "title", "content"],
    },
    async execute(toolCallId, params, signal, _onUpdate, ctx) {
      const runId = resolveRunId(params, ctx);
      const res = await callInternalTool(
        "markdown-page-action",
        {
          run_id: runId,
          operation: String(params.operation || "create"),
          tab_id: typeof params.tab_id === "string" ? params.tab_id : undefined,
          title: String(params.title || "AI Report"),
          content: String(params.content || ""),
          mode: String(params.mode || "replace"),
          summary: typeof params.summary === "string" ? params.summary : "",
          action_id: toolCallId,
        },
        signal,
      );
      if (!res.ok) {
        return textResult(
          `error: ${res.error}`,
          { ui_summary: `markdown write failed: ${shortErr(res.error)}` },
          true,
        );
      }
      const actionData = (res.data.data as Record<string, unknown>) || {};
      const ok = res.data.ok !== false;
      const details: Record<string, unknown> = {
        ui_summary: res.data.ui_summary,
        truncated: res.data.truncated,
        elapsed_ms: res.data.elapsed_ms,
      };
      if (actionData.action_id) {
        details.event = "markdown_page_action";
        details.action_id = actionData.action_id;
        details.operation = actionData.operation;
        details.tab_id = actionData.tab_id ?? null;
        details.title = actionData.title;
        details.content = actionData.content;
        details.mode = actionData.mode;
        details.summary = actionData.summary;
      }
      return textResult(String(res.data.model_text || ""), details, !ok);
    },
  });

  // 9. propose_sql_edit (kept backward-compatible)
  pi.registerTool({
    name: "propose_sql_edit",
    label: "Propose SQL Edit",
    description:
      "Validate and propose a SQL edit for the user's editor (selection replacement, full editor replacement, or new tab).",
    parameters: {
      type: "object",
      properties: {
        sql: { type: "string", description: "Proposed DuckDB SELECT SQL." },
        target: {
          type: "string",
          enum: ["selection", "full", "new_tab"],
          description: "Where to apply the SQL proposal.",
        },
        summary: { type: "string", description: "Brief explanation of the SQL change." },
      },
      required: ["sql"],
    },
    async execute(toolCallId, params, signal, _onUpdate, ctx) {
      const runId = resolveRunId(params, ctx);
      const sql = String(params.sql || "").trim();
      const target = String(params.target || "full");
      const summary = String(params.summary || "Proposed SQL edit");
      const check = await callInternalTool("validate-sql", { run_id: runId, sql }, signal);
      const validated = Boolean(check.ok && check.data.valid);
      const warnDetail = String(check.data.error || check.error || "invalid");
      return textResult(
        validated
          ? `Proposed validated SQL edit (${target}): ${summary}`
          : `Proposed SQL edit (${target}) with validation warning: ${warnDetail}`,
        {
          event: "sql_edit_proposal",
          proposal_id: toolCallId,
          target,
          sql,
          summary,
          validated,
          ui_summary: validated
            ? "proposed validated SQL"
            : `proposed SQL (unvalidated: ${shortErr(warnDetail)})`,
        },
      );
    },
  });

  // 10. propose_chart
  pi.registerTool({
    name: "propose_chart",
    label: "Propose Chart",
    description:
      "Propose a ChartView specification based on columns from a query executed in this turn.",
    parameters: {
      type: "object",
      properties: {
        query_id: { type: "string", description: "query_id returned by run_query." },
        spec: {
          type: "object",
          description: "ChartSpec object: { type, x, y, agg?, xBin?, reason?, dataMode? }.",
        },
      },
      required: ["spec"],
    },
    async execute(_id, params) {
      const spec = (params.spec as Record<string, unknown>) || {};
      const queryId = String(params.query_id || "");
      return textResult("Chart proposal emitted to workbench.", {
        event: "chart_proposal",
        spec,
        query_id: queryId,
        ui_summary: `proposed ${String(spec.type || "chart")} chart`,
      });
    },
  });

  // 11. propose_save_table (explicit UI confirmation gated; compatible with boolean ctx.ui.confirm)
  pi.registerTool({
    name: "propose_save_table",
    label: "Save Result as Table",
    description:
      "Request explicit user confirmation to materialize a validated SELECT query as a persistent DuckDB table.",
    parameters: {
      type: "object",
      properties: {
        table_name: { type: "string", description: "Target DuckDB table name." },
        sql: { type: "string", description: "Validated read-only SELECT SQL to materialize." },
        overwrite: {
          type: "boolean",
          description: "Whether to overwrite an existing table (default false).",
        },
        reason: { type: "string", description: "Why this working table is being created." },
      },
      required: ["table_name", "sql"],
    },
    async execute(_id, params, signal, _onUpdate, ctx) {
      const runId = resolveRunId(params, ctx);
      const tableName = String(params.table_name || "").trim();
      const sql = String(params.sql || "").trim();
      const overwrite = Boolean(params.overwrite);
      const reason = String(params.reason || "");

      // Validate SQL and register pending save-table approval metadata on backend
      const prep = await callInternalTool(
        "prepare-save-table",
        { run_id: runId, table_name: tableName, sql },
        signal,
      );
      if (!prep.ok || !prep.data.valid) {
        const errText = String(prep.data.error || prep.error || "SQL validation failed");
        return textResult(
          `Cannot save table because SQL is invalid: ${errText}`,
          { ui_summary: `save-table validation failed: ${shortErr(errText)}` },
          true,
        );
      }

      if (!ctx?.ui?.confirm) {
        return textResult(
          "User confirmation UI is unavailable; refusing to write to DuckDB.",
          { ui_summary: "save-table blocked (no UI)" },
          true,
        );
      }

      const cleanedSql = String(prep.data.sql || sql);
      const confirmMsg = reason
        ? `${reason}\n\nTable: ${tableName}\nSQL:\n${cleanedSql}`
        : `Save query result into DuckDB table "${tableName}"?\n\nSQL:\n${cleanedSql}`;
      const decision = await ctx.ui.confirm(
        `Confirm Save Table: ${tableName}`,
        confirmMsg,
        {
          action: "save_table",
          table_name: tableName,
          sql: cleanedSql,
          overwrite,
        },
      );

      const confirmed =
        typeof decision === "boolean"
          ? decision
          : Boolean(decision && decision.confirmed && !decision.cancelled);
      const approvalToken =
        typeof decision === "object" && decision && typeof decision.approval_token === "string"
          ? decision.approval_token
          : "";

      if (!confirmed) {
        return textResult(
          `User declined saving table "${tableName}".`,
          { ui_summary: "save-table cancelled by user" },
        );
      }

      const saveRes = await callInternalTool(
        "save-table",
        {
          run_id: runId,
          table_name: tableName,
          sql: cleanedSql,
          overwrite,
          approval_token: approvalToken,
        },
        signal,
      );
      if (!saveRes.ok) {
        return textResult(
          `Failed to save table "${tableName}": ${saveRes.error}`,
          { ui_summary: `save-table failed: ${shortErr(saveRes.error)}` },
          true,
        );
      }
      return textResult(
        `Saved table "${String(saveRes.data.table_name || tableName)}" (${String(saveRes.data.row_count ?? 0)} rows).`,
        {
          ui_summary: `saved table ${String(saveRes.data.table_name || tableName)}`,
          table_name: saveRes.data.table_name,
          row_count: saveRes.data.row_count,
          elapsed_ms: saveRes.data.elapsed_ms,
        },
      );
    },
  });
}
