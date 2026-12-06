from __future__ import annotations

from io import BytesIO
from uuid import uuid4

import pytest
from openpyxl import load_workbook

from backend.app.features import inventory_usage
from backend.tests.features.test_business_access import (
    business as business,  # noqa: PLC0414
)
from backend.tests.features.test_business_access import member

BASE = "/api/projects/TEST-1/inventory-usage"
FORMULA_NAME = '=HYPERLINK("https://example.invalid","物料")'


def _post(client, path, payload, *, key=None):
    response = client.post(
        path, headers={"Idempotency-Key": key or str(uuid4())}, json=payload
    )
    assert response.status_code in {200, 201}, response.text
    return response.json()


def _item(client, *, name=FORMULA_NAME, cost=100):
    return _post(
        client,
        "/api/inventory/items",
        {
            "name": name,
            "brand": "合成品牌",
            "model": "TEST-M",
            "specification": "TEST-S",
            "unit": "PCS",
            "notes": None,
            "opening_quantity": "10.000",
            "opening_unit_cost_cents": cost,
        },
    )


def _issue(
    client,
    lines,
    *,
    issued_on="2026-12-01",
    worker_id=1,
    notes="=1+2",
    project="TEST-1",
    key=None,
):
    return _post(
        client,
        f"/api/projects/{project}/inventory-issues",
        {
            "issued_on": issued_on,
            "worker_id": worker_id,
            "notes": notes,
            "lines": [
                {
                    "inventory_item_id": item,
                    "procurement_line_id": None,
                    "quantity": quantity,
                }
                for item, quantity in lines
            ],
        },
        key=key,
    )


@pytest.fixture
def usage(business):
    owner, _app, db = business
    db.execute(
        "INSERT INTO workers(id,name,created_at,updated_at) "
        "VALUES(1,'合成施工员','2026-12-01','2026-12-01')"
    )
    db.execute(
        "INSERT INTO material_advances(project_id,worker_id,spent_on,total_amount_cents,"
        "created_at,updated_at) VALUES(1,1,'2026-12-01',88888,'2026-12-01','2026-12-01')"
    )
    first = _item(owner)
    second = _item(owner, cost=200)
    active = _issue(owner, [(first["id"], "1.250"), (second["id"], "2.000")])
    reversed_issue = _issue(
        owner, [(first["id"], "2.000")], issued_on="2026-12-02", worker_id=None
    )
    _post(
        owner,
        f"/api/projects/TEST-1/inventory-issues/{reversed_issue['id']}/reverse",
        {"reason": "=整单录错", "expected_revision": 1},
    )
    _post(
        owner,
        "/api/inventory/adjustments",
        {
            "item_id": first["id"],
            "quantity_delta": "1.000",
            "unit_cost_cents": 9999,
            "reason": "后续高价入库",
            "occurred_on": "2026-12-03",
        },
    )
    _issue(owner, [(second["id"], "1.000")], project="TEST-2")
    return owner, db, first, second, active, reversed_issue


def test_usage_summary_keeps_distinct_items_frozen_cost_and_reversal_net(usage):
    owner, _db, first, second, _active, _reversed = usage
    response = owner.get(BASE, params={"page_size": 1})
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["total"] == 2
    assert len(body["items"]) == 1
    assert body["totals"] == {
        "material_count": 2,
        "issue_count": 2,
        "line_count": 3,
        "gross_value_cents": 725,
        "reversed_value_cents": 200,
        "net_value_cents": 525,
    }
    assert body["workers"] == [{"id": 1, "name": "合成施工员"}]
    rows = owner.get(BASE).json()["items"]
    assert [row["inventory_item_id"] for row in rows] == [first["id"], second["id"]]
    assert rows[0]["quantity"] == "3.250"
    assert rows[0]["reversed_quantity"] == "2.000"
    assert rows[0]["net_quantity"] == "1.250"
    assert rows[0]["value_cents"] == 325
    assert rows[0]["net_value_cents"] == 125


def test_usage_details_filters_issue_dates_worker_status_and_literal_search(usage):
    owner, _db, _first, _second, active, reversed_issue = usage
    body = owner.get(BASE, params={"view": "details", "issue_id": active["id"]}).json()
    assert body["total"] == 2
    assert all(row["issue_id"] == active["id"] for row in body["items"])
    assert all(row["actor_name"] == "主账号" for row in body["items"])
    assert all(row["worker_name"] == "合成施工员" for row in body["items"])
    first = next(row for row in body["items"] if row["quantity"] == "1.250")
    assert first["value_cents"] == 125
    assert first["unit_cost_cents"] == "100.00"
    assert first["procurement_line_id"] is None
    assert first["project_code"] == "TEST-1"
    reversed_body = owner.get(
        BASE,
        params={
            "view": "details",
            "date_from": "2026-12-02",
            "date_to": "2026-12-02",
            "status": "reversed",
            "query": "TEST-S",
        },
    ).json()
    assert reversed_body["total"] == 1
    row = reversed_body["items"][0]
    assert row["issue_id"] == reversed_issue["id"]
    assert row["issue_revision"] == 2
    assert row["quantity"] == "2.000" and row["net_quantity"] == "0.000"
    assert row["value_cents"] == 200 and row["net_value_cents"] == 0
    assert row["reversal_reason"] == "=整单录错"
    assert row["reversed_at"]
    assert (
        owner.get(BASE, params={"worker_id": 1, "view": "details"}).json()["total"] == 2
    )
    assert owner.get(BASE, params={"query": "%"}).json()["total"] == 0
    assert (
        owner.get(BASE, params={"status": "active"}).json()["totals"]["issue_count"]
        == 1
    )


def test_usage_archived_projects_and_legacy_missing_actor_remain_readable(usage):
    owner, db, _first, _second, active, _reversed = usage
    # 模拟历史领用单：复制单头、冻结明细，未补写操作历史。
    db.execute(
        "INSERT INTO inventory_issues(project_id,issued_on,worker_id,notes,status,"
        "total_cost_cents,revision,idempotency_key,request_hash,created_at,updated_at) "
        "SELECT project_id,issued_on,NULL,notes,status,total_cost_cents,revision,"
        "'legacy-usage','legacy-usage',created_at,updated_at "
        "FROM inventory_issues WHERE id=?",
        (active["id"],),
    )
    legacy_id = db.execute("SELECT last_insert_rowid()").fetchone()[0]
    source = db.execute(
        "SELECT * FROM inventory_issue_lines WHERE inventory_issue_id=? "
        "ORDER BY id LIMIT 1",
        (active["id"],),
    ).fetchone()
    db.execute(
        "INSERT INTO inventory_movements(inventory_item_id,project_id,movement_type,"
        "quantity_delta_milli,value_delta_cents,quantity_after_milli,value_after_cents,"
        "source_type,source_id,occurred_on,created_at) "
        "VALUES(?,1,'project_issue',-1250,-125,0,0,'inventory_issue',?,"
        "'2026-12-01','2026-12-01')",
        (source["inventory_item_id"], legacy_id),
    )
    movement_id = db.execute("SELECT last_insert_rowid()").fetchone()[0]
    db.execute(
        "INSERT INTO inventory_issue_lines(inventory_issue_id,inventory_item_id,"
        "quantity_milli,cost_cents,movement_id) VALUES(?,?,1250,125,?)",
        (legacy_id, source["inventory_item_id"], movement_id),
    )
    db.execute(
        "UPDATE projects SET status='archived',archived_at='2026-12-06' WHERE id=1"
    )
    response = owner.get(BASE, params={"view": "details", "issue_id": legacy_id})
    assert response.status_code == 200, response.text
    assert response.json()["items"][0]["actor_name"] is None
    assert owner.get(BASE + "/export.xlsx").status_code == 200


def test_usage_export_contains_both_sheets_all_filtered_rows_and_literal_text(usage):
    owner, _db, _first, _second, _active, _reversed = usage
    response = owner.get(
        BASE + "/export.xlsx", params={"view": "details", "page_size": 1}
    )
    assert response.status_code == 200, response.text
    assert "spreadsheetml.sheet" in response.headers["content-type"]
    workbook = load_workbook(BytesIO(response.content), data_only=False)
    try:
        assert workbook.sheetnames == ["物料汇总", "领用明细"]
        assert workbook["物料汇总"].max_row == 3
        assert workbook["领用明细"].max_row == 4
        for sheet_name in ("物料汇总", "领用明细"):
            sheet = workbook[sheet_name]
            net_column = next(
                cell.column for cell in sheet[1] if cell.value == "净领用金额（元）"
            )
            assert (
                sum(row[net_column - 1].value for row in sheet.iter_rows(min_row=2))
                == 5.25
            )
        all_cells = [cell for sheet in workbook for row in sheet for cell in row]
        assert all(cell.data_type != "f" for cell in all_cells)
        assert any(cell.value == FORMULA_NAME for cell in all_cells)
        assert any(cell.value == "=1+2" for cell in all_cells)
    finally:
        workbook.close()
    filtered = owner.get(BASE + "/export.xlsx", params={"status": "reversed"})
    workbook = load_workbook(BytesIO(filtered.content))
    try:
        assert workbook["物料汇总"].max_row == 2
        assert workbook["领用明细"].max_row == 2
    finally:
        workbook.close()


def test_usage_permission_scope_and_price_redaction_cover_json_and_export(
    usage, business
):
    _owner, _db, _first, _second, _active, _reversed = usage
    client, _, _ = member(
        business, ["projects.view", "inventory.view"], username="usage-reader"
    )
    try:
        for view in ("summary", "details"):
            response = client.get(BASE, params={"view": view})
            assert response.status_code == 200, response.text
            body = response.json()
            assert body["totals"]["net_value_cents"] is None
            assert body["totals"]["gross_value_cents"] is None
            assert body["totals"]["reversed_value_cents"] is None
            assert all(
                row["value_cents"] is None and row["net_value_cents"] is None
                for row in body["items"]
            )
        assert client.get("/api/projects/TEST-2/inventory-usage").status_code == 403
        assert (
            client.get("/api/projects/TEST-2/inventory-usage/export.xlsx").status_code
            == 403
        )
        response = client.get(BASE + "/export.xlsx")
        assert response.status_code == 200, response.text
        workbook = load_workbook(BytesIO(response.content))
        try:
            for sheet in workbook:
                price_columns = [
                    cell.column
                    for cell in sheet[1]
                    if "金额" in str(cell.value) or "单价" in str(cell.value)
                ]
                assert price_columns
                for row in sheet.iter_rows(min_row=2):
                    assert all(
                        row[column - 1].value is None for column in price_columns
                    )
        finally:
            workbook.close()
    finally:
        client.close()
    denied, _, _ = member(business, ["projects.view"], username="usage-denied")
    try:
        assert denied.get(BASE).status_code == 403
        assert denied.get(BASE + "/export.xlsx").status_code == 403
    finally:
        denied.close()


@pytest.mark.parametrize("export", [False, True], ids=["json", "xlsx"])
@pytest.mark.parametrize("revoked_access", ["prices", "project", "inventory"])
def test_usage_refreshes_access_revoked_after_authentication_before_read_transaction(
    business, monkeypatch, export, revoked_access
):
    owner, _app, db = business
    item = _item(owner, name="撤权竞态合成物料", cost=12345)
    _issue(owner, [(item["id"], "1.000")], worker_id=None)
    reader, _, group = member(
        business,
        ["projects.view", "inventory.view", "sensitive.procurement_prices"],
        username="usage-race-reader",
    )
    authenticate = inventory_usage.require_authenticated_session
    revoked = False

    def revoke_after_authentication(request, secret, connection):
        nonlocal revoked
        principal = authenticate(request, secret, connection)
        if not revoked:
            # 独立连接在 HTTP 认证返回后、业务读事务开始前提交撤权。
            revoked = True
            if revoked_access == "project":
                db.execute(
                    "DELETE FROM workgroup_projects WHERE group_id=? AND project_id=1",
                    (group["id"],),
                )
            else:
                permission = (
                    "sensitive.procurement_prices"
                    if revoked_access == "prices"
                    else "inventory.view"
                )
                db.execute(
                    "DELETE FROM workgroup_permissions WHERE group_id=? AND permission_key=?",
                    (group["id"], permission),
                )
            db.execute(
                "UPDATE workgroups SET revision=revision+1 WHERE id=?",
                (group["id"],),
            )
        return principal

    try:
        assert reader.get(BASE).json()["totals"]["net_value_cents"] == 12345
        monkeypatch.setattr(
            inventory_usage,
            "require_authenticated_session",
            revoke_after_authentication,
        )
        response = reader.get(BASE + ("/export.xlsx" if export else ""))
        if revoked_access != "prices":
            assert response.status_code == 403
        elif not export:
            assert response.status_code == 200, response.text
            assert response.json()["totals"]["net_value_cents"] is None
            assert response.json()["items"][0]["value_cents"] is None
        else:
            assert response.status_code == 200, response.text
            workbook = load_workbook(BytesIO(response.content))
            try:
                for sheet in workbook:
                    price_columns = [
                        cell.column
                        for cell in sheet[1]
                        if "金额" in str(cell.value) or "单价" in str(cell.value)
                    ]
                    assert all(
                        row[column - 1].value is None
                        for row in sheet.iter_rows(min_row=2)
                        for column in price_columns
                    )
            finally:
                workbook.close()
    finally:
        reader.close()


@pytest.mark.parametrize(
    "params",
    [
        {"date_from": "2026-12-04", "date_to": "2026-12-01"},
        {"date_from": "2026-13-01"},
        {"date_to": "20261201"},
        {"worker_id": "-1"},
        {"issue_id": "0"},
        {"status": "unknown"},
        {"view": "unknown"},
        {"page_size": 201},
        [("worker_id", "1"), ("worker_id", "2")],
    ],
)
def test_usage_rejects_ambiguous_or_invalid_filters(business, params):
    owner, _app, _db = business
    response = owner.get(BASE, params=params)
    assert response.status_code == 422, response.text


def test_usage_empty_results_and_unknown_project(business):
    owner, _app, _db = business
    response = owner.get(BASE)
    assert response.status_code == 200, response.text
    assert response.json()["items"] == []
    assert response.json()["totals"]["net_value_cents"] == 0
    assert owner.get("/api/projects/MISSING/inventory-usage").status_code == 404


def test_multi_line_issue_rolls_back_all_stock_and_retries_then_reverses_once(business):
    owner, _app, db = business
    first = _item(owner, name="多行物料一")
    second = _item(owner, name="多行物料二", cost=200)
    key = str(uuid4())
    payload = {
        "issued_on": "2026-12-01",
        "worker_id": None,
        "notes": None,
        "lines": [
            {
                "inventory_item_id": first["id"],
                "procurement_line_id": None,
                "quantity": "1.000",
            },
            {
                "inventory_item_id": second["id"],
                "procurement_line_id": None,
                "quantity": "11.000",
            },
        ],
    }
    response = owner.post(
        "/api/projects/TEST-1/inventory-issues",
        json=payload,
        headers={"Idempotency-Key": key},
    )
    assert response.status_code == 409
    assert response.json()["error_code"] == "INSUFFICIENT_INVENTORY"
    assert db.execute("SELECT COUNT(*) FROM inventory_issues").fetchone()[0] == 0
    assert db.execute("SELECT COUNT(*) FROM inventory_issue_lines").fetchone()[0] == 0
    assert (
        owner.get(f"/api/inventory/items/{first['id']}").json()["quantity"] == "10.000"
    )
    assert (
        db.execute(
            "SELECT COUNT(*) FROM inventory_movements WHERE movement_type='project_issue'"
        ).fetchone()[0]
        == 0
    )
    payload["lines"][1]["quantity"] = "2.000"
    issued = _post(owner, "/api/projects/TEST-1/inventory-issues", payload, key=key)
    replay = _post(owner, "/api/projects/TEST-1/inventory-issues", payload, key=key)
    assert issued["id"] == replay["id"]
    assert issued["total_cost_cents"] == 500
    reverse_key = str(uuid4())
    path = f"/api/projects/TEST-1/inventory-issues/{issued['id']}/reverse"
    reversed_issue = _post(
        owner, path, {"expected_revision": 1, "reason": "整单取消"}, key=reverse_key
    )
    replay = _post(
        owner, path, {"expected_revision": 1, "reason": "整单取消"}, key=reverse_key
    )
    assert replay["id"] == reversed_issue["id"]
    for item in (first, second):
        assert (
            owner.get(f"/api/inventory/items/{item['id']}").json()["quantity"]
            == "10.000"
        )
    assert (
        db.execute(
            "SELECT COUNT(*) FROM inventory_movements WHERE source_type='inventory_issue_reversal'"
        ).fetchone()[0]
        == 2
    )
