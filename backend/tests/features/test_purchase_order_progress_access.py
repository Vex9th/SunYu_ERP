import pytest

from backend.tests.features.test_business_access import business as _business
from backend.tests.features.test_business_access import member
from backend.tests.features.test_procurement_extensions import _create_confirmed_list
from backend.tests.features.test_purchase_order_progress import post

business = _business


@pytest.mark.parametrize("field,permission,value", [
    ("payment_status", "procurement.payments.view", "unpaid"),
    ("invoice_status", "procurement.invoices.view", "not_invoiced"),
])
def test_progress_filter_requires_its_record_view_permission(business, field, permission, value):
    base = ["projects.view", "procurement.orders.view"]
    endpoint = f"/api/projects/TEST-1/purchase-orders?{field}={value}"
    buyer, _, _ = member(business, base, username="no-record-access")
    try:
        assert buyer.get(endpoint).status_code == 403
    finally:
        buyer.close()
    reader, _, _ = member(business, [*base, permission], username="record-reader")
    try:
        assert reader.get(endpoint).status_code == 200
        assert reader.get(endpoint.replace("TEST-1", "TEST-2")).status_code == 403
    finally:
        reader.close()


def test_progress_states_remain_visible_without_prices_but_follow_record_permissions(business):
    owner, _, _ = business
    procurement_list = _create_confirmed_list(owner, "TEST-1")
    endpoint = "/api/projects/TEST-1/purchase-orders"
    order = post(owner, endpoint, {
        "order_no": "HIDDEN-PRICES", "supplier_company_id": 1,
        "ordered_on": "2026-08-31", "expected_delivery_on": None,
        "notes": None, "document_version_ids": [],
        "lines": [{"procurement_line_id": procurement_list["lines"][0]["id"], "quantity": "1.000", "unit_cost_cents": 1000, "overage_reason": None}],
    })
    post(owner, f"{endpoint}/{order['id']}/confirm", {"expected_revision": order["revision"]})
    base = ["projects.view", "procurement.orders.view"]
    reader, _, _ = member(business, [*base, "procurement.payments.view", "procurement.invoices.view"], username="no-price-reader")
    try:
        item = reader.get(endpoint).json()["items"][0]
        assert item["payment_status"] == "unpaid"
        assert item["invoice_status"] == "not_invoiced"
        assert item["paid_amount_cents"] is item["unpaid_amount_cents"] is None
        assert item["invoiced_amount_cents"] is item["uninvoiced_amount_cents"] is None
    finally:
        reader.close()
    buyer, _, _ = member(business, base, username="order-only-reader")
    try:
        item = buyer.get(endpoint).json()["items"][0]
        assert item["payment_status"] is item["invoice_status"] is None
        assert item["unpaid_amount_cents"] is item["uninvoiced_amount_cents"] is None
    finally:
        buyer.close()
