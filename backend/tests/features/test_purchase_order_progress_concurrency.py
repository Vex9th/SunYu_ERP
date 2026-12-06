from pathlib import Path

import pytest

from backend.app.features import procurement
from backend.tests.features.test_procurement_extensions import (
    _build_harness,
    _create_confirmed_order,
)
from backend.tests.features.test_purchase_order_progress import post, record


def test_progress_filter_keeps_one_snapshot_when_an_order_is_created(tmp_path: Path, monkeypatch) -> None:
    harness = _build_harness(tmp_path)
    endpoint = f"/api/projects/{harness.project_code}/purchase-orders"
    with harness.client(raise_server_exceptions=False) as reader, harness.client() as writer:
        existing = _create_confirmed_order(reader, harness)
        original = procurement._project_order_progress
        inserted = []

        def summarize_then_create(connection, project_id):
            result = original(connection, project_id)
            if not inserted:
                order = post(writer, endpoint, {
                    "order_no": "CONCURRENT-ORDER", "supplier_company_id": harness.supplier_company_id,
                    "ordered_on": "2026-08-31", "expected_delivery_on": None,
                    "notes": None, "document_version_ids": [],
                    "lines": [{"procurement_line_id": existing["lines"][0]["procurement_line_id"], "quantity": "1.000", "unit_cost_cents": 1000, "overage_reason": "补充采购"}],
                })
                inserted.append(post(writer, f"{endpoint}/{order['id']}/confirm", {"expected_revision": order["revision"]}))
            return result

        monkeypatch.setattr(procurement, "_project_order_progress", summarize_then_create)
        response = reader.get(endpoint, params={"payment_status": "unpaid"})
        assert response.status_code == 200, response.text
        assert response.json()["total"] == 1
        assert [item["id"] for item in response.json()["items"]] == [existing["id"]]

        refreshed = reader.get(endpoint, params={"payment_status": "unpaid"}).json()
        assert refreshed["total"] == 2
        assert {item["id"] for item in refreshed["items"]} == {existing["id"], inserted[0]["id"]}


@pytest.mark.parametrize("kind,status_field,amount_field,remaining_field,zero,complete", [
    ("payments", "payment_status", "paid_amount_cents", "unpaid_amount_cents", "unpaid", "paid"),
    ("invoices", "invoice_status", "invoiced_amount_cents", "uninvoiced_amount_cents", "not_invoiced", "invoiced"),
])
def test_progress_filter_and_returned_amounts_share_a_snapshot(
    tmp_path: Path, monkeypatch, kind: str, status_field: str, amount_field: str,
    remaining_field: str, zero: str, complete: str,
) -> None:
    harness = _build_harness(tmp_path)
    endpoint = f"/api/projects/{harness.project_code}/purchase-orders"
    with harness.client() as reader, harness.client() as writer:
        order = _create_confirmed_order(reader, harness)
        original = procurement._project_order_progress
        records = []

        def summarize_then_register(connection, project_id):
            result = original(connection, project_id)
            if not records:
                records.append(record(writer, harness, order, kind, 5000))
            return result

        monkeypatch.setattr(procurement, "_project_order_progress", summarize_then_register)
        response = reader.get(endpoint, params={status_field: zero})
        assert response.status_code == 200, response.text
        assert response.json()["total"] == 1
        item = response.json()["items"][0]
        assert item[status_field] == zero
        assert item[amount_field] == 0
        assert item[remaining_field] == 5000
        assert item[f"supplier_{kind}"] == []

        assert reader.get(endpoint, params={status_field: zero}).json()["total"] == 0
        refreshed = reader.get(endpoint, params={status_field: complete}).json()
        assert refreshed["total"] == 1
        assert refreshed["items"][0][amount_field] == 5000
        assert refreshed["items"][0][remaining_field] == 0
