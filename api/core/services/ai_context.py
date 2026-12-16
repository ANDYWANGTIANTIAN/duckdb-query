"""Agent Profile 的确定性上下文构建原语(不调 LLM)。

从 routers/ai.py 抽出 build_schema_text,并提供紧凑目录构建。各 Profile 的
ContextBuilder 只组合这里的纯函数,构建自己需要的最小上下文——explain/suggest
不得在这里构建完整目录或发送无关数据。
"""

from __future__ import annotations

import logging
from typing import Any, List, Optional

from core.database.duckdb_engine import with_duckdb_connection
from core.database.doris_source import doris_relation_columns
from core.database.federated_attach import (
    attach_databases_on_connection,
    duckdb_attach_configs,
    detach_databases_on_connection,
    format_qualified_table_reference,
    resolve_attach_configs,
)
from core.services import schema_sampler, table_registry

logger = logging.getLogger(__name__)

_MAX_DETAIL_TABLES = 10
_CATALOG_CAP = 30
_TAB_CONTENT_PER_CAP = 4000
_TAB_CONTENT_TOTAL_CAP = 12000


def _resolve_attach_configs_safe(attach_databases: Optional[list]) -> list:
    """Resolve attach_databases fault-tolerantly so one broken alias never aborts context."""
    if not attach_databases:
        return []
    configs: list = []
    for att in attach_databases:
        try:
            configs.extend(resolve_attach_configs([att]))
        except Exception as exc:  # noqa: BLE001  # pylint: disable=broad-except
            logger.warning("ai_context: skipped unavailable attach config: %s", exc)
    return configs


def _sampled_block(con: Any, cand: str, ref: str, rows: list, budget: int) -> str:
    """本地未限定表才采样(联邦/限定名带 ".");返回样例块或空串。"""
    if "." in cand or budget <= 0:
        return ""
    return schema_sampler.sample_table_block(
        con, ref, [(r[0], r[1]) for r in rows],
        max_chars=min(schema_sampler.PER_TABLE_CHAR_BUDGET, budget),
    )


def build_schema_text(
    tables: List[str],
    attach_databases: Optional[list] = None,
    *,
    with_samples: bool = True,
    attach_configs: Optional[list] = None,
) -> str:
    """选中表的结构文本(+ 本地表有界样例)。联邦表先 ATTACH 再 DESCRIBE。

    with_samples=False 时只出结构不采样(explain 等不需要值样例的场景)。
    """
    if not tables:
        return ""
    if len(tables) > _MAX_DETAIL_TABLES:
        logger.info(
            "schema text truncated to first %d of %d tables", _MAX_DETAIL_TABLES, len(tables)
        )
    resolved_configs = (
        list(attach_configs)
        if attach_configs is not None
        else _resolve_attach_configs_safe(attach_databases)
    )
    lines: list[str] = []
    sample_budget = schema_sampler.OVERALL_CHAR_BUDGET if with_samples else 0
    sampled_any = False
    with with_duckdb_connection() as con:
        attached: list[str] = []
        try:
            if resolved_configs:
                duck_configs = duckdb_attach_configs(resolved_configs)
                for cfg in duck_configs:
                    try:
                        attached.extend(attach_databases_on_connection(con, [cfg]))
                    except Exception as exc:  # noqa: BLE001  # pylint: disable=broad-except
                        logger.warning(
                            "ai_context: attach alias '%s' failed during schema build: %s",
                            cfg[0],
                            exc,
                        )
            for name in tables[:_MAX_DETAIL_TABLES]:
                candidates = [name]
                if "." not in name and resolved_configs:
                    candidates += [f"{alias}.{name}" for alias, _ in resolved_configs]
                for cand in candidates:
                    try:
                        ref = format_qualified_table_reference(cand)
                        remote = doris_relation_columns(ref, resolved_configs)
                        rows = [(col["name"], col["type"]) for col in remote] if remote is not None else (
                            con.execute(f"DESCRIBE {ref}").fetchall()
                        )
                        cols = ", ".join(f"{r[0]} {r[1]}" for r in rows)
                        lines.append(f"{name}({cols})")
                        block = _sampled_block(con, cand, ref, rows, sample_budget)
                        if block:
                            lines.append(block)
                            sample_budget -= len(block)
                            sampled_any = True
                        break
                    except Exception:  # noqa: BLE001
                        continue
        finally:
            if attached:
                detach_databases_on_connection(con, attached)
    text = "\n".join(lines)
    if sampled_any:
        text = schema_sampler.SAMPLE_DISCLAIMER + "\n" + text
    return text


def build_catalog_text(
    authorized_aliases: Optional[List[str]] = None,
    local_tables: Optional[List[str]] = None,
) -> str:
    """紧凑目录:本地表与视图(登记表序,最新在前)名字/行数/创建时间 + 授权别名。

    只给名字级信息(渐进披露),列结构由 inspect_table/describe_tables 按需取。

    local_tables 为用户选定的本地范围:None = 不限制(列全部);给了集合就只列这些
    (空集 = 本地不在范围内,一张不列)。目录必须与 run_query 的闸同源——否则模型
    看得见却查不动,只会白白撞墙再解释。
    """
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
    sizes = {r[0]: int(r[1] or 0) for r in table_rows if not str(r[0]).lower().startswith("system_")}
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
    # 必须用**完整**物理清单同步登记表:sync() 会删除清单外的登记行,传裁剪过的
    # 清单会把范围外那几十张表的行删掉,下次列表再把它们当新表重登记 → 拿到新
    # 序号跳到列表顶部,用户看到的就是"表顺序又变了"(2026-07-26 实测)。
    registry = table_registry.sync(names)
    if local_tables is not None:
        picked = {str(t).lower() for t in local_tables}
        names = [n for n in names if n.lower() in picked]
    names.sort(key=lambda n: (registry.get(n) or {}).get("sort_seq") or 0, reverse=True)
    shown = names[:_CATALOG_CAP]
    lines = []
    for n in shown:
        created = (registry.get(n) or {}).get("created_at")
        created_s = f", created {str(created)[:16]}" if created else ""
        if n in view_names and n not in sizes:
            lines.append(f"- {n} (view{created_s})")
        else:
            lines.append(f"- {n} (~{sizes.get(n, 0)} rows{created_s})")
    if authorized_aliases:
        lines.append(
            "Attached aliases (query as alias.table): " + ", ".join(authorized_aliases)
        )
    if len(names) > len(shown):
        lines.append(f"…and {len(names) - len(shown)} more.")
    return "\n".join(lines) if lines else "(no local tables)"


def truncate_workbench_tabs(
    tabs: Optional[List[dict]],
    *,
    per_tab_cap: int = _TAB_CONTENT_PER_CAP,
    total_cap: int = _TAB_CONTENT_TOTAL_CAP,
) -> List[dict]:
    """Return a bounded copy of workbench tabs (per-tab 4000 chars, total 12000 chars)."""
    if not tabs:
        return []
    remaining = max(0, int(total_cap))
    out: List[dict] = []
    for raw in tabs:
        if not isinstance(raw, dict):
            continue
        tab_id = str(raw.get("id") or "").strip()
        title = str(raw.get("title") or "").strip()
        kind = str(raw.get("kind") or "sql").strip()
        active = bool(raw.get("active", False))
        content = str(raw.get("content") or "")
        cap = min(per_tab_cap, remaining)
        if len(content) > cap:
            content = content[:cap]
        remaining = max(0, remaining - len(content))
        out.append(
            {
                "id": tab_id,
                "title": title,
                "kind": kind,
                "active": active,
                "content": content,
            }
        )
    return out


def format_workbench_tabs_text(
    tabs: Optional[List[dict]],
    active_tab_id: Optional[str] = None,
) -> str:
    """Format open workbench tabs for injection into both builtin and Pi prompts."""
    bounded = truncate_workbench_tabs(tabs)
    if not bounded:
        return ""
    lines = ["[Open Workbench Tabs]"]
    for tab in bounded:
        is_active = tab["active"] or (bool(active_tab_id) and tab["id"] == active_tab_id)
        active_tag = " [ACTIVE]" if is_active else ""
        lines.append(
            f"- id={tab['id']!r} title={tab['title']!r} kind={tab['kind']}{active_tag}"
        )
        content = tab["content"].strip()
        if content:
            fence = "sql" if tab["kind"] == "sql" else ("markdown" if tab["kind"] == "markdown" else "")
            lines.append(f"```{fence}\n{content}\n```")
    return "\n".join(lines)


def format_referenced_tables_text(referenced_tables: Optional[List[dict]]) -> str:
    """Format user-referenced tables (focus hints, never a scope restriction)."""
    if not referenced_tables:
        return ""
    lines = [
        "[User-Referenced Tables (focus hints only — NOT a scope restriction; all other catalog tables remain queryable)]"
    ]
    for item in referenced_tables:
        if not isinstance(item, dict):
            continue
        ref = str(item.get("ref") or "").strip()
        if not ref:
            continue
        meta_parts: List[str] = []
        display = str(item.get("display") or "").strip()
        if display and display != ref:
            meta_parts.append(f"display={display}")
        source = str(item.get("source") or "local").strip()
        meta_parts.append(f"source={source}")
        if item.get("connection_name"):
            meta_parts.append(f"connection={item['connection_name']}")
        if item.get("db_type"):
            meta_parts.append(f"db_type={item['db_type']}")
        if item.get("alias"):
            meta_parts.append(f"alias={item['alias']}")
        if item.get("schema"):
            meta_parts.append(f"schema={item['schema']}")
        suffix = f" ({', '.join(meta_parts)})" if meta_parts else ""
        lines.append(f"- {ref}{suffix}")
    return "\n".join(lines) if len(lines) > 1 else ""
