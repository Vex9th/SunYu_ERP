from uuid import uuid4

from backend.tests.features.test_business_access import business as _business
from backend.tests.features.test_business_access import member
from backend.tests.features.test_procurement_extensions import _line_payload
from backend.tests.features.test_procurement_roundtrip import (
    create_list,
    post,
    preview,
    workbook_bytes,
)

business = _business


def test_procurement_export_requires_export_and_price_permission_and_project_scope(business):
    owner, _, _ = business
    create_list(owner, "TEST-1", "允许项目", [_line_payload()])
    create_list(owner, "TEST-2", "保密项目", [_line_payload()])
    endpoint = "/api/projects/TEST-1/procurement-list-export.xlsx"
    for index, permissions in enumerate([
        ["projects.view", "procurement.lines.view", "procurement.lines.export"],
        ["projects.view", "procurement.lines.view", "sensitive.procurement_prices"],
    ]):
        buyer, _, _ = member(business, permissions, username=f"blocked{index}")
        try:
            assert buyer.get(endpoint).status_code == 403
        finally:
            buyer.close()
    buyer, _, _ = member(business, ["projects.view", "procurement.lines.view", "procurement.lines.export", "sensitive.procurement_prices"])
    try:
        assert buyer.get(endpoint).status_code == 200
        assert buyer.get("/api/projects/TEST-2/procurement-list-export.xlsx").status_code == 403
    finally:
        buyer.close()


def test_grouped_import_full_app_returns_all_drafts_and_rechecks_prices(business):
    owner, _, db = business
    content = workbook_bytes([
        [1, "电气", "甲项", None, None, None, "1", "PCS", "999.99", "1234.56", "A", "清单甲", None],
        [1, "电气", "乙项", None, None, None, "1", "PCS", "1", "2", "B", "清单乙", None],
    ])
    data = preview(owner, "TEST-1", content).json()
    buyer, _, _ = member(business, ["projects.view", "procurement.lines.view", "procurement.lines.import", "procurement.lines.create"])
    try:
        denied = buyer.post(f"/api/projects/TEST-1/procurement-imports/{data['id']}/confirm",
                            headers={"Idempotency-Key": str(uuid4())}, json={"expected_revision": 1})
        assert denied.status_code == 403
        assert db.execute("SELECT COUNT(*) FROM procurement_lists").fetchone()[0] == 0
        confirmed = post(owner, f"/api/projects/TEST-1/procurement-imports/{data['id']}/confirm", {"expected_revision": 1})
        assert [item["name"] for item in confirmed["procurement_lists"]] == ["清单甲", "清单乙"]
        assert confirmed["procurement_lists"][0]["lines"][0]["unit_cost_cents"] == 99999
        for item in confirmed["procurement_lists"]:
            history = owner.get(f"/api/operation-history/procurement_list/{item['id']}?limit=50")
            assert history.status_code == 200, history.text
            assert any(event["action"] == "procurement.lines.import" for event in history.json()["items"])
    finally:
        buyer.close()
