"""Zero-scan tests for local DuckDB and external database table overview endpoints."""

from contextlib import contextmanager
from datetime import datetime
from types import SimpleNamespace
from unittest.mock import MagicMock
from urllib.parse import quote

import duckdb
import pytest
from fastapi.testclient import TestClient

from core.common.sql_identifiers import quote_identifier
from main import app
from routers import database_tables, duckdb_query


class MetadataGuard:
    """Execute real DuckDB metadata SQL while forbidding full-table data scans."""

    def __init__(self, connection):
        self.connection = connection
        self.statements = []
        self.closed = False

    def execute(self, sql, *params):
        upper = " ".join(sql.upper().split())
        assert not any(
            word in upper for word in ("COUNT(", "COUNT (", "SUM(", "SUMMARIZE", "SELECT *")
        ), sql
        self.statements.append(sql)
        return self.connection.execute(sql, *params)

    def close(self):
        self.closed = True
        self.connection.close()


def test_local_duckdb_table_overview_reads_catalog_and_storage_without_scans(monkeypatch, tmp_path):
    """Verify local DuckDB overview returns DDL, columns, estimated rows, and block storage bytes."""
    db_file = tmp_path / "local.duckdb"
    table_name = 'ledger "2026"'
    with duckdb.connect(str(db_file)) as seed:
        seed.execute(
            f"CREATE TABLE {quote_identifier(table_name)} "
            "(id BIGINT PRIMARY KEY, amount DECIMAL(38,19) NOT NULL, note VARCHAR)"
        )
        seed.execute(f"COMMENT ON TABLE {quote_identifier(table_name)} IS 'Ledger table'")
        seed.execute(
            f"COMMENT ON COLUMN {quote_identifier(table_name)}.amount IS 'Precision amount'"
        )
        seed.execute(
            f"INSERT INTO {quote_identifier(table_name)} VALUES (1, 1234.56, 'ok')"
        )
        seed.execute("CHECKPOINT")

    with duckdb.connect(str(db_file)) as native:
        guard = MetadataGuard(native)

        @contextmanager
        def context():
            yield guard

        monkeypatch.setattr(duckdb_query, "with_duckdb_connection", context)
        monkeypatch.setattr(
            duckdb_query.file_datasource_manager,
            "get_file_datasource",
            lambda _name: {"created_at": datetime(2026, 12, 9, 10, 0, 0)},
        )

        response = TestClient(app).get(
            f"/api/duckdb/tables/{quote(table_name, safe='')}/overview"
        )

    assert response.status_code == 200, response.text
    data = response.json()["data"]
    assert data["table_name"] == table_name
    assert data["table_type"] == "TABLE"
    assert data["table_comment"] == "Ledger table"
    assert data["column_count"] == 3
    assert data["columns"][1]["name"] == "amount"
    assert data["columns"][1]["type"] == "DECIMAL(38,19)"
    assert data["columns"][1]["nullable"] is False
    assert data["columns"][1]["comment"] == "Precision amount"
    assert data["row_count"] >= 1
    assert data["row_count_estimated"] is True
    assert data["row_group_count"] >= 1
    assert data["storage_size_bytes"] is None or data["storage_size_bytes"] > 0
    assert "CREATE TABLE" in data["ddl"]
    assert data["partitions"] == []
    assert data["created_at"] is not None


def test_local_duckdb_view_overview_and_missing_table(monkeypatch):
    """Verify views return VIEW overview and missing tables return 404."""
    with duckdb.connect(":memory:") as native:
        native.execute("CREATE TABLE base_tbl (id INTEGER)")
        native.execute("CREATE VIEW v_base AS SELECT id FROM base_tbl")
        guard = MetadataGuard(native)

        @contextmanager
        def context():
            yield guard

        monkeypatch.setattr(duckdb_query, "with_duckdb_connection", context)
        monkeypatch.setattr(
            duckdb_query.file_datasource_manager,
            "get_file_datasource",
            lambda _name: None,
        )

        client = TestClient(app)
        view_resp = client.get("/api/duckdb/tables/v_base/overview")
        assert view_resp.status_code == 200, view_resp.text
        view_data = view_resp.json()["data"]
        assert view_data["table_type"] == "VIEW"
        assert "CREATE VIEW" in view_data["ddl"]
        assert view_data["columns"] == [
            {
                "name": "id",
                "type": "INTEGER",
                "nullable": True,
                "key": None,
                "default": None,
                "comment": None,
            }
        ]

        missing_resp = client.get("/api/duckdb/tables/does_not_exist/overview")
        assert missing_resp.status_code == 404


def test_external_duckdb_file_overview_is_zero_scan(monkeypatch, tmp_path):
    """External DuckDB file overview uses attached catalog without COUNT(*) or SELECT *."""
    path = tmp_path / "external.duckdb"
    with duckdb.connect(str(path)) as disk:
        disk.execute(
            "CREATE TABLE items (code VARCHAR, amount DECIMAL(38,19)); "
            "INSERT INTO items VALUES ('001', 99.95); CHECKPOINT;"
        )

    original = database_tables._open_attached_file_database
    guards = []

    def open_file(*args):
        con, db_path = original(*args)
        guard = MetadataGuard(con)
        guards.append(guard)
        return guard, db_path

    monkeypatch.setattr(database_tables, "_open_attached_file_database", open_file)
    monkeypatch.setattr(
        database_tables,
        "_require_connection",
        lambda _: SimpleNamespace(type="duckdb", params={"path": str(path)}),
    )

    response = TestClient(app).get(
        "/api/datasources/databases/ext-1/tables/overview?table_name=items"
    )
    assert response.status_code == 200, response.text
    data = response.json()["data"]
    assert data["source_type"] == "duckdb"
    assert data["columns"][1]["type"] == "DECIMAL(38,19)"
    assert data["row_count"] >= 1
    assert "CREATE TABLE" in data["ddl"]
    assert guards[0].closed


def test_mysql_overview_collects_partitions_storage_and_ddl(monkeypatch):
    """MySQL overview reads columns, table stats, partitions, and SHOW CREATE TABLE without data scans."""
    params = {"host": "mysql.invalid", "user": "reader", "database": "fin_db"}
    monkeypatch.setattr(
        database_tables,
        "_require_connection",
        lambda _: SimpleNamespace(type="mysql", params=params),
    )

    cursor = MagicMock()
    connection = MagicMock()
    connection.cursor.return_value.__enter__.return_value = cursor
    cursor.fetchall.side_effect = [
        [
            ("id", "bigint", None, "NO", "PRI", None, "", "", "Row ID"),
            ("amt", "decimal(18,2)", None, "YES", "", None, "", "", "Amount"),
        ],
        [
            ("p202601", "RANGE", "dt", "20260201", 120, 16384, 4096),
        ],
    ]
    cursor.fetchone.side_effect = [
        ("BASE TABLE", "InnoDB", 120, 65536, 16384, datetime(2026, 1, 1), None, "Ledger"),
        ("orders", "CREATE TABLE `orders` (`id` bigint NOT NULL)"),
    ]
    monkeypatch.setattr("pymysql.connect", lambda **_: connection)

    response = TestClient(app).get(
        "/api/datasources/databases/mysql-1/tables/overview?table_name=orders"
    )
    assert response.status_code == 200, response.text
    data = response.json()["data"]
    assert data["source_type"] == "mysql"
    assert data["engine"] == "InnoDB"
    assert data["storage_size_bytes"] == 81920
    assert data["data_size_bytes"] == 65536
    assert data["index_size_bytes"] == 16384
    assert data["table_comment"] == "Ledger"
    assert data["ddl"] == "CREATE TABLE `orders` (`id` bigint NOT NULL)"
    assert data["partitions"] == [
        {
            "name": "p202601",
            "expression": "RANGE(dt) = 20260201",
            "row_count": 120,
            "data_size_bytes": 20480,
        }
    ]
    connection.close.assert_called_once()


def test_postgresql_overview_collects_partitions_storage_and_fallback_ddl(monkeypatch):
    """PostgreSQL overview reads catalog sizes, partitions, and builds fallback DDL."""
    params = {"host": "pg.invalid", "user": "reader", "database": "dw", "schema": "public"}
    monkeypatch.setattr(
        database_tables,
        "_require_connection",
        lambda _: SimpleNamespace(type="postgresql", params=params),
    )

    cursor = MagicMock()
    connection = MagicMock()
    connection.cursor.return_value.__enter__.return_value = cursor
    cursor.fetchall.side_effect = [
        [
            ("id", "bigint", "NO", None, "Primary ID"),
            ("amount", "numeric(18,2)", "YES", None, None),
        ],
        [("id", "PRIMARY KEY")],
        [("orders_2026", "FOR VALUES FROM ('2026-01-01') TO ('2027-01-01')", 500.0, 32768)],
    ]
    cursor.fetchone.return_value = ("p", 500.0, 49152, 32768, 16384, "Partitioned orders")
    monkeypatch.setattr("psycopg2.connect", lambda **_: connection)

    response = TestClient(app).get(
        "/api/datasources/databases/pg-1/tables/overview?table_name=orders&schema=analytics"
    )
    assert response.status_code == 200, response.text
    data = response.json()["data"]
    assert data["source_type"] == "postgresql"
    assert data["schema"] == "analytics"
    assert data["table_type"] == "PARTITIONED TABLE"
    assert data["storage_size_bytes"] == 49152
    assert data["columns"][0]["key"] == "PRI"
    assert data["columns"][0]["nullable"] is False
    assert 'CREATE TABLE "analytics"."orders"' in data["ddl"]
    assert len(data["partitions"]) == 1
    assert data["partitions"][0]["name"] == "orders_2026"
    connection.close.assert_called_once()


def test_doris_overview_parses_partitions_and_ddl(monkeypatch):
    """Doris overview parses SHOW PARTITIONS human size and SHOW CREATE TABLE."""
    params = {"host": "doris.invalid", "user": "reader", "database": "dwd"}
    monkeypatch.setattr(
        database_tables,
        "_require_connection",
        lambda _: SimpleNamespace(type="doris", params=params),
    )
    monkeypatch.setattr(
        database_tables,
        "doris_columns",
        lambda _cfg, _tbl: [{"name": "imp_hour", "type": "BIGINT", "null": "NO", "comment": "Hour"}],
    )

    cursor = MagicMock()
    cursor.description = [
        ("PartitionId",),
        ("PartitionName",),
        ("Range",),
        ("RowCount",),
        ("DataSize",),
    ]
    cursor.fetchone.side_effect = [
        ("BASE TABLE", "OLAP", 1000, 2048, 0, None, None, "Doris fact table"),
        ("fact_pay", "CREATE TABLE `fact_pay` (`imp_hour` bigint NOT NULL)"),
    ]
    cursor.fetchall.return_value = [(1, "p20261209", "[types: [BIGINT]; keys: [20261209];]", "1000", "2.0 MB")]

    conn_ctx = MagicMock()
    conn_ctx.__enter__.return_value = conn_ctx
    conn_ctx.cursor.return_value.__enter__.return_value = cursor
    monkeypatch.setattr(database_tables, "connect_doris", lambda _cfg: conn_ctx)

    response = TestClient(app).get(
        "/api/datasources/databases/doris-1/tables/overview?table_name=fact_pay"
    )
    assert response.status_code == 200, response.text
    data = response.json()["data"]
    assert data["source_type"] == "doris"
    assert data["engine"] == "OLAP"
    assert data["storage_size_bytes"] == 2048
    assert data["ddl"] == "CREATE TABLE `fact_pay` (`imp_hour` bigint NOT NULL)"
    assert data["partitions"] == [
        {
            "name": "p20261209",
            "expression": "[types: [BIGINT]; keys: [20261209];]",
            "row_count": 1000,
            "data_size_bytes": 2 * 1024 * 1024,
        }
    ]
