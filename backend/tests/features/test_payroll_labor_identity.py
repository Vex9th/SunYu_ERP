"""工资分配引用上工记录后，历史人员归属不能被原地转移。"""

import pytest

from backend.app.features.workforce import create_workforce_router
from backend.tests.features.test_payroll import (
    entry,
    opening,
    pay,
    post,
)
from backend.tests.features.test_payroll import (
    payroll as _payroll,
)

payroll = _payroll


@pytest.fixture
def labor_payroll(payroll):
    harness, owner = payroll

    def get_connection():
        with harness.connection() as connection:
            yield connection

    harness.app.include_router(
        create_workforce_router(get_connection, lambda: harness.settings)
    )
    with harness.connection() as db:
        db.execute("""INSERT INTO crew_assignments
            (id,project_id,worker_id,role,scheduled_start_on,pay_basis,rate_cents,created_at,updated_at)
            VALUES(4,1,2,'工人','2026-01-01','daily',10000,'2026-12-01','2026-12-01')""")
    entry_id = entry(harness)
    assert opening(owner).status_code == 201
    return harness, owner, entry_id


def update_entry(owner, entry_id, **changes):
    return owner.put(
        f"/api/projects/PAY-A/labor-entries/{entry_id}",
        json={
            "assignment_id": 1,
            "work_date": "2026-11-01",
            "attendance_status": "present",
            "day_fraction": "1.000",
            "work_minutes": None,
            "work_summary": "合成记录更正",
            "notes": None,
            "expected_revision": 1,
            **changes,
        },
    )


@pytest.mark.parametrize("voided", [False, True])
@pytest.mark.parametrize("change", ["assignment", "date_after_reassignment"])
def test_allocated_labor_cannot_move_to_another_worker(labor_payroll, change, voided):
    harness, owner, entry_id = labor_payroll
    response = pay(owner, [(entry_id, 1, 5000)])
    assert response.status_code == 201, response.text
    payment = response.json()
    if voided:
        response = post(
            owner,
            f"/api/payroll/payments/{payment['id']}/void",
            {"expected_revision": 1, "reason": "合成冲销，仍须保留原人员历史"},
        )
        assert response.status_code == 200, response.text
    if change == "assignment":
        result = update_entry(owner, entry_id, assignment_id=4)
    else:
        with harness.connection() as db:
            db.execute("UPDATE crew_assignments SET worker_id=2 WHERE id=1")
        result = update_entry(owner, entry_id, work_date="2026-11-02")

    assert result.status_code == 409, result.text
    assert result.json()["error_code"] == "LABOR_PAYROLL_WORKER_IMMUTABLE"
    with harness.connection() as db:
        original = db.execute(
            "SELECT worker_id,assignment_id,work_date,cost_cents,revision FROM labor_entries WHERE id=?",
            (entry_id,),
        ).fetchone()
        assert tuple(original) == (1, 1, "2026-11-01", 10000, 1)
        allocation = db.execute(
            "SELECT entry_id,project_id,amount_cents FROM payroll_payment_allocations WHERE payment_id=?",
            (payment["id"],),
        ).fetchone()
        assert tuple(allocation) == (entry_id, 1, 5000)
        assert (
            db.execute(
                "SELECT project_id FROM payroll_payment_projects WHERE payment_id=?",
                (payment["id"],),
            ).fetchone()[0]
            == 1
        )
    original_summary = owner.get("/api/payroll/workers/1").json()["summary"]
    assert original_summary["earned_cents"] == 10000
    assert original_summary["paid_cents"] == (0 if voided else 5000)
    other_summary = owner.get("/api/payroll/workers/2").json()["summary"]
    assert other_summary["earned_cents"] == other_summary["paid_cents"] == 0
    original_history = owner.get("/api/payroll/workers/1/payments").json()["items"]
    assert any(row["id"] == payment["id"] for row in original_history)
    assert owner.get("/api/payroll/workers/2/payments").json()["items"] == []


def test_allocated_labor_can_correct_date_and_rate_for_same_worker(labor_payroll):
    _, owner, entry_id = labor_payroll
    assert pay(owner, [(entry_id, 1, 5000)]).status_code == 201
    response = update_entry(owner, entry_id, work_date="2026-11-02", rate_cents=3000)
    assert response.status_code == 200, response.text
    assert response.json()["worker_id"] == 1
    assert response.json()["work_date"] == "2026-11-02"
    assert response.json()["cost_cents"] == 3000
    summary = owner.get("/api/payroll/workers/1").json()["summary"]
    assert (
        summary["earned_cents"],
        summary["paid_cents"],
        summary["credit_cents"],
    ) == (3000, 5000, 2000)


@pytest.mark.parametrize("change", ["assignment", "date_after_reassignment"])
def test_unallocated_labor_keeps_existing_worker_correction_behavior(
    labor_payroll, change
):
    harness, owner, entry_id = labor_payroll
    if change == "assignment":
        response = update_entry(owner, entry_id, assignment_id=4)
    else:
        with harness.connection() as db:
            db.execute("UPDATE crew_assignments SET worker_id=2 WHERE id=1")
        response = update_entry(owner, entry_id, work_date="2026-11-02")
    assert response.status_code == 200, response.text
    assert response.json()["worker_id"] == 2
    assert response.json()["cost_cents"] == 10000
    assert owner.get("/api/payroll/workers/1").json()["summary"]["earned_cents"] == 0
    assert (
        owner.get("/api/payroll/workers/2").json()["summary"]["earned_cents"] == 10000
    )
