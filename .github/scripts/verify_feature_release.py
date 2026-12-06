"""v1.2.18：隔离 Windows 升级、采购状态/领用统计/批量领用及真实分发验证。"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import runpy
import shutil
import socket
import sqlite3
import uuid
from contextlib import closing
from io import BytesIO
from pathlib import Path

import httpx
from openpyxl import load_workbook

VERSION = "1.2.18"
BASELINE = "1.2.17"
BASELINE_SHA = "c1cdd2a881048c28d575c11399a0cd2986fcfd81c96bafcb9302dd12f0e85c84"
MIGRATIONS = set()
NEW_TABLES = set()
NEW_COLUMNS = {}


def snapshot(path):
    with closing(sqlite3.connect(path.resolve().as_uri() + "?mode=ro", uri=True)) as db:
        db.execute("BEGIN")
        assert db.execute("PRAGMA integrity_check").fetchone() == ("ok",)
        assert db.execute("PRAGMA foreign_key_check").fetchall() == []
        result = {}
        for (name,) in db.execute("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name"):
            quoted = '"' + name.replace('"', '""') + '"'
            schema = db.execute(f"PRAGMA table_info({quoted})").fetchall()
            result[name] = {"schema": schema, "columns": [r[1] for r in schema],
                            "rows": db.execute(f"SELECT * FROM {quoted}").fetchall()}
        return result


def rows_hash(rows):
    return hashlib.sha256(repr(sorted(map(repr, rows))).encode()).hexdigest()


def migrated(before, after):
    assert set(after) - set(before) == NEW_TABLES
    assert set(before) <= set(after)
    details = {}
    for table, old in before.items():
        new = after[table]
        additions = NEW_COLUMNS.get(table, [])
        extra = {column[0] for column in additions}
        assert set(new["columns"]) - set(old["columns"]) == extra, table
        assert [tuple(row[1:]) for row in new["schema"][len(old["schema"]):]] == additions, table
        for row in new["rows"]:
            for column in extra:
                expected = "regular" if column == "work_type" else None
                assert row[new["columns"].index(column)] == expected, (table, column)
        assert new["schema"][:len(old["schema"])] == old["schema"], table
        indexes = [new["columns"].index(col) for col in old["columns"]]
        projected = [tuple(row[i] for i in indexes) for row in new["rows"]]
        if table == "schema_migrations":
            index = old["columns"].index("version")
            added = {row[index] for row in projected} - {row[index] for row in old["rows"]}
            assert added == MIGRATIONS
            assert len(projected) == len(old["rows"]) + len(MIGRATIONS)
            projected = [row for row in projected if row[index] not in MIGRATIONS]
        assert rows_hash(projected) == rows_hash(old["rows"]), table
        details[table] = {"rows": len(old["rows"]), "before_sha256": rows_hash(old["rows"]),
                          "after_original_columns_sha256": rows_hash(projected)}
    assert all(after[table]["rows"] == [] for table in NEW_TABLES)
    assert before["crew_assignments"]["rows"] and before["labor_entries"]["rows"]
    # 草稿和已确认行均为旧业务事实，已由上面的逐旧列投影完整核对。
    assert before["procurement_lines"]["rows"]
    assert before["payroll_payments"]["rows"] and before["payroll_payment_allocations"]["rows"]
    assert after["accounts"]["rows"] and after["operation_events"]["rows"]
    assert after["procurement_line_order_references"]["rows"]
    return details


def get(client, path):
    response = client.get(path)
    assert response.status_code == 200, (path, response.status_code, response.text)
    return response.json()


def write(client, method, path, payload, status=200):
    response = client.request(method, path, json=payload, headers={"Idempotency-Key": str(uuid.uuid4())})
    assert response.status_code == status, (path, response.status_code, response.text)
    return response.json() if response.content else None


def api_job(h, helpers, action, phase):
    payload = {"job_id": uuid.uuid4().hex} if action == "install" else {}
    result = write(h.client, "POST", "/api/system/updates/" + action, payload, 202)
    if action == "install":
        again = write(h.client, "POST", "/api/system/updates/install", payload, 202)
        assert again["job_id"] == result["job_id"]
        h.observe_worker(result["job_id"])
    result = h.job(result["job_id"], phase)
    def idle():
        assert not (h.root / ".updates/dispatch.json").exists()
    helpers["wait_for"](idle, "update worker exit", 30)
    h.report.setdefault("api_jobs", []).append(result)
    return result


def seed_legacy_labor(h):
    """保证升级前已有非空工价、工时和人工成本快照。"""
    worker = write(h.client, "POST", "/api/workers", {
        "name": "升级前合成施工员", "phone": None, "notes": "历史工资快照保留"}, 201)
    base = "/api/projects/RELEASE-SMOKE"
    assignment = write(h.client, "POST", base + "/crew-assignments", {
        "worker_id": worker["id"], "role": "安装工", "scheduled_start_on": "2026-11-01",
        "scheduled_end_on": "2026-11-02", "pay_basis": "daily", "rate_cents": 30000,
        "notes": None}, 201)
    entry = write(h.client, "POST", base + "/labor-entries", {
        "assignment_id": assignment["id"], "work_date": "2026-11-01",
        "attendance_status": "present", "day_fraction": "0.500", "work_minutes": None,
        "work_summary": "升级前合成施工", "notes": None}, 201)
    assert entry["cost_cents"] == 15000
    h.report["legacy_labor"] = {"worker_id": worker["id"], "entry_id": entry["id"],
                                "cost_cents": entry["cost_cents"]}


def expanded_permissions(owner, requested, *, workflow=True):
    catalog = get(owner, "/api/permissions/catalog")
    entries = catalog["permissions"] if isinstance(catalog, dict) else catalog
    catalog = {item["key"]: item for item in entries}
    keys, pending = set(requested), list(requested)
    while pending:
        item = catalog[pending.pop()]
        for key in item["dependencies"] + (item.get("workflow_dependencies", []) if workflow else []):
            if key not in keys:
                keys.add(key)
                pending.append(key)
    return sorted(keys)


def member_client(owner, name, projects, permissions, *, workflow=True):
    group = write(owner, "POST", "/api/workgroups", {"name": name}, 201)
    group = write(owner, "PUT", f"/api/workgroups/{group['id']}/access", {
        "expected_revision": group["revision"], "project_ids": projects,
        "permission_keys": expanded_permissions(owner, permissions, workflow=workflow)})
    username = "release_" + uuid.uuid4().hex[:12]
    write(owner, "POST", "/api/accounts", {"username": username, "password": "SyntheticPayroll123",
        "display_name": name, "group_id": group["id"]}, 201)
    client = httpx.Client(base_url=str(owner.base_url), timeout=30, trust_env=False,
                         headers={"Origin": str(owner.base_url).rstrip("/")})
    try:
        write(client, "POST", "/api/auth/login", {"username": username, "password": "SyntheticPayroll123"}, 204)
    except BaseException:
        client.close()
        raise
    return client, group


def canonical_response(value):
    """字段脱敏清单表示集合；幂等响应重放可能调整其顺序。"""
    if isinstance(value, dict):
        return {key: sorted(item) if key == "restricted_fields" else canonical_response(item)
                for key, item in value.items()}
    if isinstance(value, list):
        return [canonical_response(item) for item in value]
    return value


def new_features(h):
    """复用已验证的浏览器夹具数值，经过成品 HTTP 路由执行本次功能。"""
    owner = h.client
    codes = ("RELEASE-PAY-A", "RELEASE-PAY-B")
    projects = []
    for code in codes:
        projects.append(write(owner, "POST", "/api/projects", {
            "project_code": code, "company_id": h.workflow_company["id"],
            "name": code, "description": "本批次隔离采购工资验证"}, 201))
    worker = write(owner, "POST", "/api/workers", {
        "name": "成品工资测试施工员", "phone": None, "notes": None}, 201)
    assignments = []
    for index, code in enumerate(codes):
        assignments.append(write(owner, "POST", f"/api/projects/{code}/crew-assignments", {
            "worker_id": worker["id"], "role": "安装电工", "scheduled_start_on": f"2026-11-0{index * 2 + 1}",
            "scheduled_end_on": f"2026-11-0{index * 2 + 2}", "pay_basis": "daily",
            "rate_cents": 30000, "night_shift_rate_cents": 40000,
            "business_trip_rate_cents": 50000, "notes": None}, 201))
    entries = []
    for index, (project, day, kind, fraction) in enumerate([
        (0, "2026-11-01", "regular", "1.000"),
        (0, "2026-11-02", "business_trip", "1.000"),
        (1, "2026-11-03", "night_shift", "1.000"),
        (1, "2026-11-04", "regular", "0.500"),
    ]):
        entry = write(owner, "POST", f"/api/projects/{codes[project]}/labor-entries", {
            "assignment_id": assignments[project]["id"], "work_date": day,
            "attendance_status": "present", "work_type": kind, "day_fraction": fraction,
            "work_minutes": None, "work_summary": "成品工资验证施工", "notes": None}, 201)
        assert entry["cost_cents"] == (30000, 50000, 40000, 15000)[index]
        entries.append(entry)
    payroll_path = f"/api/payroll/workers/{worker['id']}"
    permissions = {"payroll.view", "payroll.pay", "payroll.initialize", "payroll.reverse",
                   "procurement.lines.export", "procurement.lines.import", "procurement.lines.create",
                   "sensitive.procurement_prices"}
    member, group = member_client(owner, "成品合成财务", [p["id"] for p in projects], permissions)
    paths = [payroll_path, payroll_path + "/entries", payroll_path + "/payments"]
    with closing(member):
        summary = get(member, payroll_path)["summary"]
        assert summary["earned_cents"] == 135000 and summary["paid_cents"] == 0
        assert (summary["regular_wage_cents"], summary["business_trip_wage_cents"],
                summary["night_shift_wage_cents"]) == (45000, 50000, 40000)
        assert (summary["day_milli"], summary["attendance_days"],
                summary["business_trip_days"], summary["night_shift_days"]) == (3500, 4, 1, 1)
        # 零元期初也可登记；冲销后再按已核对的累计事实重新启用。
        zero = write(member, "POST", payroll_path + "/opening", {
            "cutoff_on": "2026-11-30", "amount_cents": 0, "notes": "合成零元期初"}, 201)
        reversed_zero = write(member, "POST", f"/api/payroll/payments/{zero['id']}/void", {
            "expected_revision": zero["revision"], "reason": "核对后重录合成累计"})
        assert reversed_zero["status"] == "voided" and reversed_zero["amount_cents"] == 0
        opening = write(member, "POST", payroll_path + "/opening", {
            "cutoff_on": "2026-11-30", "amount_cents": 45000, "notes": "合成纸账已核对"}, 201)
        assert opening["paid_on"] is None and opening["payment_method"] is None
        proposed = write(member, "POST", payroll_path + "/preview", {
            "amount_cents": 50000, "from_date": None, "to_date": None, "project_code": None})
        assert proposed["available_cents"] == 90000
        body = {"paid_on": "2026-12-05", "amount_cents": 50000,
                "payment_method": "bank_transfer", "notes": "成品跨项目付款私有备注",
                "allocations": [
                    {"entry_id": entries[1]["id"], "expected_revision": entries[1]["revision"], "amount_cents": 20000},
                    {"entry_id": entries[2]["id"], "expected_revision": entries[2]["revision"], "amount_cents": 30000},
                ]}
        key = {"Idempotency-Key": str(uuid.uuid4())}
        response = member.post(payroll_path + "/payments", json=body, headers=key)
        assert response.status_code == 201, response.text
        payment = response.json()
        repeated = member.post(payroll_path + "/payments", json=body, headers=key)
        assert repeated.status_code == 201 and repeated.json() == payment
        assert payment["actor_name"] == "成品合成财务"
        summary = get(member, payroll_path)["summary"]
        assert (summary["earned_cents"], summary["paid_cents"], summary["unpaid_cents"],
                summary["credit_cents"]) == (135000, 95000, 40000, 0)
        audit_path = f"/api/operation-history/payroll_payment/{payment['id']}"
        history = get(member, audit_path)["items"]
        assert len(history) == 1 and history[0]["action"] == "payroll.pay"
        assert history[0]["actor_name"] == "成品合成财务"
        paths.append(audit_path)
        current_entries = get(owner, payroll_path + "/entries")["items"]
        assert sum(row["cost_cents"] for row in current_entries) == 135000

        source_lists = []
        for index, name in enumerate(("成品电气清单", "成品辅材清单")):
            base = f"/api/projects/{codes[0]}/procurement-lists"
            listing = write(member, "POST", base, {"name": name, "notes": "可跨项目复用"}, 201)
            line = write(member, "POST", f"{base}/{listing['id']}/lines", {
                "sequence_no": 1, "category": "电气", "name": f"合成物料{index + 1}",
                "brand": None, "model": None, "specification": None, "unit": "PCS",
                "quantity": "5.000", "unit_cost_cents": 1000 + index * 1500,
                "quoted_unit_price_cents": 1500 + index * 1500}, 201)
            source_lists.append((listing, line))
        export_path = f"/api/projects/{codes[0]}/procurement-list-export.xlsx"
        exported = member.get(export_path)
        assert exported.status_code == 200, exported.text
        book = load_workbook(BytesIO(exported.content))
        assert book.active.max_row == 3
        assert [book.active.cell(row, 12).value for row in (2, 3)] == [item[0]["name"] for item in source_lists]
        book.active["I2"], book.active["J2"] = "21.35", "30.01"
        stream = BytesIO()
        book.save(stream)
        book.close()
        (h.output / "procurement-export.xlsx").write_bytes(exported.content)
        (h.output / "procurement-edited.xlsx").write_bytes(stream.getvalue())
        imported = member.post(f"/api/projects/{codes[1]}/procurement-imports/preview",
            headers={"Idempotency-Key": str(uuid.uuid4())},
            files={"file": ("synthetic-edited.xlsx", stream.getvalue())})
        assert imported.status_code == 201, imported.text
        preview = imported.json()
        assert preview["errors"] == [] and len(preview["lists"]) == 2
        confirmation_path = f"/api/projects/{codes[1]}/procurement-imports/{preview['id']}/confirm"
        confirm_key = {"Idempotency-Key": str(uuid.uuid4())}
        confirmed = member.post(confirmation_path, headers=confirm_key, json={"expected_revision": preview["revision"]})
        assert confirmed.status_code == 201, confirmed.text
        repeated_import = member.post(confirmation_path, headers=confirm_key, json={"expected_revision": preview["revision"]})
        assert repeated_import.status_code == 201, repeated_import.text
        assert canonical_response(repeated_import.json()) == canonical_response(confirmed.json())
        targets = confirmed.json()["procurement_lists"]
        assert [item["name"] for item in targets] == [item[0]["name"] for item in source_lists]
        assert all(item["status"] == "draft" and item["confirmed_at"] is None for item in targets)
        assert all(row["confirmation_status"] == "draft" for item in targets for row in item["lines"])
        # 导入成员没有付款/采购单查看权限；由主账号核对未生成财务事实。
        owner_targets = [get(owner, f"/api/projects/{codes[1]}/procurement-lists/{item['id']}") for item in targets]
        assert all(row["ordered_quantity"] == "0.000" and row["paid_amount_cents"] == 0
                   for item in owner_targets for row in item["lines"])
        assert (targets[0]["lines"][0]["unit_cost_cents"], targets[0]["lines"][0]["quoted_unit_price_cents"]) == (2135, 3001)
        assert {item["id"] for item in targets}.isdisjoint(item[0]["id"] for item in source_lists)
        source_path = f"/api/projects/{codes[0]}/procurement-lists/{source_lists[0][0]['id']}"
        assert get(member, source_path)["lines"][0]["unit_cost_cents"] == 1000
        paths.extend([source_path, *(f"/api/projects/{codes[1]}/procurement-lists/{item['id']}" for item in targets)])

        limited, _ = member_client(owner, "成品单项目财务", [projects[0]["id"]], permissions)
        with closing(limited):
            assert limited.get(f"/api/projects/{codes[1]}/procurement-list-export.xlsx").status_code == 403
            assert limited.get(payroll_path + f"?project_code={codes[1]}").status_code == 403
            visible = next(row for row in get(limited, payroll_path + "/payments")["items"] if row["id"] == payment["id"])
            assert visible["amount_cents"] == 20000 and visible["partially_visible"] is True
            assert visible["notes"] is None and codes[1] not in str(visible)
            assert limited.get(audit_path).status_code == 403
            denied = limited.post(f"/api/payroll/payments/{payment['id']}/void",
                headers={"Idempotency-Key": str(uuid.uuid4())}, json={"expected_revision": payment["revision"], "reason": "越权验证"})
            assert denied.status_code == 403
        no_salary, _ = member_client(owner, "成品无敏感权限", [projects[0]["id"]],
                                    {"workforce.view", "procurement.lines.export", "projects.view"}, workflow=False)
        with closing(no_salary):
            assert no_salary.get("/api/payroll/workers").status_code == 403
            assert no_salary.get(export_path).status_code == 403
        # 同一会话撤权后，不得借已完成请求的幂等结果继续读取工资事实。
        write(owner, "PUT", f"/api/workgroups/{group['id']}/access", {
            "expected_revision": group["revision"], "project_ids": [p["id"] for p in projects],
            "permission_keys": expanded_permissions(owner, {"workforce.view"})})
        assert member.post(payroll_path + "/payments", json=body, headers=key).status_code == 403
        assert member.get("/api/payroll/workers").status_code == 403
    for route in ("/payroll", f"/payroll/workers/{worker['id']}"):
        response = owner.get(route, headers={"Accept": "text/html"})
        assert response.status_code == 200 and '<div id="app">' in response.text
    h.report["v1216_features"] = {"worker_id": worker["id"], "summary": summary,
        "opening_id": opening["id"], "payment_id": payment["id"],
        "member_payment_and_idempotency": True, "scoped_payment_redaction": True,
        "revoked_replay_denied": True, "procurement_import_ids": [item["id"] for item in targets],
        "source_prices_preserved": True, "imported_prices": [2135, 3001]}
    h.checked("packaged special labor rates, zero/opening reversal, historical opening, cross-project settlement, audit, idempotency, permissions and Excel export/edit/import pass")
    return {path: get(owner, path) for path in paths}


def procurement_inventory_features(h):
    """仅在升级后验证新接口，普通工作组通过真实成品 HTTP 路由操作。"""
    owner = h.client
    projects = [write(owner, "POST", "/api/projects", {
        "project_code": code, "company_id": h.workflow_company["id"], "name": code,
        "description": "本批次隔离采购状态与领用验证"}, 201)
        for code in ("RELEASE-MATERIAL-A", "RELEASE-MATERIAL-B")]
    base = "/api/projects/RELEASE-MATERIAL-A"
    other = "/api/projects/RELEASE-MATERIAL-B"
    permission_keys = {"projects.view", "inventory.manage", "inventory.shared.view",
                       "procurement.orders.view", "procurement.payments.register",
                       "procurement.invoices.register", "sensitive.procurement_prices"}
    member, group = member_client(owner, "成品合成仓管", [projects[0]["id"]], permission_keys)
    assert "dispatches.view" not in group["permission_keys"]
    paths = [base + "/purchase-orders", base + "/inventory-usage",
             base + "/inventory-usage?view=details"]
    with closing(member):
        listing = write(owner, "POST", base + "/procurement-lists", {"name": "成品状态清单", "notes": None}, 201)
        expected = {}
        for number, (name, paid, invoiced) in enumerate([
            ("UNPAID", 0, 0), ("PARTIAL", 3000, 4000), ("FULL", 10000, 10000), ("CANCELLED", 0, 0),
        ], 1):
            line = write(owner, "POST", f"{base}/procurement-lists/{listing['id']}/lines", {
                "sequence_no": number, "category": "验证", "name": name, "specification": None,
                "brand": None, "model": None, "quantity": "10.000", "unit": "PCS",
                "unit_cost_cents": 1000, "quoted_unit_price_cents": 1500}, 201)
            write(owner, "POST", f"{base}/procurement-lists/{listing['id']}/lines/{line['id']}/confirm",
                  {"expected_revision": line["revision"]})
            order = write(owner, "POST", base + "/purchase-orders", {
                "order_no": "RELEASE_" + name, "supplier_company_id": h.workflow_company["id"],
                "ordered_on": "2026-12-06", "expected_delivery_on": None, "notes": None,
                "document_version_ids": [], "lines": [{"procurement_line_id": line["id"],
                    "quantity": "10.000", "unit_cost_cents": 1000, "overage_reason": None}]}, 201)
            path = f"{base}/purchase-orders/{order['id']}"
            order = write(owner, "POST", path + ("/cancel" if name == "CANCELLED" else "/confirm"),
                          {"expected_revision": order["revision"], **({"reason": "合成取消"} if name == "CANCELLED" else {})})
            if paid:
                write(member, "POST", path + "/supplier-payments", {
                    "paid_on": "2026-12-06", "amount_cents": paid, "payment_method": "转账",
                    "reference_no": None, "notes": None,
                    "allocations": [{"purchase_order_line_id": order["lines"][0]["id"], "amount_cents": paid}]}, 201)
            if invoiced:
                write(member, "POST", path + "/supplier-invoices", {
                    "invoice_no": "RELEASE_INV_" + name, "invoiced_on": "2026-12-06",
                    "amount_cents": invoiced, "document_version_ids": [],
                    "allocations": [{"purchase_order_line_id": order["lines"][0]["id"], "amount_cents": invoiced}]}, 201)
            expected[order["id"]] = (name, paid, invoiced)
        states = {"UNPAID": ("unpaid", "not_invoiced"), "PARTIAL": ("partial", "partial"),
                  "FULL": ("paid", "invoiced"), "CANCELLED": ("cancelled", "cancelled")}
        for row in get(member, base + "/purchase-orders")["items"]:
            name, paid, invoiced = expected[row["id"]]
            assert (row["payment_status"], row["invoice_status"]) == states[name]
            assert (row["paid_amount_cents"], row["invoiced_amount_cents"]) == (paid, invoiced)
            assert row["unpaid_amount_cents"] == (0 if name == "CANCELLED" else 10000 - paid)
            assert row["uninvoiced_amount_cents"] == (0 if name == "CANCELLED" else 10000 - invoiced)
        for filter_key, value, name in (("payment_status", "partial", "PARTIAL"),
                                        ("invoice_status", "invoiced", "FULL")):
            filtered = get(member, f"{base}/purchase-orders?{filter_key}={value}&page_size=1")
            assert filtered["total"] == 1 and filtered["items"][0]["order_no"] == "RELEASE_" + name
        materials = [write(owner, "POST", "/api/inventory/items", {
            "name": name, "brand": "合成", "model": "TEST", "specification": None,
            "unit": "PCS", "notes": None, "opening_quantity": "10.000",
            "opening_unit_cost_cents": price}, 201) for name, price in (("=1+2", 100), ("成品电缆", 200))]
        item_paths = [f"/api/inventory/items/{item['id']}" for item in materials]
        initial = [get(owner, path) for path in item_paths]
        body = {"issued_on": "2026-12-06", "worker_id": None, "notes": "=成品批量领用",
                "lines": [{"inventory_item_id": item["id"], "procurement_line_id": None,
                           "quantity": quantity} for item, quantity in zip(materials, ("2.000", "999.000"))]}
        failed = member.post(base + "/inventory-issues", json=body, headers={"Idempotency-Key": str(uuid.uuid4())})
        assert failed.status_code == 409, failed.text
        assert [get(owner, path) for path in item_paths] == initial
        assert get(member, base + "/inventory-usage")["totals"]["line_count"] == 0
        body["lines"][1]["quantity"] = "3.000"
        key = {"Idempotency-Key": str(uuid.uuid4())}
        created = member.post(base + "/inventory-issues", json=body, headers=key)
        assert created.status_code == 201, created.text
        issued = created.json()
        repeated = member.post(base + "/inventory-issues", json=body, headers=key)
        assert repeated.status_code == 201 and canonical_response(repeated.json()) == canonical_response(issued)
        assert [get(owner, path)["quantity"] for path in item_paths] == ["8.000", "7.000"]
        assert issued["total_cost_cents"] == 800 and len(issued["lines"]) == 2
        write(owner, "POST", "/api/inventory/adjustments", {
            "item_id": materials[0]["id"], "quantity_delta": "2.000", "unit_cost_cents": 1000,
            "reason": "合成后续高价入库", "occurred_on": "2026-12-06"}, 201)
        assert get(owner, item_paths[0])["average_unit_cost_cents"] == 280
        snapshot_after_adjustment = [get(owner, path) for path in item_paths]
        second = write(member, "POST", base + "/inventory-issues", {
            **body, "lines": [{**line, "quantity": "1.000"} for line in body["lines"]]}, 201)
        preview = get(member, f"{base}/inventory-usage?view=details&issue_id={second['id']}")
        assert preview["total"] == 2 and {r["inventory_item_id"] for r in preview["items"]} == {i["id"] for i in materials}
        assert second["total_cost_cents"] == 480
        write(member, "POST", f"{base}/inventory-issues/{second['id']}/reverse",
              {"expected_revision": second["revision"], "reason": "成品整单冲销验证"})
        restored = [get(owner, path) for path in item_paths]
        for old, current in zip(snapshot_after_adjustment, restored):
            assert (current["quantity"], current["inventory_value_cents"]) == (old["quantity"], old["inventory_value_cents"])
        summary = get(member, base + "/inventory-usage")
        assert summary["totals"] == {"material_count": 2, "issue_count": 2, "line_count": 4,
                                     "gross_value_cents": 1280, "reversed_value_cents": 480, "net_value_cents": 800}
        rows = get(member, f"{base}/inventory-usage?view=details&issue_id={issued['id']}")["items"]
        assert len(rows) == 2 and all(r["actor_name"] == "成品合成仓管" for r in rows)
        assert all(r["procurement_line_id"] is None and r["worker_id"] is None for r in rows)
        assert next(r for r in rows if r["inventory_item_id"] == materials[0]["id"])["unit_cost_cents"] == "100.00"
        assert get(member, base + "/inventory-usage?view=details&status=reversed")["total"] == 2
        excel = member.get(base + "/inventory-usage/export.xlsx?page_size=1")
        assert excel.status_code == 200, excel.text
        book = load_workbook(BytesIO(excel.content))
        assert book.sheetnames == ["物料汇总", "领用明细"]
        assert book.worksheets[0].max_row == 3 and book.worksheets[1].max_row == 5
        assert sum(book.worksheets[0].cell(r, 15).value for r in (2, 3)) == 8
        assert book.worksheets[0]["D2"].data_type == "s"
        assert all(book.worksheets[1].cell(r, 18).value == "成品合成仓管" for r in range(2, 6))
        book.close()
        (h.output / "inventory-usage.xlsx").write_bytes(excel.content)
        assert member.get(other + "/inventory-usage").status_code == 403
        assert member.get(other + "/inventory-usage/export.xlsx").status_code == 403
        assert member.post(other + "/inventory-issues", json=body,
                           headers={"Idempotency-Key": str(uuid.uuid4())}).status_code == 403
        no_prices, _ = member_client(owner, "成品无成本仓管", [projects[0]["id"]],
            {"projects.view", "inventory.view", "inventory.shared.view", "procurement.orders.view",
             "procurement.payments.view", "procurement.invoices.view"}, workflow=False)
        with closing(no_prices):
            hidden = get(no_prices, base + "/inventory-usage")
            assert hidden["totals"]["net_value_cents"] is None
            assert all(row["net_value_cents"] is None for row in hidden["items"])
            hidden_excel = no_prices.get(base + "/inventory-usage/export.xlsx")
            assert hidden_excel.status_code == 200
            hidden_book = load_workbook(BytesIO(hidden_excel.content))
            assert all(hidden_book.worksheets[0].cell(row, column).value is None
                       for row in (2, 3) for column in (13, 14, 15))
            hidden_book.close()
            hidden_orders = get(no_prices, base + "/purchase-orders")["items"]
            assert all(row["paid_amount_cents"] is None and row["unpaid_amount_cents"] is None for row in hidden_orders)
            assert any(row["payment_status"] == "partial" for row in hidden_orders)
    h.report["procurement_inventory"] = {
        "ordinary_group_operations": True, "no_dispatch_permission_needed": True,
        "order_payment_and_invoice_states": True, "state_filters": True,
        "failed_batch_atomic": True, "batch_idempotency": True, "whole_issue_reversal": True,
        "frozen_historical_cost": True, "scoped_access_and_price_redaction": True,
        "excel_all_rows": True, "net_value_cents": 800, "issue_ids": [issued["id"], second["id"]],
    }
    h.checked("packaged procurement states/filters, ordinary-group batch issue atomicity/idempotency, frozen-cost usage/export, whole reversal and permissions pass")
    return {path: get(owner, path) for path in paths + item_paths}


ACTIONS = {"procurement.orders.create", "procurement.orders.edit", "procurement.orders.confirm",
           "procurement.receipts.register", "procurement.payments.register", "procurement.invoices.register"}
OLD_KEYS = ACTIONS | {"procurement.orders.view", "procurement.receipts.view", "procurement.payments.view",
                      "procurement.invoices.view", "inventory.view"}


def seed_old_group(h):
    owner = h.client
    company = write(owner, "POST", "/api/companies", {"name":"权限链路供应商",
        **dict.fromkeys(("taxpayer_id","registered_address","registered_phone","bank_name","bank_account","notes"))}, 201)
    write(owner, "POST", "/api/projects", {"project_code":"WORKFLOW-SMOKE","company_id":company["id"],
        "name":"权限链路项目","description":"仅使用合成数据"}, 201)
    h.workflow_company = company
    project = get(owner, "/api/projects/WORKFLOW-SMOKE")
    group = write(owner, "POST", "/api/workgroups", {"name": "升级前采购组"}, 201)
    group = write(owner, "PUT", f"/api/workgroups/{group['id']}/access", {
        "expected_revision": group["revision"], "project_ids": [project["id"]], "permission_keys": sorted(OLD_KEYS)})
    write(owner, "POST", "/api/accounts", {"username": "workflow_buyer", "password": "SyntheticBuyer123",
        "display_name": "合成采购员", "group_id": group["id"]}, 201)
    h.workflow_group = group
    h.workflow_project = project


def mirror_check_result(logs):
    """仅解释一次已成功结束的检查日志，不将旧更新器回退混入新检查。"""
    if "蓝奏检查失败" in logs or "蓝奏暂不可用" in logs:
        return "fallback"
    if "正在从蓝奏检查正式版本" in logs:
        return "parsed"
    return "unknown"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("source", "output", "candidate", "baseline"):
        parser.add_argument("--" + name, type=Path, required=True)
    parser.add_argument("--batch", type=Path, required=True)
    parser.add_argument("--version", default=VERSION)
    parser.add_argument("--offline", action="store_true")
    parser.add_argument("--test-updater", type=Path)
    args = parser.parse_args()
    assert os.name == "nt" and args.version == VERSION
    batch = args.batch.resolve()
    if not __debug__:
        raise RuntimeError("Assertions must be enabled")
    if args.offline and args.test_updater is None:
        parser.error("--offline requires --test-updater")
    assert args.output.resolve().is_relative_to(batch) and args.output.resolve().relative_to(batch).parts[0] in {"candidate", "validation"}
    helpers = runpy.run_path(str(args.source / ".github/scripts/singlefile_upgrade_smoke.py"))
    h = helpers["Harness"](args)
    h.report.update(source=f"isolated synthetic {BASELINE} -> {VERSION} upgrade", full_regression_run=False,
                    network_mode="controlled local candidate" if args.offline else "direct public distribution")
    try:
        manifest_path = args.candidate / "update-manifest-singlefile.json"
        manifest = json.loads(manifest_path.read_text("utf-8"))
        archive = args.candidate / "SunYu_ERP-windows-x64.zip"
        assert manifest["version"] == VERSION
        assert helpers["digest"](archive) == manifest["archive"]["sha256"]
        assert helpers["digest"](args.baseline) == BASELINE_SHA
        helpers["extract"](args.baseline, h.root, set(helpers["PACKAGE"]["PACKAGE_FILES"]))
        h.report["baseline_archive_sha256"] = BASELINE_SHA
        h.report["initial_updater_sha256"] = helpers["digest"](h.root / "update.exe")
        with socket.socket() as listener:
            listener.bind(("127.0.0.1", 0))
            h.port = listener.getsockname()[1]
        h.config = json.dumps({"host": "127.0.0.1", "port": h.port, "data_dir": "客户数据/DATA",
                               "backup_enabled": False, "session_secret": uuid.uuid4().hex}, ensure_ascii=False).encode()
        (h.root / "config.json").write_bytes(h.config)
        h.client = httpx.Client(base_url=f"http://127.0.0.1:{h.port}", timeout=15, trust_env=False,
                               headers={"Origin": f"http://127.0.0.1:{h.port}"})
        h.first = h.spawn(h.root / "SunYu_ERP.exe", [], "old-version")
        h.health(BASELINE)
        h.state = helpers["BUSINESS"]["seed"](h.client)
        helpers["BUSINESS"]["verify"](h.client, h.state)
        response = h.client.post("/api/projects/RELEASE-SMOKE/documents", headers={"Idempotency-Key": str(uuid.uuid4())},
            data={"category": "contract", "title": "升级保留附件"},
            files={"file": ("中文测试合同.pdf", b"%PDF-1.4\nfixture\n%%EOF", "application/pdf")})
        assert response.status_code == 201, response.text
        doc = response.json()
        h.document_path = f"/api/projects/RELEASE-SMOKE/documents/{doc['id']}/versions/{doc['versions'][0]['id']}/download"
        h.attachment = h.client.get(h.document_path).content
        h.cookie = dict(h.client.cookies)
        seed_old_group(h)
        seed_legacy_labor(h)
        feature_snapshot = new_features(h)
        (h.root / ".updates").mkdir(exist_ok=True)
        (h.root / ".updates/customer-note.txt").write_text("preserve unknown file")
        db = h.root / "客户数据/DATA/iapm.sqlite"
        before = snapshot(db)
        h.checked(f"official {BASELINE} starts with existing payroll/opening/payment/imported draft lists, procurement ledger and attachment")
        if args.offline:
            h.test_updater = args.test_updater.resolve()
            shutil.copyfile(h.test_updater, h.root / "update.exe")
            h.update(manifest_path, archive, duplicate=True, observe=True, entry=h.root / "update.exe")
        else:
            checked = api_job(h, helpers, "check", "available")
            assert checked["latest_version"] == VERSION and checked["current_version"] == BASELINE
            assert checked["update_available"] and not checked["error"]
            assert get(h.client, "/api/system/updates")["can_install"]
            api_job(h, helpers, "install", "success")
        h.health(VERSION)
        for name, expected in manifest["files"].items():
            assert helpers["digest"](h.root / name) == expected
        after = snapshot(db)
        h.report["database_legacy_comparison"] = migrated(before, after)
        h.report["database_legacy_preserved"] = True
        h.report["database_before"] = {name: rows_hash(row["rows"]) for name, row in before.items()}
        h.preserved()
        assert get(h.client, "/api/auth/session")["user"]["is_owner"]
        h.report["existing_account_auth_preserved"] = True
        h.report["config_sha256"] = hashlib.sha256(h.config).hexdigest()
        h.report["attachment_sha256"] = hashlib.sha256(h.attachment).hexdigest()
        h.checked("upgrade preserves all old table columns/rows, money, inventory, config and attachment; existing owner login, accounts, workgroups and old grants remain intact")
        assert {path: get(h.client, path) for path in feature_snapshot} == feature_snapshot
        h.report["feature_upgrade_preserved"] = True
        h.report["feature_api_before_sha256"] = hashlib.sha256(
            json.dumps(feature_snapshot, sort_keys=True, ensure_ascii=False).encode("utf-8")).hexdigest()
        h.checked("existing payroll, opening/payment allocations, imported draft lists and audit API snapshots are unchanged after upgrade")
        feature_snapshot.update(procurement_inventory_features(h))
        stable = snapshot(db)
        h.stop_service()
        h.spawn(h.root / "SunYu_ERP.exe", [], "restart")
        health = h.health(VERSION)
        restarted = snapshot(db)
        assert restarted == stable, "restart changed persisted database"
        h.preserved()
        assert {path: get(h.client, path) for path in feature_snapshot} == feature_snapshot
        h.report["feature_restart_preserved"] = True
        h.report["database_after"] = {name: rows_hash(row["rows"]) for name, row in restarted.items()}
        index = h.client.get("/")
        assert index.status_code == 200 and '<div id="app">' in index.text
        assets = re.findall(r'(?:src|href)="([^\"]+\.(?:js|css))"', index.text)
        assert any(path.endswith(".js") for path in assets)
        assert any(path.endswith(".css") for path in assets)
        served = {}
        for asset in assets:
            assert asset.startswith("/assets/"), asset
            response = h.client.get(asset)
            assert response.status_code == 200 and len(response.content) > 100
            assert "text/html" not in response.headers.get("content-type", "")
            served[asset] = hashlib.sha256(response.content).hexdigest()
        local_assets = [path for path in (args.source / "frontend/dist/assets").glob("*")
                        if path.suffix in {".js", ".css"}]
        if args.offline:
            assert local_assets, "Candidate must compare the local frontend build"
        for path in local_assets:
            response = h.client.get("/assets/" + path.name)
            assert response.status_code == 200 and hashlib.sha256(response.content).hexdigest() == helpers["digest"](path)
        h.report["frontend_assets"] = {
            "mode": "local build hash comparison" if local_assets else "packaged HTML references HTTP validation",
            "local_hash_compared_count": len(local_assets), "served_sha256": served,
        }
        duplicate = h.spawn(h.root / "SunYu_ERP.exe", [], "duplicate-start")
        assert duplicate.wait(timeout=30) == 0 and h.health(VERSION)["pid"] == health["pid"]
        h.checked("restart preserves complete database and feature API snapshots; packaged HTML/JS/CSS load; duplicate EXE does not start another service")
        if not args.offline:
            paths = [*(h.root / ".updates/logs").glob("*"), h.root / ".updates/updater.log"]
            before_check_logs = {p: p.read_bytes() for p in paths if p.is_file()}
            upgrade_logs = "\n".join(content.decode("utf-8", errors="replace")
                                     for content in before_check_logs.values())
            assert "正在从蓝奏检查正式版本" in upgrade_logs
            used_mirror = "正在从蓝奏下载并校验" in upgrade_logs and "蓝奏下载未完成" not in upgrade_logs
            fallback = "蓝奏暂不可用" in upgrade_logs or "蓝奏下载未完成" in upgrade_logs
            h.report["distribution_channel"] = "lanzou" if used_mirror else "github" if fallback else "unknown"
            h.report["upgrade_updater_version"] = BASELINE
            h.report["mirror_path_verified"] = used_mirror
            h.report["distribution_fallback_observed"] = fallback
            check = api_job(h, helpers, "check", "idle")
            assert check["current_version"] == check["latest_version"] == VERSION and not check["error"]
            paths = [*(h.root / ".updates/logs").glob("*"), h.root / ".updates/updater.log"]
            current_check_parts = []
            complete_logs = True
            for path in paths:
                if not path.is_file():
                    continue
                current = path.read_bytes()
                previous = before_check_logs.get(path, b"")
                if not current.startswith(previous):
                    complete_logs = False
                    continue
                current_check_parts.append(current[len(previous):].decode("utf-8", errors="replace"))
            current_check_logs = "\n".join(current_check_parts)
            (h.output / "new-updater-check.log").write_text(current_check_logs, encoding="utf-8")
            h.report["current_updater_mirror_check"] = {
                "version": VERSION,
                "status": mirror_check_result(current_check_logs) if complete_logs else "unknown",
                "archive_download_verified": False,
                "note": "本次只检查蓝奏清单；新更新器整包蓝奏下载及生产 EXE 哈希另由本机验证",
            }
            h.checked("original updater installs published package via the recorded channel; new updater check has separate manifest evidence and does not claim an unperformed archive download")
        h.report.update(status="passed", archive_sha256=helpers["digest"](archive),
                        main_sha256=manifest["files"]["SunYu_ERP.exe"], updater_sha256=manifest["files"]["update.exe"])
    except BaseException as error:
        h.report.update(status="failed", error=repr(error))
        raise
    finally:
        h.close()


if __name__ == "__main__":
    main()
