"""数据智能体的内建只读工具集(v1:search_tables / inspect_table / run_query)。

契约要点(为将来 Skills/MCP Adapter 留缝):
- AgentTool 用 Pydantic args_model 编写,对外契约是派生的 JSON Schema
  (未来 MCP 工具无法反向合成 Pydantic,Adapter 直接携带 schema 即可)
- tier 字段 v1 恒为 "read",confirm 语义预留给未来写工具
- handler 永不向循环抛业务异常:一切失败都作为 observation 文本回喂模型
"""

from __future__ import annotations

import asyncio
import logging
import re
import time
import uuid
from dataclasses import dataclass, field
from typing import Any, Callable, Dict, List, Literal, Optional, Sequence, Tuple

import duckdb
from pydantic import BaseModel

from core.database.duckdb_engine import validate_query_syntax, with_duckdb_connection
from core.database.duckdb_pool import interruptible_connection
from core.database.doris_source import doris_relation_columns, doris_tables
from core.database.federated_attach import (
    attach_databases_on_connection,
    duckdb_attach_configs,
    detach_databases_on_connection,
    finalize_query_if_not_cancelled,
    format_qualified_table_reference,
)
from core.common.sql_error_location import (
    duckdb_error_message,
    structured_duckdb_errors,
)
from core.services import ai_sql_guard, schema_sampler, table_registry
from core.services.ai_sql_validation import is_select_only

logger = logging.getLogger(__name__)

ROW_CAP = 100
OBS_BYTE_CAP = 8192
QUERY_TIMEOUT_S = 20
_SEARCH_CAP = 20
_LOCAL_QUALIFIERS = {"main", "main_db", "memory"}
_MARKDOWN_MAX_BYTES = 200 * 1024


@dataclass
class ToolResult:
    model_text: str  # 回喂模型的紧凑内容(≤OBS_BYTE_CAP,截断带标记)
    ui_summary: str  # 前端步骤条展示(短)
    data: Optional[dict] = None
    truncated: bool = False
    elapsed_ms: int = 0
    ok: bool = True
    side_effect_events: List[Dict[str, Any]] = field(default_factory=list)


@dataclass(frozen=True)
class ExecutedQuery:
    query_id: str
    sql: str
    tables: Tuple[str, ...]


@dataclass
class AgentRunCtx:
    run_id: str
    authorized_aliases: List[str]
    attach_configs: list  # resolve_attach_configs 的产物,run_query/inspect 挂载用
    locale: str = "zh"
    provider: str = ""
    model: str = ""
    session_id: Optional[str] = None  # 仅关联标识,回显用;不落库(不做会话历史)
    sql_calls_used: int = 0
    sql_rejected: int = 0
    llm_calls: int = 0  # 真实 LLM 调用总数(steps + reformats)
    executed_queries: Dict[str, ExecutedQuery] = field(default_factory=dict)
    unavailable_aliases: List[Tuple[str, str]] = field(default_factory=list)
    #   本次授权但解析/连接失败、已被排除的别名 [(alias, reason)];逐别名降级(见 ai.py _prepare_agent),
    #   由 profile 上下文显式列给 Agent,避免静默把联邦查询范围缩成本地
    scope_limits: Optional["ai_sql_guard.ScopeLimits"] = None
    #   用户在对话里选定的问数范围:None = 未逐表限制(整库可问,与收紧前一致);
    #   本地空集 = 本地不在范围内。目录注入与 run_query 闸共用这一份事实
    workbench_tabs: List[Dict[str, Any]] = field(default_factory=list)
    active_tab_id: Optional[str] = None
    referenced_tables: List[Dict[str, Any]] = field(default_factory=list)


@dataclass
class AgentTool:
    name: str
    description: str
    args_model: type[BaseModel]
    handler: Callable[[AgentRunCtx, BaseModel], "ToolResult"]
    capability: str = "read"  # v1 恒 read;confirm 语义预留给未来写工具
    origin: str = "builtin"   # builtin / skill / mcp:<server>(未来 Adapter)

    def args_schema(self) -> dict:
        return self.args_model.model_json_schema()


class SearchTablesArgs(BaseModel):
    query: str = ""


class InspectTableArgs(BaseModel):
    table: str


class DescribeTablesArgs(BaseModel):
    tables: List[str] = []


class ValidateSqlArgs(BaseModel):
    sql: str


class RunQueryArgs(BaseModel):
    sql: str


class ManageSqlTabArgs(BaseModel):
    operation: Literal["create", "update", "execute"] = "create"
    tab_id: Optional[str] = None
    title: Optional[str] = None
    sql: Optional[str] = None
    auto_execute: bool = False
    summary: str = ""


class WriteMarkdownPageArgs(BaseModel):
    operation: Literal["create", "update"] = "create"
    tab_id: Optional[str] = None
    title: str = "AI Report"
    content: str
    mode: Literal["replace", "append"] = "replace"
    summary: str = ""


def _clip(text: str, cap: int = OBS_BYTE_CAP) -> tuple[str, bool]:
    raw = text.encode("utf-8")
    if len(raw) <= cap:
        return text, False
    return raw[:cap].decode("utf-8", errors="ignore") + "\n…(truncated)", True


def _parse_table_identifier(raw_name: str) -> Tuple[str, str, bool]:
    """Parse table reference into (alias_lower, leaf_name, is_external_alias).

    Strips double quotes around segments and recognizes local DuckDB qualifiers
    (main, main_db, memory) so e.g. ``main.orders`` or ``"pg".public.t`` work cleanly.
    """
    cleaned = (raw_name or "").strip()
    parts = [p.strip().strip('"') for p in cleaned.split(".") if p.strip()]
    if not parts:
        return "", "", False
    leaf = parts[-1]
    if len(parts) >= 2:
        alias = parts[0].lower()
        return alias, leaf, alias not in _LOCAL_QUALIFIERS
    return "", leaf, False


def normalize_tab_title(title: Optional[str]) -> str:
    """Normalize tab title for fuzzy matching (e.g. 'SQL1' matches 'SQL 1')."""
    return re.sub(r"\s+", "", (title or "").strip()).lower()


def resolve_workbench_tab(
    tabs: Sequence[Dict[str, Any]],
    *,
    kind: str,
    tab_id: Optional[str] = None,
    title: Optional[str] = None,
    active_tab_id: Optional[str] = None,
    fallback_active: bool = False,
) -> Optional[Dict[str, Any]]:
    """Resolve an open workbench tab by exact id, normalized title, or active fallback."""
    candidates = [t for t in tabs if isinstance(t, dict) and str(t.get("kind") or "") == kind]
    if not candidates:
        return None
    req_id = (tab_id or "").strip()
    if req_id:
        for tab in candidates:
            if str(tab.get("id") or "").strip() == req_id:
                return tab
    norm_title = normalize_tab_title(title)
    if norm_title:
        for tab in candidates:
            if normalize_tab_title(str(tab.get("title") or "")) == norm_title:
                return tab
    # Also allow tab_id containing a human title such as "SQL1"
    if req_id:
        norm_id_as_title = normalize_tab_title(req_id)
        for tab in candidates:
            if normalize_tab_title(str(tab.get("title") or "")) == norm_id_as_title:
                return tab
    if fallback_active:
        if active_tab_id:
            for tab in candidates:
                if str(tab.get("id") or "").strip() == active_tab_id:
                    return tab
        for tab in candidates:
            if tab.get("active"):
                return tab
    return None


def _search_tables(ctx: AgentRunCtx, args: SearchTablesArgs) -> ToolResult:
    t0 = time.time()
    needle = (args.query or "").strip().lower()
    try:
        with with_duckdb_connection() as con:
            table_rows = con.execute(
                """
                SELECT table_name, estimated_size FROM duckdb_tables()
                WHERE NOT internal AND database_name = current_database()
                  AND schema_name = 'main'
                """
            ).fetchall()
            try:
                view_rows = con.execute(
                    """
                    SELECT view_name FROM duckdb_views()
                    WHERE NOT internal AND database_name = current_database()
                      AND schema_name = 'main'
                    """
                ).fetchall()
            except Exception:  # noqa: BLE001  # pylint: disable=broad-except
                view_rows = []
        sizes = {
            r[0]: int(r[1] or 0)
            for r in table_rows
            if not str(r[0]).lower().startswith("system_")
        }
        view_names = {
            str(r[0])
            for r in view_rows
            if r and r[0] and not str(r[0]).lower().startswith("system_")
        }
        seen_lower: set[str] = set()
        names: List[str] = []
        for r in table_rows:
            tname = str(r[0])
            if tname.lower().startswith("system_") or tname.lower() in seen_lower:
                continue
            seen_lower.add(tname.lower())
            names.append(tname)
        for vname in sorted(view_names):
            if vname.lower() in seen_lower:
                continue
            seen_lower.add(vname.lower())
            names.append(vname)
        registry = table_registry.sync(names)
    except Exception as exc:  # noqa: BLE001  # pylint: disable=broad-except
        msg = duckdb_error_message(exc)[:280]
        return ToolResult(
            model_text=f"error: failed to list local catalog: {msg}",
            ui_summary=f"search failed: {msg[:80]}",
            ok=False,
            elapsed_ms=int((time.time() - t0) * 1000),
        )
    names.sort(key=lambda n: (registry.get(n) or {}).get("sort_seq") or 0, reverse=True)
    if needle:
        names = [n for n in names if needle in n.lower()]
    # 联邦发现:枚举已授权别名下的远端表,返回限定名 alias.table(只取元数据不采样)。
    remote = _discover_attached_tables(ctx, needle)
    local_total, remote_total = len(names), len(remote)
    # 本地与联邦共用一个有界上限:本地优先占额,余额给远端
    shown_local = names[:_SEARCH_CAP]
    shown_remote = remote[: max(0, _SEARCH_CAP - len(shown_local))]
    lines = []
    for n in shown_local:
        created = (registry.get(n) or {}).get("created_at")
        created_s = f", created {str(created)[:16]}" if created else ""
        if n in view_names and n not in sizes:
            lines.append(f"- {n} (view{created_s})")
        else:
            lines.append(f"- {n} (~{sizes.get(n, 0)} rows{created_s})")
    for qn in shown_remote:
        lines.append(f"- {qn} (attached, query by this qualified name)")
    if ctx.authorized_aliases:
        lines.append(
            "Attached aliases (query as alias.table): "
            + ", ".join(ctx.authorized_aliases)
        )
    extra = (local_total - len(shown_local)) + (remote_total - len(shown_remote))
    if extra > 0:
        lines.append(f"…and {extra} more; refine the query.")
    text = "\n".join(lines) if lines else "(no matching tables)"
    grand_total = local_total + remote_total
    return ToolResult(
        model_text=text,
        ui_summary=(
            f"matched {grand_total} tables" if needle
            else f"listed {min(grand_total, _SEARCH_CAP)} tables"
        ),
        elapsed_ms=int((time.time() - t0) * 1000),
    )


# 远端表清单的**进程内**短 TTL 缓存(绝不落盘):远端库结构随时可能被 DDL 改动,
# 缓存只用来省掉同一轮对话里的重复 ATTACH 扫描;真正写 SQL 前仍由执行链上的
# EXPLAIN(活库)裁决,所以最坏后果是多跑一轮,而不是给出错误答案。
_ATTACHED_TTL_S = 45.0
_ATTACHED_CACHE: Dict[str, Tuple[float, List[str]]] = {}
# 默认 schema:这些不进限定名(DuckDB/SQLite 是 main);其余 schema(PostgreSQL 的
# public/业务 schema、MySQL 的库名)保留成三段名 alias.schema.table。
_DEFAULT_SCHEMAS = {"main"}


def _cache_key(alias: str, db_config: dict) -> str:
    ident = "|".join(str(db_config.get(k, "")) for k in
                     ("type", "host", "port", "database", "path"))
    return f"{alias.lower()}::{ident}"


def _scan_attached_tables(alias: str, db_config: dict) -> List[str]:
    """ATTACH 一个别名并枚举其表(含 schema),返回限定名列表。只取元数据,不采样。"""
    if db_config.get("type") == "doris":
        return [f"{alias}.{table['name']}" for table in doris_tables(db_config)]
    with with_duckdb_connection() as con:
        attached = attach_databases_on_connection(con, [(alias, db_config)])
        try:
            rrows = con.execute(
                "SELECT schema_name, table_name FROM duckdb_tables() "
                "WHERE database_name = ? AND NOT internal "
                "ORDER BY schema_name, table_name",
                [alias],
            ).fetchall()
        finally:
            if attached:
                detach_databases_on_connection(con, attached)
    out: List[str] = []
    for schema, tname in rrows:
        sname = str(schema or "")
        if sname.lower() in _DEFAULT_SCHEMAS or not sname:
            out.append(f"{alias}.{tname}")
        else:
            out.append(f"{alias}.{sname}.{tname}")
    return out


def out_of_scope_candidates(
    ctx: "AgentRunCtx",
    candidates: Sequence[str],
    cap: int = 3,
    *,
    user_texts: Sequence[str] = (),
) -> List[str]:
    """校验结构化候选或用户明确点名的范围外表。

    用途:拒答时前端给一个「加入该表」按钮,一键把它加进作用域重问,而不是让
    用户自己回面板里找。只认**真实存在**的表名(本地目录 ∪ 已授权别名的表清单),
    模型随口编的名字不会变成按钮；不扫描模型回答。用户问题仅按完整 SQL 标识符
    边界匹配，避免 sq 误命中 SQL。
    """
    limits = ctx.scope_limits
    requested = {str(name).strip().lower() for name in candidates if str(name).strip()}
    question_texts = [str(text) for text in user_texts if str(text).strip()]
    if limits is None or (not requested and not question_texts):
        return []  # 未收窄范围 = 无所谓"范围外"

    found: List[str] = []
    seen: set[str] = set()

    def consider(name: str, in_scope: bool, accepted_names: Sequence[str]) -> None:
        key = name.lower()
        structured = bool(requested.intersection(n.lower() for n in accepted_names))
        mentioned = any(
            len(candidate) >= 2
            and any(re.search(
                rf"(?<![A-Za-z0-9_]){re.escape(candidate)}(?![A-Za-z0-9_])",
                text,
                re.IGNORECASE,
            ) for text in question_texts)
            for candidate in accepted_names
        )
        if in_scope or not (structured or mentioned):
            return
        if key not in seen:
            seen.add(key)
            found.append(name)

    try:
        with with_duckdb_connection() as con:
            rows = con.execute(
                "SELECT table_name FROM duckdb_tables() WHERE NOT internal "
                "AND database_name = current_database() AND schema_name = 'main'"
            ).fetchall()
        for (tname,) in rows:
            if str(tname).lower().startswith("system_"):
                continue
            actual = str(tname)
            consider(actual, limits.local_allowed(actual), [actual])
    except Exception:  # noqa: BLE001  目录读不到就少给建议,不影响回答本身
        pass

    for alias, db_config in ctx.attach_configs or []:
        try:
            names, _age = attached_tables_cached(alias, db_config)
        except Exception:  # noqa: BLE001
            continue
        for qualified in names:
            prefix = f"{alias}."
            scoped = qualified[len(prefix):] if qualified.lower().startswith(prefix.lower()) else qualified
            consider(
                qualified,
                limits.alias_allowed(alias, scoped),
                [qualified, scoped],
            )

    return found[:cap]


def attached_tables_cached(alias: str, db_config: dict,
                           ttl: float = _ATTACHED_TTL_S) -> Tuple[List[str], float]:
    """返回 (限定名列表, 缓存年龄秒)。命中 TTL 内的缓存则不再连远端。"""
    key = _cache_key(alias, db_config)
    now = time.time()
    hit = _ATTACHED_CACHE.get(key)
    if hit and (now - hit[0]) < ttl:
        return hit[1], now - hit[0]
    names = _scan_attached_tables(alias, db_config)
    _ATTACHED_CACHE[key] = (now, names)
    return names, 0.0


def invalidate_attached_tables(alias: Optional[str] = None) -> None:
    """强制下次重新读取库结构(用户点"刷新结构",或查询报表/列不存在时自愈)。"""
    if alias is None:
        _ATTACHED_CACHE.clear()
        return
    prefix = f"{alias.lower()}::"
    for key in [k for k in _ATTACHED_CACHE if k.startswith(prefix)]:
        _ATTACHED_CACHE.pop(key, None)


def _discover_attached_tables(ctx: AgentRunCtx, needle: str) -> List[str]:
    """枚举本次请求已授权别名(ctx.attach_configs)下的远端表,返回限定名。

    只 ATTACH 当前请求明确授权的配置;每个别名独立容错(一个连接失败不阻断本地及
    其他别名);ATTACH 必在 finally DETACH;发现阶段只返回表名元数据,不采样、不外发
    远端数据行。带 schema 的库(PostgreSQL 等)返回三段名 alias.schema.table。
    """
    if not ctx.attach_configs:
        return []
    out: List[str] = []
    for alias, db_config in ctx.attach_configs:
        try:
            names, _age = attached_tables_cached(alias, db_config)
        except Exception as exc:  # noqa: BLE001  单别名失败不阻断本地/其他别名发现
            logger.warning("agent search: discover attached alias '%s' failed: %s", alias, exc)
            continue
        for qualified in names:
            if needle and needle not in qualified.lower():
                continue
            out.append(qualified)
    return out


def attach_configs_fault_tolerant(
    con,
    attach_configs: Sequence[Tuple[str, Dict[str, Any]]],
    *,
    deadline_monotonic: Optional[float] = None,
    query_id: Optional[str] = None,
) -> Tuple[List[str], Dict[str, str]]:
    """Attach each DuckDB-supported external database independently.

    Returns ``(attached_aliases, failed_alias_errors)`` so one unreachable external
    database never blocks local queries or other healthy external databases.
    """
    attached: List[str] = []
    failed: Dict[str, str] = {}
    for alias, cfg in duckdb_attach_configs(list(attach_configs)):
        try:
            kwargs: Dict[str, Any] = {}
            if deadline_monotonic is not None:
                kwargs["deadline_monotonic"] = deadline_monotonic
            if query_id is not None:
                kwargs["query_id"] = query_id
            attached.extend(attach_databases_on_connection(con, [(alias, cfg)], **kwargs))
        except duckdb.InterruptException:
            raise
        except Exception as exc:  # noqa: BLE001  # pylint: disable=broad-except
            logger.warning("agent attach alias '%s' failed: %s", alias, exc)
            failed[alias.lower()] = duckdb_error_message(exc)[:200]
    return attached, failed


def _inspect_table(ctx: AgentRunCtx, args: InspectTableArgs) -> ToolResult:
    t0 = time.time()
    name = args.table.strip()
    if not name:
        return ToolResult(
            model_text="error: table name is required",
            ui_summary="missing table name",
            ok=False,
            elapsed_ms=int((time.time() - t0) * 1000),
        )
    alias, leaf, is_external = _parse_table_identifier(name)
    if leaf.lower().startswith("system_"):
        return ToolResult(
            model_text=f"error: system table is not allowed: {leaf}",
            ui_summary="system table blocked",
            ok=False,
            elapsed_ms=int((time.time() - t0) * 1000),
        )
    if is_external:
        if alias not in {a.lower() for a in ctx.authorized_aliases}:
            return ToolResult(
                model_text=f"error: alias '{alias}' is not authorized in this conversation",
                ui_summary=f"unauthorized alias {alias}",
                ok=False,
                elapsed_ms=int((time.time() - t0) * 1000),
            )
    try:
        with with_duckdb_connection() as con:
            attached: list[str] = []
            try:
                if is_external and ctx.attach_configs:
                    attached, failed = attach_configs_fault_tolerant(con, ctx.attach_configs)
                    if alias in failed:
                        return ToolResult(
                            model_text=f"error: failed to attach alias '{alias}': {failed[alias]}",
                            ui_summary=f"inspect {name} failed",
                            ok=False,
                            elapsed_ms=int((time.time() - t0) * 1000),
                        )
                ref = format_qualified_table_reference(name)
                remote = doris_relation_columns(ref, ctx.attach_configs)
                rows = [(col["name"], col["type"]) for col in remote] if remote is not None else (
                    con.execute(f"DESCRIBE {ref}").fetchall()
                )
                cols = ", ".join(f"{r[0]} {r[1]}" for r in rows)
                parts = [f"{name}({cols})"]
                if not is_external:
                    block = schema_sampler.sample_table_block(
                        con, ref, [(r[0], r[1]) for r in rows]
                    )
                    if block:
                        parts.append(block)
                else:
                    parts.append(
                        "  (external table: no pre-sampling; verify values via a "
                        "bounded run_query)"
                    )
                text, truncated = _clip("\n".join(parts))
                return ToolResult(
                    model_text=text,
                    ui_summary=f"inspected {name} ({len(rows)} columns)",
                    truncated=truncated,
                    elapsed_ms=int((time.time() - t0) * 1000),
                )
            finally:
                if attached:
                    detach_databases_on_connection(con, attached)
    except Exception as exc:  # noqa: BLE001  失败作为 observation 回喂
        return ToolResult(
            model_text=f"error: {str(exc)[:300]}",
            ui_summary=f"inspect {name} failed",
            ok=False,
            elapsed_ms=int((time.time() - t0) * 1000),
        )


_DESCRIBE_CAP = 8          # 每次最多描述几张表(挡住"把整库列定义一次性灌进上下文")
_DESCRIBE_COL_CAP = 60     # 单表列数上限,超出截断并标注


def _describe_tables(ctx: AgentRunCtx, args: DescribeTablesArgs) -> ToolResult:
    """一次挂载、批量取多张表的列定义(本地 + 已授权别名)。

    广度工具:只读元数据、不采样数据行、不计入 sql_calls,用来替代"一张表一个 step"的
    inspect_table 轮询;要看真实取值仍走 inspect_table(本地)或带行帽的 run_query。
    单表失败只影响该表(错误写进该行),其余照常返回。
    """
    t0 = time.time()
    names = [n.strip() for n in (args.tables or []) if n and n.strip()]
    if not names:
        return ToolResult(
            model_text="error: tables must be a non-empty list of table names",
            ui_summary="no table given", ok=False,
            elapsed_ms=int((time.time() - t0) * 1000),
        )
    dropped = max(0, len(names) - _DESCRIBE_CAP)
    names = names[:_DESCRIBE_CAP]
    authorized = {a.lower() for a in ctx.authorized_aliases}
    parsed_names = [(name, *_parse_table_identifier(name)) for name in names]
    needs_attach = any(is_ext for _, _, _, is_ext in parsed_names)
    lines: List[str] = []
    ok_count = 0
    try:
        with with_duckdb_connection() as con:
            attached: list[str] = []
            failed: Dict[str, str] = {}
            try:
                if needs_attach and ctx.attach_configs:
                    attached, failed = attach_configs_fault_tolerant(con, ctx.attach_configs)
                for name, alias, leaf, is_external in parsed_names:
                    if leaf.lower().startswith("system_"):
                        lines.append(f"{name}: error: system table is not allowed: {leaf}")
                        continue
                    if is_external and alias not in authorized:
                        lines.append(f"{name}: error: alias '{alias}' is not authorized")
                        continue
                    if is_external and alias in failed:
                        lines.append(f"{name}: error: failed to attach alias '{alias}': {failed[alias]}")
                        continue
                    try:
                        ref = format_qualified_table_reference(name)
                        remote = doris_relation_columns(ref, ctx.attach_configs)
                        rows = [(col["name"], col["type"]) for col in remote] if remote is not None else (
                            con.execute(f"DESCRIBE {ref}").fetchall()
                        )
                    except Exception as exc:  # noqa: BLE001  单表失败不拖垮整批
                        lines.append(f"{name}: error: {str(exc)[:160]}")
                        continue
                    shown = rows[:_DESCRIBE_COL_CAP]
                    cols = ", ".join(f"{r[0]} {r[1]}" for r in shown)
                    more = (f" …and {len(rows) - len(shown)} more columns"
                            if len(rows) > len(shown) else "")
                    lines.append(f"{name}({cols}){more}")
                    ok_count += 1
            finally:
                if attached:
                    detach_databases_on_connection(con, attached)
    except Exception as exc:  # noqa: BLE001
        return ToolResult(
            model_text=f"error: {str(exc)[:300]}",
            ui_summary="describe failed", ok=False,
            elapsed_ms=int((time.time() - t0) * 1000),
        )
    if dropped:
        lines.append(f"(only the first {_DESCRIBE_CAP} tables were described; "
                     f"{dropped} more were skipped — call again for the rest)")
    lines.append("Values are NOT sampled here — verify literals with a bounded run_query.")
    text, truncated = _clip("\n".join(lines))
    return ToolResult(
        model_text=text,
        ui_summary=f"described {ok_count}/{len(names)} tables",
        ok=ok_count > 0,
        truncated=truncated,
        elapsed_ms=int((time.time() - t0) * 1000),
    )


def validate_sql_sync(ctx: AgentRunCtx, sql: str) -> Dict[str, Any]:
    """Run read-only guard, federated ATTACH (incl. Doris), and EXPLAIN dry-run validation.

    Never raises unhandled exceptions; always returns a structured dict with
    authoritative ``safe``, ``valid``, ``ok``, ``tables``, ``error``, ``elapsed_ms``.
    """
    t0 = time.time()
    cleaned = (sql or "").strip().rstrip(";")
    if not cleaned:
        return {
            "ok": False,
            "valid": False,
            "safe": False,
            "error": "SQL statement is empty",
            "tables": [],
            "elapsed_ms": 0,
        }
    if not is_select_only(cleaned):
        return {
            "ok": False,
            "valid": False,
            "safe": False,
            "error": "Only a single read-only SELECT statement is allowed",
            "tables": [],
            "elapsed_ms": int((time.time() - t0) * 1000),
        }
    allowed, reason = ai_sql_guard.check_sql(
        cleaned, ctx.authorized_aliases, ctx.scope_limits
    )
    if not allowed:
        return {
            "ok": False,
            "valid": False,
            "safe": False,
            "error": reason,
            "tables": [],
            "elapsed_ms": int((time.time() - t0) * 1000),
        }

    try:
        with with_duckdb_connection() as con:
            attached: List[str] = []
            try:
                if ctx.attach_configs:
                    attached, _failed = attach_configs_fault_tolerant(
                        con, ctx.attach_configs
                    )
                has_doris = len(duckdb_attach_configs(ctx.attach_configs)) != len(
                    ctx.attach_configs
                )
                with structured_duckdb_errors(con):
                    if has_doris:
                        from core.database.federated_execution import (  # pylint: disable=import-outside-toplevel
                            federated_execution_scope,
                        )

                        with federated_execution_scope(
                            con, cleaned, ctx.attach_configs, ctx.run_id
                        ) as execution:
                            ok, syntax_err = validate_query_syntax(
                                execution.sql, con=con
                            )
                    else:
                        ok, syntax_err = validate_query_syntax(cleaned, con=con)
            finally:
                if attached:
                    detach_databases_on_connection(con, attached)
    except Exception as exc:  # noqa: BLE001  # pylint: disable=broad-except
        return {
            "ok": False,
            "valid": False,
            "safe": True,
            "error": duckdb_error_message(exc)[:400],
            "tables": [],
            "elapsed_ms": int((time.time() - t0) * 1000),
        }

    if not ok:
        return {
            "ok": False,
            "valid": False,
            "safe": True,
            "error": duckdb_error_message(syntax_err)[:400],
            "tables": [],
            "elapsed_ms": int((time.time() - t0) * 1000),
        }
    tables = ai_sql_guard.extract_physical_tables(cleaned)
    return {
        "ok": True,
        "valid": True,
        "safe": True,
        "sql": cleaned,
        "tables": tables,
        "error": None,
        "elapsed_ms": int((time.time() - t0) * 1000),
    }


def _validate_sql(ctx: AgentRunCtx, args: ValidateSqlArgs) -> ToolResult:
    """Builtin dry-run SQL validation tool (parity with Pi validate_sql)."""
    res = validate_sql_sync(ctx, args.sql)
    valid = bool(res.get("valid"))
    if valid:
        tables = ", ".join(res.get("tables") or []) or "(none)"
        return ToolResult(
            model_text=f"SQL is valid. Referenced tables: {tables}",
            ui_summary="SQL validated",
            data=res,
            ok=True,
            elapsed_ms=int(res.get("elapsed_ms") or 0),
        )
    err_msg = str(res.get("error") or "unknown validation error")
    return ToolResult(
        model_text=f"SQL validation failed: {err_msg}",
        ui_summary=f"validation failed: {err_msg[:80]}",
        data=res,
        ok=False,
        elapsed_ms=int(res.get("elapsed_ms") or 0),
    )


def execute_manage_sql_tab(
    ctx: AgentRunCtx,
    args: ManageSqlTabArgs,
    *,
    action_id: Optional[str] = None,
) -> ToolResult:
    """Create, update, or execute a SQL workbench tab with server-side safety gate."""
    t0 = time.time()
    op = args.operation
    resolved_tab: Optional[Dict[str, Any]] = None
    if op in ("update", "execute"):
        has_explicit_target = bool((args.tab_id or "").strip() or (args.title or "").strip())
        resolved_tab = resolve_workbench_tab(
            ctx.workbench_tabs,
            kind="sql",
            tab_id=args.tab_id,
            title=args.title,
            active_tab_id=ctx.active_tab_id,
            fallback_active=not has_explicit_target,
        )

    raw_sql = (args.sql or "").strip()
    if op == "execute" and not raw_sql and resolved_tab is not None:
        raw_sql = str(resolved_tab.get("content") or "").strip()

    if not raw_sql:
        return ToolResult(
            model_text="error: SQL statement is required (and target SQL tab has no SQL content)",
            ui_summary="SQL tab action failed: missing SQL",
            ok=False,
            elapsed_ms=int((time.time() - t0) * 1000),
        )

    val = validate_sql_sync(ctx, raw_sql)
    safe = bool(val.get("safe", False))
    validated = bool(val.get("valid", False))
    wants_execute = bool(args.auto_execute) or (op == "execute")
    # HARD SERVER-SIDE SAFETY GATE: never allow auto_execute unless BOTH safe AND validated
    effective_auto_execute = bool(wants_execute and safe and validated)

    resolved_tab_id: Optional[str] = None
    if op != "create":
        if resolved_tab is not None:
            resolved_tab_id = str(resolved_tab.get("id") or "") or None
        elif (args.tab_id or "").strip():
            resolved_tab_id = (args.tab_id or "").strip()

    if op == "create":
        resolved_title = (args.title or "").strip() or "AI SQL"
    elif resolved_tab is not None:
        resolved_title = str(resolved_tab.get("title") or "").strip() or (
            (args.title or "").strip() or "SQL"
        )
    else:
        resolved_title = (args.title or "").strip() or (args.tab_id or "").strip() or "AI SQL"

    summary_text = (args.summary or "").strip()
    if not summary_text:
        if op == "create":
            summary_text = f"Created SQL tab '{resolved_title}'"
        elif op == "update":
            summary_text = f"Updated SQL tab '{resolved_title}'"
        else:
            summary_text = f"Execute SQL tab '{resolved_title}'"

    aid = (action_id or "").strip() or f"act_{uuid.uuid4().hex[:10]}"
    cleaned_sql = raw_sql.rstrip(";")
    action_data: Dict[str, Any] = {
        "run_id": ctx.run_id,
        "action_id": aid,
        "operation": op,
        "tab_id": resolved_tab_id,
        "title": resolved_title,
        "sql": cleaned_sql,
        "summary": summary_text,
        "validated": validated,
        "safe": safe,
        "auto_execute": effective_auto_execute,
    }
    sse_event = {"event": "sql_tab_action", **action_data}

    err_detail = str(val.get("error") or "")
    if wants_execute and not effective_auto_execute:
        model_text = (
            f"SQL tab action ({op}, title={resolved_title!r}, tab_id={resolved_tab_id!r}) "
            f"had auto_execute forced to false by safety gate "
            f"(safe={safe}, validated={validated}): {err_detail}"
        )
        ui_summary = f"blocked auto-execute on {resolved_title}: {err_detail[:60]}"
        ok = op != "execute"
    elif not (safe and validated):
        model_text = (
            f"SQL tab action ({op}, title={resolved_title!r}, tab_id={resolved_tab_id!r}) "
            f"emitted with validation warning (safe={safe}, validated={validated}): {err_detail}"
        )
        ui_summary = f"{op} {resolved_title} (unvalidated)"
        ok = True
    else:
        exec_note = " and queued for execution" if effective_auto_execute else ""
        model_text = (
            f"Applied validated SQL tab action ({op}, title={resolved_title!r}, "
            f"tab_id={resolved_tab_id!r}){exec_note}."
        )
        ui_summary = (
            f"{op} & run {resolved_title}" if effective_auto_execute else f"{op} {resolved_title}"
        )
        ok = True

    return ToolResult(
        model_text=model_text,
        ui_summary=ui_summary[:180],
        data={**action_data, "error": err_detail or None},
        ok=ok,
        elapsed_ms=int((time.time() - t0) * 1000),
        side_effect_events=[sse_event],
    )


def execute_write_markdown_page(
    ctx: AgentRunCtx,
    args: WriteMarkdownPageArgs,
    *,
    action_id: Optional[str] = None,
) -> ToolResult:
    """Create or update a Markdown workbench page tab (capped at 200 KB)."""
    t0 = time.time()
    op = args.operation
    raw_content = args.content or ""
    if not raw_content.strip():
        return ToolResult(
            model_text="error: markdown content must be non-empty",
            ui_summary="markdown write failed: empty content",
            ok=False,
            elapsed_ms=int((time.time() - t0) * 1000),
        )

    encoded = raw_content.encode("utf-8")
    truncated = False
    if len(encoded) > _MARKDOWN_MAX_BYTES:
        raw_content = (
            encoded[:_MARKDOWN_MAX_BYTES].decode("utf-8", errors="ignore")
            + "\n\n...(truncated at 200 KB)"
        )
        truncated = True

    resolved_tab = resolve_workbench_tab(
        ctx.workbench_tabs,
        kind="markdown",
        tab_id=args.tab_id,
        title=args.title,
        active_tab_id=ctx.active_tab_id,
        fallback_active=(op == "update" and not (args.tab_id or "").strip() and not (args.title or "").strip()),
    )

    resolved_tab_id: Optional[str] = None
    if resolved_tab is not None:
        resolved_tab_id = str(resolved_tab.get("id") or "") or None
    elif op == "update" and (args.tab_id or "").strip():
        resolved_tab_id = (args.tab_id or "").strip()

    resolved_title = (args.title or "").strip() or (
        str(resolved_tab.get("title") or "").strip() if resolved_tab is not None else "AI Report"
    )
    resolved_op: Literal["create", "update"] = (
        "update" if (op == "update" or resolved_tab_id is not None) else "create"
    )
    summary_text = (args.summary or "").strip() or (
        f"{'Updated' if resolved_op == 'update' else 'Created'} Markdown page '{resolved_title}'"
    )
    aid = (action_id or "").strip() or f"md_{uuid.uuid4().hex[:10]}"

    action_data: Dict[str, Any] = {
        "run_id": ctx.run_id,
        "action_id": aid,
        "operation": resolved_op,
        "tab_id": resolved_tab_id,
        "title": resolved_title,
        "content": raw_content,
        "mode": args.mode,
        "summary": summary_text,
    }
    sse_event = {"event": "markdown_page_action", **action_data}
    return ToolResult(
        model_text=(
            f"Emitted Markdown page action ({resolved_op}, title={resolved_title!r}, "
            f"tab_id={resolved_tab_id!r}, mode={args.mode}, chars={len(raw_content)})."
        ),
        ui_summary=f"{resolved_op} markdown '{resolved_title}'"[:180],
        data=action_data,
        truncated=truncated,
        ok=True,
        elapsed_ms=int((time.time() - t0) * 1000),
        side_effect_events=[sse_event],
    )


def _rows_to_text(columns: List[str], rows: List[tuple]) -> str:
    header = "\t".join(columns)
    body = "\n".join(
        "\t".join("NULL" if v is None else str(v)[:200] for v in row) for row in rows
    )
    return f"{header}\n{body}" if body else f"{header}\n(no rows)"


def _execute_guarded_query(
    ctx: AgentRunCtx,
    sql: str,
    con,
    started_at: float,
) -> ToolResult:
    """Validate and execute one already-authorized Agent query."""
    def validation_result(error: str) -> ToolResult:
        ctx.sql_rejected += 1
        return ToolResult(
            model_text=f"error: {duckdb_error_message(error)[:400]}",
            ui_summary="query failed validation",
            ok=False,
            elapsed_ms=int((time.time() - started_at) * 1000),
        )

    has_doris = len(duckdb_attach_configs(ctx.attach_configs)) != len(ctx.attach_configs)
    if not has_doris:
        ok, err = validate_query_syntax(sql, con=con)
        if not ok:
            return validation_result(err)
    from routers.query_sql_utils import (  # pylint: disable=import-outside-toplevel
        ensure_query_has_limit,
        has_top_level_limit,
    )

    exec_sql = (
        sql if has_top_level_limit(sql) else ensure_query_has_limit(sql, ROW_CAP + 1)
    )
    from core.database.federated_execution import federated_execution_scope
    from core.database.duckdb_engine import fetch_query_records

    try:
        with federated_execution_scope(
            con, exec_sql, ctx.attach_configs, ctx.run_id
        ) as execution:
            if has_doris:
                ok, err = validate_query_syntax(execution.sql, con=con)
                if not ok:
                    return validation_result(err)
            bounded_sql = (
                f"SELECT * FROM (\n{execution.sql.rstrip().rstrip(';')}\n) "
                f"AS _agent_result LIMIT {ROW_CAP + 1}"
            )
            columns, records, _types = fetch_query_records(con, bounded_sql)
            rows = [tuple(record[name] for name in columns) for record in records]
    except duckdb.InterruptException:
        raise
    except Exception as exc:  # noqa: BLE001  # pylint: disable=broad-except
        return ToolResult(
            model_text=(
                "error: query execution failed: "
                f"{duckdb_error_message(exc)[:280]}"
            ),
            ui_summary="query execution failed",
            ok=False,
            elapsed_ms=int((time.time() - started_at) * 1000),
        )
    truncated_rows = len(rows) > ROW_CAP
    rows = rows[:ROW_CAP]
    text, clipped = _clip(_rows_to_text(columns, rows))
    note = f"\n({len(rows)} rows returned"
    note += ", truncated)" if (truncated_rows or clipped) else ")"
    return ToolResult(
        model_text=text + note,
        ui_summary=f"returned {len(rows)} rows"
        + (" (truncated)" if truncated_rows or clipped else ""),
        truncated=truncated_rows or clipped,
        elapsed_ms=int((time.time() - started_at) * 1000),
    )


def _execute_guarded(
    ctx: AgentRunCtx,
    sql: str,
    deadline_monotonic: float,
) -> ToolResult:
    """同步执行体:跑在线程里,由 interruptible_connection 提供真实中断。"""
    started_at = time.time()
    try:
        with interruptible_connection(ctx.run_id, sql) as con:
            attached: list[str] = []
            try:
                if ctx.attach_configs:
                    attached, _failed = attach_configs_fault_tolerant(
                        con,
                        ctx.attach_configs,
                        deadline_monotonic=deadline_monotonic,
                        query_id=ctx.run_id,
                    )
                with structured_duckdb_errors(con):
                    result = _execute_guarded_query(
                        ctx,
                        sql,
                        con,
                        started_at,
                    )
                finalize_query_if_not_cancelled(ctx.run_id)
                return result
            finally:
                if attached:
                    detach_databases_on_connection(con, attached)
    except duckdb.InterruptException:
        raise
    except Exception as exc:  # noqa: BLE001  # pylint: disable=broad-except
        return ToolResult(
            model_text=(
                "error: query execution failed: "
                f"{duckdb_error_message(exc)[:280]}"
            ),
            ui_summary="query execution failed",
            ok=False,
            elapsed_ms=int((time.time() - started_at) * 1000),
        )


async def run_query_async(
    ctx: AgentRunCtx,
    args: RunQueryArgs,
    max_sql_calls: int,
    *,
    query_id: Optional[str] = None,
) -> ToolResult:
    """五层闸 + 线程执行 + 超时中断。唯一的 async 工具(其余轻查询直接同步)。"""
    sql = args.sql.strip().rstrip(";")
    if ctx.sql_calls_used >= max_sql_calls:
        return ToolResult(
            model_text=(
                "error: query budget exhausted; finalize with what you have observed"
            ),
            ui_summary="query budget exhausted",
            ok=False,
        )
    ctx.sql_calls_used += 1
    if not is_select_only(sql):
        ctx.sql_rejected += 1
        return ToolResult(
            model_text="error: only a single read-only SELECT statement is allowed",
            ui_summary="non-SELECT rejected",
            ok=False,
        )
    allowed, reason = ai_sql_guard.check_sql(sql, ctx.authorized_aliases, ctx.scope_limits)
    if not allowed:
        ctx.sql_rejected += 1
        return ToolResult(
            model_text=f"error: {reason}",
            ui_summary="query rejected by guard",
            ok=False,
        )
    deadline_monotonic = time.monotonic() + QUERY_TIMEOUT_S
    task = asyncio.create_task(
        asyncio.to_thread(
            _execute_guarded,
            ctx,
            sql,
            deadline_monotonic,
        )
    )
    try:
        result = await asyncio.wait_for(asyncio.shield(task), timeout=QUERY_TIMEOUT_S)
        if result.ok and query_id:
            ctx.executed_queries[query_id] = ExecutedQuery(
                query_id=query_id,
                sql=sql,
                tables=tuple(ai_sql_guard.extract_physical_tables(sql)),
            )
        return result
    except asyncio.TimeoutError:
        interrupt_run(ctx.run_id)
        try:
            await asyncio.wait_for(task, timeout=5)
        except Exception:  # noqa: BLE001  中断后的收尾异常不再关心
            pass
        return ToolResult(
            model_text=f"error: query exceeded {QUERY_TIMEOUT_S}s and was interrupted",
            ui_summary="query timed out",
            ok=False,
        )
    except asyncio.CancelledError:
        interrupt_run(ctx.run_id)
        task.add_done_callback(_swallow_task_result)
        raise


def _swallow_task_result(task: "asyncio.Task") -> None:
    """取消/中断后的孤儿线程任务:取回异常避免 'never retrieved' 告警。"""
    if not task.cancelled():
        exc = task.exception()
        if exc:
            logger.debug("agent query task ended after interrupt: %s", exc)


def interrupt_run(run_id: str) -> None:
    """中断该 run 正在执行的探查查询(DuckDB interrupt + 远端 KILL)。"""
    try:
        from core.database.connection_registry import (  # pylint: disable=import-outside-toplevel
            connection_registry,
        )

        connection_registry.interrupt_with_remote(
            run_id,
            pending_if_missing=True,
        )
    except Exception as exc:  # noqa: BLE001
        logger.warning("agent interrupt failed: %s", exc)


def build_registry() -> Dict[str, AgentTool]:
    return {
        "search_tables": AgentTool(
            name="search_tables",
            description="find tables and views in the catalog (newest first, with creation time)",
            args_model=SearchTablesArgs,
            handler=_search_tables,
        ),
        "inspect_table": AgentTool(
            name="inspect_table",
            description="columns, types, a few real rows and low-cardinality values",
            args_model=InspectTableArgs,
            handler=_inspect_table,
        ),
        "describe_tables": AgentTool(
            name="describe_tables",
            description=("columns of several tables at once (local or alias.table); "
                         "metadata only, no sample rows, does not use a query budget"),
            args_model=DescribeTablesArgs,
            handler=_describe_tables,
        ),
        "validate_sql": AgentTool(
            name="validate_sql",
            description="dry-run validate a read-only DuckDB SELECT via guard and EXPLAIN",
            args_model=ValidateSqlArgs,
            handler=_validate_sql,
        ),
        "run_query": AgentTool(
            name="run_query",
            description="run one read-only DuckDB SELECT (row limit enforced)",
            args_model=RunQueryArgs,
            handler=None,  # async 特例,循环里直连 run_query_async
        ),
        "manage_sql_tab": AgentTool(
            name="manage_sql_tab",
            description=(
                "create, update, or execute a SQL workbench tab by tab_id or title "
                "(e.g. 'SQL 1'); auto_execute requires passing server read-only & EXPLAIN checks"
            ),
            args_model=ManageSqlTabArgs,
            handler=execute_manage_sql_tab,
        ),
        "write_markdown_page": AgentTool(
            name="write_markdown_page",
            description=(
                "create or update a Markdown report/note tab in the workbench "
                "(supports mode='replace' or 'append')"
            ),
            args_model=WriteMarkdownPageArgs,
            handler=execute_write_markdown_page,
        ),
    }


def render_tools_for_prompt(
    registry: Dict[str, AgentTool], allowed: Optional[tuple] = None
) -> str:
    lines = []
    for name, tool in registry.items():
        if allowed is not None and name not in allowed:
            continue
        props = tool.args_schema().get("properties", {})
        args = ", ".join(f'"{k}"' for k in props) or "(none)"
        lines.append(f"{tool.name}: {tool.description} — args: {args}")
    return "\n".join(lines)
