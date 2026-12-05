from __future__ import annotations

from io import BytesIO
from pathlib import Path
from uuid import uuid4

import pytest
from openpyxl import Workbook, load_workbook

from backend.app.features import procurement
from backend.tests.features.test_procurement_extensions import (
    _build_harness,
    _create_confirmed_order,
    _line_payload,
)

GROUP_HEADERS = [*procurement._TEMPLATE_HEADERS, "清单分组", "清单名称", "清单备注"]


def post(client, path, payload):
    response = client.post(path, headers={"Idempotency-Key": str(uuid4())}, json=payload)
    assert response.status_code in (200, 201), response.text
    return response.json()


def create_list(client, project, name, rows=(), notes=None):
    base = f"/api/projects/{project}/procurement-lists"
    result = post(client, base, {"name": name, "notes": notes})
    for row in rows:
        post(client, f"{base}/{result['id']}/lines", row)
    return result


def workbook_bytes(rows):
    book = Workbook()
    book.active.append(GROUP_HEADERS)
    for row in rows:
        book.active.append(row)
    stream = BytesIO()
    book.save(stream)
    return stream.getvalue()


def preview(client, project, content):
    return client.post(
        f"/api/projects/{project}/procurement-imports/preview",
        headers={"Idempotency-Key": str(uuid4())},
        files={"file": ("reuse.xlsx", content)},
    )


def test_export_edit_cross_project_import_preserves_groups_prices_and_only_drafts(tmp_path: Path):
    harness = _build_harness(tmp_path)
    with harness.client() as client:
        order = _create_confirmed_order(client, harness)
        with harness.connection() as connection:
            connection.execute("UPDATE purchase_order_lines SET unit_cost_cents = 7700 WHERE purchase_order_id = ?", (order["id"],))
        long_name = "第二阶段的电气清单名称需要完整保留" * 4
        second = create_list(client, harness.project_code, long_name,
                             [_line_payload(), _line_payload(sequence_no=2)], notes="复用说明")
        create_list(client, harness.project_code, long_name, notes="空清单")
        source_lists = client.get(f"/api/projects/{harness.project_code}/procurement-lists").json()["items"]
        with harness.connection() as connection:
            source_line_ids = {row[0] for row in connection.execute("SELECT id FROM procurement_lines")}
        exported = client.get(f"/api/projects/{harness.project_code}/procurement-list-export.xlsx")
        assert exported.status_code == 200, exported.text
        (tmp_path / "exported.xlsx").write_bytes(exported.content)
        book = load_workbook(BytesIO(exported.content))
        sheet = book.active
        assert [cell.value for cell in sheet[1]] == GROUP_HEADERS
        assert sheet.max_row == 5
        assert [sheet.cell(i, 12).value for i in range(2, 6)] == ["采购清单", long_name, long_name, long_name]
        assert [sheet.cell(i, 9).value for i in range(2, 5)] == ["10.00"] * 3
        assert [sheet.cell(i, 10).value for i in range(2, 5)] == ["15.00"] * 3
        sheet["I2"] = "21.35"
        sheet["J2"] = "30.01"
        stream = BytesIO()
        book.save(stream)
        changed = stream.getvalue()
        (tmp_path / "edited.xlsx").write_bytes(changed)
        result = preview(client, harness.other_project_code, changed)
        assert result.status_code == 201, result.text
        data = result.json()
        assert data["errors"] == []
        assert [len(item["rows"]) for item in data["lists"]] == [1, 2, 0]
        assert [item["name"] for item in data["lists"]] == ["采购清单", long_name, long_name]
        endpoint = f"/api/projects/{harness.other_project_code}/procurement-imports/{data['id']}/confirm"
        key = {"Idempotency-Key": str(uuid4())}
        confirmed = client.post(endpoint, headers=key, json={"expected_revision": data["revision"]})
        assert confirmed.status_code == 201, confirmed.text
        replay = client.post(endpoint, headers=key, json={"expected_revision": data["revision"]})
        assert replay.json() == confirmed.json()
        lists = confirmed.json()["procurement_lists"]
        assert confirmed.json()["procurement_list"] == lists[0]
        assert [item["notes"] for item in lists] == [None, "复用说明", "空清单"]
        assert all(item["status"] == "draft" and item["confirmed_at"] is None for item in lists)
        assert all(line["confirmation_status"] == "draft" for item in lists for line in item["lines"])
        assert lists[0]["lines"][0]["unit_cost_cents"] == 2135
        assert lists[0]["lines"][0]["quoted_unit_price_cents"] == 3001
        assert all(line["ordered_quantity"] == "0.000" and line["paid_amount_cents"] == 0 for item in lists for line in item["lines"])
        assert {item["id"] for item in lists}.isdisjoint(item["id"] for item in source_lists)
        assert {line["id"] for item in lists for line in item["lines"]}.isdisjoint(source_line_ids)
        duplicate = preview(client, harness.other_project_code, changed)
        assert duplicate.status_code == 409
        source = client.get(f"/api/projects/{harness.project_code}/procurement-lists/{second['id']}").json()
        assert source["lines"][0]["unit_cost_cents"] == 1000
    with harness.connection() as connection:
        assert connection.execute("SELECT COUNT(*) FROM purchase_orders").fetchone()[0] == 1
        assert connection.execute("SELECT COUNT(*) FROM supplier_payments").fetchone()[0] == 0
        assert connection.execute("SELECT COUNT(*) FROM goods_receipts").fetchone()[0] == 0


def test_export_all_exceeds_page_and_selection_never_leaks_other_project(tmp_path: Path):
    harness = _build_harness(tmp_path)
    with harness.client() as client:
        created = [create_list(client, harness.project_code, f"清单 {index}") for index in range(23)]
        foreign = create_list(client, harness.other_project_code, "其他项目")
        endpoint = f"/api/projects/{harness.project_code}/procurement-list-export.xlsx"
        all_response = client.get(endpoint)
        assert all_response.status_code == 200, all_response.text
        assert load_workbook(BytesIO(all_response.content)).active.max_row == 24
        selected = client.get(endpoint, params=[("list_ids", created[0]["id"]), ("list_ids", created[-1]["id"])])
        assert selected.status_code == 200, selected.text
        assert load_workbook(BytesIO(selected.content)).active.max_row == 3
        invalid = client.get(endpoint, params=[("list_ids", created[0]["id"]), ("list_ids", foreign["id"])])
        assert invalid.status_code == 404


@pytest.mark.parametrize("bad_row", [
    [1, "电气", "错误物料", None, None, None, "bad", "PCS", "10", "15", "B", "清单乙", None],
    [1, "电气", "错误物料", None, None, None, "1", "PCS", "10", "15", "A", "冲突名称", None],
    [1, "电气", "重复序号", None, None, None, "1", "PCS", "10", "15", "A", "清单甲", None],
])
def test_grouped_import_rejects_any_error_without_creating_any_list(tmp_path: Path, bad_row):
    harness = _build_harness(tmp_path)
    rows = [[1, "电气", "正确物料", None, None, None, "1", "PCS", "10", "15", "A", "清单甲", None], bad_row]
    with harness.client() as client:
        response = preview(client, harness.project_code, workbook_bytes(rows))
        assert response.status_code == 201, response.text
        assert response.json()["errors"]
        confirmed = client.post(
            f"/api/projects/{harness.project_code}/procurement-imports/{response.json()['id']}/confirm",
            headers={"Idempotency-Key": str(uuid4())}, json={"expected_revision": 1})
        assert confirmed.status_code == 409
    with harness.connection() as connection:
        assert connection.execute("SELECT COUNT(*) FROM procurement_lists").fetchone()[0] == 0
        assert connection.execute("SELECT COUNT(*) FROM procurement_lines").fetchone()[0] == 0


def test_export_formula_like_names_remain_literal_and_roundtrip(tmp_path: Path):
    harness = _build_harness(tmp_path)
    with harness.client() as client:
        create_list(client, harness.project_code, "=SUM(A1:A2)", [_line_payload(name="=1+2")])
        exported = client.get(f"/api/projects/{harness.project_code}/procurement-list-export.xlsx")
        assert exported.status_code == 200, exported.text
        book = load_workbook(BytesIO(exported.content))
        assert book.active["C2"].value == "=1+2"
        assert book.active["C2"].data_type == "s"
        assert book.active["L2"].data_type == "s"
        parsed = preview(client, harness.other_project_code, exported.content)
        assert parsed.status_code == 201, parsed.text
        assert parsed.json()["errors"] == []


def test_grouped_import_rolls_back_every_group_on_database_failure_and_can_retry(tmp_path: Path):
    harness = _build_harness(tmp_path)
    content = workbook_bytes([
        [1, "电气", "第一项", None, None, None, "1", "PCS", "10", "15", "A", "清单甲", None],
        [1, "电气", "第二项", None, None, None, "1", "PCS", "10", "15", "B", "清单乙", None],
    ])
    with harness.connection() as connection:
        connection.execute("""CREATE TRIGGER fail_second_import BEFORE INSERT ON procurement_lines
                              WHEN NEW.name = '第二项' BEGIN SELECT RAISE(ABORT, 'synthetic failure'); END""")
    with harness.client(raise_server_exceptions=False) as client:
        data = preview(client, harness.project_code, content).json()
        endpoint = f"/api/projects/{harness.project_code}/procurement-imports/{data['id']}/confirm"
        headers = {"Idempotency-Key": str(uuid4())}
        failed = client.post(endpoint, headers=headers, json={"expected_revision": 1})
        assert failed.status_code == 500
        with harness.connection() as connection:
            assert connection.execute("SELECT COUNT(*) FROM procurement_lists").fetchone()[0] == 0
            assert connection.execute("SELECT COUNT(*) FROM procurement_lines").fetchone()[0] == 0
            assert connection.execute("SELECT status FROM procurement_imports").fetchone()[0] == "preview"
            connection.execute("DROP TRIGGER fail_second_import")
        retried = client.post(endpoint, headers=headers, json={"expected_revision": 1})
        assert retried.status_code == 201, retried.text
        assert len(retried.json()["procurement_lists"]) == 2
