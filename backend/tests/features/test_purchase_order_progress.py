from __future__ import annotations

from pathlib import Path
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient

from backend.tests.features.test_procurement_extensions import (
    Harness,
    _build_harness,
    _create_confirmed_list,
    _create_confirmed_order,
)


def post(client: TestClient, path: str, payload: dict) -> dict:
    response = client.post(path, json=payload, headers={"Idempotency-Key": str(uuid4())})
    assert response.status_code in (200, 201), response.text
    return response.json()


def record(client: TestClient, harness: Harness, order: dict, kind: str, amount: int) -> dict:
    payload = {
        "amount_cents": amount,
        "allocations": [{"purchase_order_line_id": order["lines"][0]["id"], "amount_cents": amount}],
    }
    if kind == "payments":
        payload.update(paid_on="2026-08-31", payment_method="银行转账", reference_no=None, notes=None)
    else:
        payload.update(invoice_no=str(uuid4()), invoiced_on="2026-08-31", document_version_ids=[])
    return post(client, f"/api/projects/{harness.project_code}/purchase-orders/{order['id']}/supplier-{kind}", payload)


def progress(client: TestClient, harness: Harness) -> dict:
    response = client.get(f"/api/projects/{harness.project_code}/purchase-orders")
    assert response.status_code == 200, response.text
    return response.json()["items"][0]


@pytest.mark.parametrize("kind,status_field,remaining,zero,complete", [
    ("payments", "payment_status", "unpaid_amount_cents", "unpaid", "paid"),
    ("invoices", "invoice_status", "uninvoiced_amount_cents", "not_invoiced", "invoiced"),
])
def test_order_progress_tracks_active_records_and_reversals(
    tmp_path: Path, kind: str, status_field: str, remaining: str, zero: str, complete: str,
) -> None:
    harness = _build_harness(tmp_path)
    with harness.client() as client:
        order = _create_confirmed_order(client, harness)
        assert progress(client, harness).get(status_field) == zero
        first = record(client, harness, order, kind, 2000)
        assert progress(client, harness)[status_field] == "partial"
        assert progress(client, harness)[remaining] == 3000
        second = record(client, harness, order, kind, 3000)
        assert progress(client, harness)[status_field] == complete
        assert progress(client, harness)[remaining] == 0
        post(client, f"/api/projects/{harness.project_code}/supplier-{kind}/{second['id']}/reverse", {"reason": "重复登记", "expected_revision": second["revision"]})
        assert progress(client, harness)[status_field] == "partial"
        assert progress(client, harness)[remaining] == 3000
        post(client, f"/api/projects/{harness.project_code}/supplier-{kind}/{first['id']}/reverse", {"reason": "登记错误", "expected_revision": first["revision"]})
        assert progress(client, harness)[status_field] == zero
        assert progress(client, harness)[remaining] == 5000


def test_progress_filters_all_orders_before_pagination_and_excludes_nonpayable_orders(tmp_path: Path) -> None:
    harness = _build_harness(tmp_path)
    endpoint = f"/api/projects/{harness.project_code}/purchase-orders"
    with harness.client() as client:
        procurement_list = _create_confirmed_list(client, harness.project_code)
        orders = {}
        for name in ("unpaid-old", "unpaid-new", "partial", "complete", "draft", "cancelled", "zero"):
            order = post(client, endpoint, {
                "order_no": name,
                "supplier_company_id": harness.supplier_company_id,
                "ordered_on": "2026-08-31", "expected_delivery_on": None,
                "notes": None, "document_version_ids": [], "tax_rate_bps": 1300,
                "lines": [{"procurement_line_id": procurement_list["lines"][0]["id"], "quantity": "1.000", "unit_cost_cents": 0 if name == "zero" else 1000, "overage_reason": "补充采购"}],
            })
            if name != "draft":
                order = post(client, f"{endpoint}/{order['id']}/confirm", {"expected_revision": order["revision"]})
            if name == "cancelled":
                order = post(client, f"{endpoint}/{order['id']}/cancel", {"expected_revision": order["revision"], "reason": "需求取消"})
            if name in ("partial", "complete"):
                for kind in ("payments", "invoices"):
                    record(client, harness, order, kind, 130 if name == "partial" else 1130)
            orders[name] = order
        for key, value in (("payment_status", "unpaid"), ("invoice_status", "not_invoiced")):
            pages = [client.get(endpoint, params={key: value, "page": page, "page_size": 1}).json() for page in (1, 2)]
            assert [page["total"] for page in pages] == [2, 2]
            assert [page["items"][0]["order_no"] for page in pages] == ["unpaid-new", "unpaid-old"]
        filtered = client.get(endpoint, params={"payment_status": "partial", "invoice_status": "partial", "status": "confirmed"}).json()
        assert filtered["total"] == 1
        assert filtered["items"][0]["unpaid_amount_cents"] == 1000
        assert filtered["items"][0]["uninvoiced_amount_cents"] == 1000
        for name, expected in (("draft", "draft"), ("cancelled", "cancelled"), ("zero", "not_required")):
            item = client.get(f"{endpoint}/{orders[name]['id']}").json()
            assert item["payment_status"] == item["invoice_status"] == expected
            assert item["unpaid_amount_cents"] == item["uninvoiced_amount_cents"] == 0


@pytest.mark.parametrize("query", ["payment_status=invalid", "invoice_status=invalid", "payment_status=unpaid&payment_status=paid"])
def test_order_progress_rejects_invalid_or_duplicate_filters(tmp_path: Path, query: str) -> None:
    harness = _build_harness(tmp_path)
    with harness.client() as client:
        response = client.get(f"/api/projects/{harness.project_code}/purchase-orders?{query}")
        assert response.status_code == 422
