"""Versioned extension seeding is shared by desktop and Docker."""

from pathlib import Path

from core.database.extension_seed import seed_extension_tree


def test_seed_extension_tree_copies_missing_and_preserves_user_file(tmp_path: Path):
    bundled = tmp_path / "bundled"
    runtime = tmp_path / "runtime"
    source = bundled / "v2.0.0" / "linux_arm64" / "excel.duckdb_extension"
    source.parent.mkdir(parents=True)
    source.write_bytes(b"bundled")

    assert seed_extension_tree(bundled, runtime) == 1
    destination = runtime / source.relative_to(bundled)
    assert destination.read_bytes() == b"bundled"

    destination.write_bytes(b"user-updated")
    assert seed_extension_tree(bundled, runtime) == 0
    assert destination.read_bytes() == b"user-updated"


def test_seed_extension_tree_seeds_excel_and_autocomplete(tmp_path: Path):
    bundled = tmp_path / "bundled"
    runtime = tmp_path / "runtime"
    for ext in ("excel", "autocomplete"):
        src = bundled / "v2.0.0" / "windows_amd64" / f"{ext}.duckdb_extension"
        src.parent.mkdir(parents=True, exist_ok=True)
        src.write_bytes(ext.encode("utf-8"))

    assert seed_extension_tree(bundled, runtime) == 2
    assert (runtime / "v2.0.0" / "windows_amd64" / "excel.duckdb_extension").read_bytes() == b"excel"
    assert (runtime / "v2.0.0" / "windows_amd64" / "autocomplete.duckdb_extension").read_bytes() == b"autocomplete"
