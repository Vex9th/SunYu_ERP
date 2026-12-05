from __future__ import annotations

import sqlite3
from concurrent.futures import ThreadPoolExecutor
from uuid import uuid4

import pytest

from backend.app.features.payroll import create_payroll_router
from backend.tests.account_support import MEMBER_PASSWORD, make_access_app


@pytest.fixture
def payroll(tmp_path):
    harness = make_access_app(tmp_path)

    def get_connection():
        with harness.connection() as connection:
            yield connection

    harness.app.include_router(
        create_payroll_router(get_connection, lambda: harness.settings)
    )
    owner = harness.owner_client()
    with harness.connection() as db:
        db.execute(
            "INSERT INTO companies(id,name,created_at,updated_at) VALUES (1,'合成客户','2026-12-01','2026-12-01')"
        )
        for project, code in ((1, "PAY-A"), (2, "PAY-B"), (3, "PAY-C")):
            db.execute(
                "INSERT INTO projects(id,project_code,project_code_key,company_id,name,status,created_at,updated_at) VALUES(?,?,?,1,?,'active','2026-12-01','2026-12-01')",
                (project, code, code.lower(), code),
            )
        for worker in (1, 2):
            db.execute(
                "INSERT INTO workers(id,name,created_at,updated_at) VALUES(?,?,'2026-12-01','2026-12-01')",
                (worker, f"合成人员{worker}"),
            )
        for assignment, project, worker in ((1, 1, 1), (2, 2, 1), (3, 3, 2)):
            db.execute(
                "INSERT INTO crew_assignments(id,project_id,worker_id,role,scheduled_start_on,pay_basis,rate_cents,created_at,updated_at) VALUES(?,?,?,'工人','2026-01-01','daily',99999,'2026-12-01','2026-12-01')",
                (assignment, project, worker),
            )
    return harness, owner


def entry(
    harness,
    *,
    project=1,
    worker=1,
    day="2026-11-01",
    cost=10000,
    kind="regular",
    minutes=None,
    fraction=1000,
    attendance="present",
):
    with harness.connection() as db:
        cursor = db.execute(
            """INSERT INTO labor_entries(project_id,assignment_id,worker_id,work_date,attendance_status,day_fraction_milli,work_minutes,pay_basis,rate_cents,cost_cents,work_type,created_at,updated_at)
            VALUES(?,?,?,?,?,?,?,?,?,?,?,'2026-12-01','2026-12-01')""",
            (
                project,
                project,
                worker,
                day,
                attendance,
                None if minutes is not None or attendance != "present" else fraction,
                minutes,
                "hourly" if minutes is not None else "daily",
                cost,
                cost,
                kind,
            ),
        )
        return cursor.lastrowid


def post(client, path, body, key=None):
    return client.post(
        path, json=body, headers={"Idempotency-Key": key or str(uuid4())}
    )


def opening(client, amount=0, cutoff="2026-10-31", **extra):
    return post(
        client,
        "/api/payroll/workers/1/opening",
        {"cutoff_on": cutoff, "amount_cents": amount, "notes": "合成纸账累计", **extra},
    )


def pay(client, allocations, amount=None, **extra):
    rows = [
        {"entry_id": i, "expected_revision": revision, "amount_cents": value}
        for i, revision, value in allocations
    ]
    return post(
        client,
        "/api/payroll/workers/1/payments",
        {
            "paid_on": "2026-12-01",
            "amount_cents": amount
            if amount is not None
            else sum(a[2] for a in allocations),
            "payment_method": "bank_transfer",
            "notes": "合成付款",
            "allocations": rows,
            **extra,
        },
    )


def preview(client, amount=0, **extra):
    return client.post(
        "/api/payroll/workers/1/preview",
        json={
            "amount_cents": amount,
            "from_date": None,
            "to_date": None,
            "project_code": None,
            **extra,
        },
    )


def detail(client, suffix=""):
    response = client.get("/api/payroll/workers/1" + suffix)
    assert response.status_code == 200, response.text
    return response.json()


def member(harness, owner, projects=(1,), permissions=None):
    group = owner.post("/api/workgroups", json={"name": "合成工资组"}).json()
    keys = (
        permissions
        if permissions is not None
        else [
            "workforce.view",
            "sensitive.salary_costs",
            "payroll.view",
            "payroll.pay",
            "payroll.initialize",
            "payroll.reverse",
        ]
    )
    result = owner.put(
        f"/api/workgroups/{group['id']}/access",
        json={
            "permission_keys": keys,
            "project_ids": list(projects),
            "expected_revision": 1,
        },
    )
    assert result.status_code == 200, result.text
    result = owner.post(
        "/api/accounts",
        json={
            "username": "buyer",
            "password": MEMBER_PASSWORD,
            "group_id": group["id"],
        },
    )
    assert result.status_code == 201, result.text
    return harness.member_client(), group["id"]


def test_summary_uses_entry_identity_snapshots_and_distinct_attendance(payroll):
    harness, owner = payroll
    entry(harness, cost=10000, fraction=500)
    entry(harness, project=2, cost=18000, kind="night_shift", minutes=90)
    entry(harness, day="2026-11-02", cost=20000, kind="business_trip")
    entry(
        harness,
        project=2,
        day="2026-11-02",
        cost=12000,
        kind="business_trip",
        fraction=500,
    )
    entry(harness, day="2026-11-03", cost=0, attendance="absent")
    # 派工后来改人，不应把历史上工工资移动到新人。
    with harness.connection() as db:
        db.execute(
            "UPDATE crew_assignments SET worker_id=2,rate_cents=88888 WHERE id=1"
        )
    result = detail(owner)
    assert result["initialized"] is False
    assert result["summary"] == {
        "earned_cents": 60000,
        "paid_cents": 0,
        "balance_cents": 60000,
        "unpaid_cents": 60000,
        "credit_cents": 0,
        "regular_wage_cents": 10000,
        "night_shift_wage_cents": 18000,
        "business_trip_wage_cents": 32000,
        "day_milli": 2000,
        "attendance_days": 2,
        "business_trip_days": 1,
        "night_shift_days": 1,
        "work_minutes": 90,
    }
    assert (
        detail(owner, "?from=2026-11-02&to=2026-11-02")["summary"]["earned_cents"]
        == 32000
    )
    rows = owner.get("/api/payroll/workers?query=合成人员1&page_size=1").json()
    assert rows["total"] == 1
    assert rows["items"][0]["summary"]["earned_cents"] == 60000


def test_opening_allocates_oldest_and_partial_payments_do_not_change_labor_cost(
    payroll,
):
    harness, owner = payroll
    first = entry(harness, cost=10000)
    second = entry(harness, project=2, day="2026-11-02", cost=20000)
    created = opening(owner, 15000, "2026-11-30")
    assert created.status_code == 201, created.text
    payment = created.json()
    assert payment["paid_on"] is None and payment["payment_method"] is None
    assert payment["kind"] == "opening"
    assert [(a["entry_id"], a["amount_cents"]) for a in payment["allocations"]] == [
        (first, 10000),
        (second, 5000),
    ]
    all_available = preview(owner).json()
    assert all_available["available_cents"] == 15000
    assert all_available["allocations"][0]["unpaid_cents"] == 15000
    proposed = preview(owner, 7000).json()
    assert proposed["allocations"][0]["amount_cents"] == 7000
    paid = pay(owner, [(second, 1, 7000)])
    assert paid.status_code == 201, paid.text
    assert detail(owner)["summary"]["unpaid_cents"] == 8000
    assert pay(owner, [(second, 1, 8001)]).status_code == 409
    assert pay(owner, [(second, 1, 8000)]).status_code == 201
    assert detail(owner)["summary"]["paid_cents"] == 30000
    with harness.connection() as db:
        assert (
            db.execute("SELECT SUM(cost_cents) FROM labor_entries").fetchone()[0]
            == 30000
        )


def test_opening_required_dates_duplicate_and_total_checks(payroll):
    harness, owner = payroll
    first = entry(harness)
    second = entry(harness, project=2)
    assert pay(owner, [(first, 1, 1)]).status_code == 409
    assert opening(owner, 20001, "2026-11-30").status_code == 409
    assert opening(owner, 0, "2026-11-30").status_code == 201
    assert opening(owner).status_code == 409
    assert pay(owner, [(first, 1, 1)], paid_on="2026-11-30").status_code == 422
    assert pay(owner, [(first, 1, 100)], amount=101).status_code == 422
    assert pay(owner, [(first, 1, 100), (first, 1, 100)]).status_code == 422
    assert pay(owner, [(first, 2, 100)]).status_code == 409
    assert pay(owner, [(first, 1, 5000), (second, 1, 2000)]).status_code == 201


def test_void_retains_facts_requires_revision_and_opening_dependency(payroll):
    harness, owner = payroll
    first = entry(harness)
    initial = opening(owner).json()
    payment = pay(owner, [(first, 1, 5000)]).json()
    route = f"/api/payroll/payments/{payment['id']}/void"
    assert (
        post(owner, route, {"expected_revision": 2, "reason": "合成误付"}).status_code
        == 409
    )
    assert (
        post(
            owner,
            f"/api/payroll/payments/{initial['id']}/void",
            {"expected_revision": 1, "reason": "改期初"},
        ).status_code
        == 409
    )
    corrected = post(owner, route, {"expected_revision": 1, "reason": "合成误付"})
    assert corrected.status_code == 200, corrected.text
    assert (
        corrected.json()["status"] == "voided"
        and corrected.json()["amount_cents"] == 5000
    )
    assert detail(owner)["summary"]["paid_cents"] == 0
    assert (
        post(
            owner,
            f"/api/payroll/payments/{initial['id']}/void",
            {"expected_revision": 1, "reason": "改期初"},
        ).status_code
        == 200
    )
    assert detail(owner)["initialized"] is False
    assert opening(owner).status_code == 201


def test_labor_reduction_and_void_preserve_credit_and_block_payment(payroll):
    harness, owner = payroll
    first = entry(harness)
    second = entry(harness, project=2)
    assert opening(owner).status_code == 201
    assert pay(owner, [(first, 1, 8000)]).status_code == 201
    with harness.connection() as db:
        db.execute(
            "UPDATE labor_entries SET cost_cents=3000,revision=2 WHERE id=?", (first,)
        )
    summary = detail(owner)["summary"]
    assert (
        summary["paid_cents"],
        summary["balance_cents"],
        summary["credit_cents"],
        summary["unpaid_cents"],
    ) == (8000, 5000, 5000, 10000)
    assert pay(owner, [(second, 1, 1000)]).status_code == 409
    assert preview(owner, 1000).status_code == 409
    with harness.connection() as db:
        db.execute(
            "UPDATE labor_entries SET status='voided',void_reason='合成更正',voided_at='2026-12-01',revision=3 WHERE id=?",
            (first,),
        )
    entries = owner.get("/api/payroll/workers/1/entries").json()["items"]
    original = next(row for row in entries if row["id"] == first)
    assert original["paid_cents"] == 8000 and original["balance_cents"] == -8000
    assert detail(owner)["summary"]["credit_cents"] == 8000


def test_scope_redacts_cross_project_payment_and_requires_full_opening_void_access(
    payroll,
):
    harness, owner = payroll
    first = entry(harness)
    second = entry(harness, project=2)
    entry(harness, project=3, worker=2)
    limited, _ = member(harness, owner)
    assert detail(limited)["can_initialize"] is False
    assert opening(limited).status_code == 403
    assert opening(owner).status_code == 201
    payment = pay(
        owner, [(first, 1, 3000), (second, 1, 7000)], notes="HIDDEN-CROSS-NOTES"
    ).json()
    rows = limited.get("/api/payroll/workers/1/payments").json()["items"]
    visible = next(row for row in rows if row["id"] == payment["id"])
    assert visible["amount_cents"] == 3000 and visible["partially_visible"] is True
    assert visible["notes"] is None and "PAY-B" not in str(visible)
    assert visible["allocations"][0]["entry_id"] == first
    assert (
        post(
            limited,
            f"/api/payroll/payments/{payment['id']}/void",
            {"expected_revision": 1, "reason": "越权"},
        ).status_code
        == 403
    )
    assert pay(limited, [(second, 1, 1)]).status_code == 403
    assert limited.get("/api/payroll/workers/2").status_code == 404
    assert limited.get("/api/payroll/workers/1?project_code=PAY-B").status_code == 403
    filtered = owner.get("/api/payroll/workers/1/payments?project_code=PAY-A").json()[
        "items"
    ]
    assert (
        next(row for row in filtered if row["id"] == payment["id"])["amount_cents"]
        == 3000
    )


def test_router_requires_salary_permissions_without_application_wrapper(payroll):
    harness, owner = payroll
    limited, _ = member(harness, owner, permissions=["workforce.view"])
    assert limited.get("/api/payroll/workers").status_code == 403
    assert harness.client().get("/api/payroll/workers").status_code == 401


def test_opening_metadata_remains_available_when_allocations_are_all_hidden(payroll):
    harness, owner = payroll
    entry(harness, project=2)
    assert opening(owner, 10000, "2026-11-30").status_code == 201
    limited, _ = member(harness, owner)
    current = detail(limited)
    assert current["initialized"] is True
    assert current["opening_payment"] is not None
    assert current["opening_payment"]["cutoff_on"] == "2026-11-30"
    assert current["opening_payment"]["amount_cents"] == 0
    assert current["opening_payment"]["allocations"] == []
    assert current["opening_payment"]["notes"] is None
    assert current["opening_payment"]["partially_visible"] is True


def test_preview_includes_unselected_later_entries_for_manual_reallocation(payroll):
    harness, owner = payroll
    first = entry(harness)
    second = entry(harness, project=2, day="2026-11-02")
    assert opening(owner).status_code == 201
    proposed = preview(owner, 5000)
    assert proposed.status_code == 200, proposed.text
    assert [
        (row["entry_id"], row["amount_cents"]) for row in proposed.json()["allocations"]
    ] == [(first, 5000), (second, 0)]


def test_idempotency_is_atomic_account_bound_and_rechecks_permissions(payroll):
    harness, owner = payroll
    first = entry(harness)
    assert opening(owner).status_code == 201
    limited, group_id = member(harness, owner)
    key = str(uuid4())
    payload = {
        "paid_on": "2026-12-01",
        "amount_cents": 1000,
        "payment_method": "cash",
        "notes": None,
        "allocations": [
            {"entry_id": first, "expected_revision": 1, "amount_cents": 1000}
        ],
    }
    path = "/api/payroll/workers/1/payments"
    response = post(limited, path, payload, key)
    assert response.status_code == 201, response.text
    repeated = post(limited, path, payload, key)
    assert repeated.json() == response.json()
    another_actor = post(owner, path, payload, key)
    assert (
        another_actor.status_code == 201
        and another_actor.json()["id"] != response.json()["id"]
    )
    with harness.connection() as db:
        db.execute("DELETE FROM workgroup_projects WHERE group_id=?", (group_id,))
    assert post(limited, path, payload, key).status_code in {403, 404}
    assert detail(owner)["summary"]["paid_cents"] == 2000


def test_concurrent_repeated_payment_and_competing_balance_are_serialized(payroll):
    harness, owner = payroll
    first = entry(harness)
    assert opening(owner).status_code == 201
    clients = [harness.client(), harness.client()]
    for client in clients:
        client.cookies.update(owner.cookies)
    body = {
        "paid_on": "2026-12-01",
        "amount_cents": 7000,
        "payment_method": "cash",
        "notes": None,
        "allocations": [
            {"entry_id": first, "expected_revision": 1, "amount_cents": 7000}
        ],
    }
    key = str(uuid4())
    with ThreadPoolExecutor(max_workers=2) as pool:
        result = list(
            pool.map(
                lambda c: post(c, "/api/payroll/workers/1/payments", body, key), clients
            )
        )
    assert [r.status_code for r in result] == [201, 201]
    assert result[0].json()["id"] == result[1].json()["id"]
    assert pay(owner, [(first, 1, 7000)]).status_code == 409
    assert detail(owner)["summary"]["paid_cents"] == 7000


@pytest.mark.parametrize("amount", [-1, True, 1.5, 2**53])
def test_invalid_or_unsafe_amounts_are_rejected(payroll, amount):
    harness, owner = payroll
    entry(harness)
    response = opening(owner, amount, "2026-11-30")
    assert response.status_code == 422, response.text


@pytest.mark.parametrize(
    "query",
    [
        "from=2026-02-30",
        "from=2026-12-02&to=2026-12-01",
        "page=0",
        "page_size=201",
        "from=2026-11-01&from=2026-11-02",
    ],
)
def test_invalid_filters_are_rejected(payroll, query):
    _, owner = payroll
    assert owner.get("/api/payroll/workers?" + query).status_code == 422


def test_dates_attribute_settlement_to_work_and_filter_before_pagination(payroll):
    harness, owner = payroll
    first = entry(harness)
    second = entry(harness, project=2, day="2026-11-02")
    entry(harness, project=3, worker=2, day="2026-11-03")
    assert opening(owner).status_code == 201
    payment = pay(owner, [(first, 1, 2000), (second, 1, 3000)]).json()
    response = owner.get(
        "/api/payroll/workers/1/payments?from=2026-11-02&to=2026-11-02&page_size=1"
    )
    assert response.status_code == 200, response.text
    visible = response.json()["items"][0]
    assert visible["id"] == payment["id"]
    assert visible["paid_on"] == "2026-12-01"
    assert visible["amount_cents"] == 3000 and visible["partially_visible"] is True
    summary = detail(owner, "?from=2026-11-02&to=2026-11-02")["summary"]
    assert (summary["earned_cents"], summary["paid_cents"]) == (10000, 3000)
    filtered = owner.get("/api/payroll/workers?from=2026-11-03&page_size=1").json()
    assert filtered["total"] == 1 and filtered["items"][0]["worker_id"] == 2
    page = owner.get("/api/payroll/workers?page=2&page_size=1").json()
    assert page["total"] == 2 and page["items"][0]["worker_id"] == 2
    limited, _ = member(harness, owner)
    assert limited.get("/api/payroll/workers?page_size=1").json()["total"] == 1
    assert limited.get("/api/payroll/workers?page=2&page_size=1").json()["items"] == []


def test_allocation_failure_rolls_back_payment_scope_and_idempotency(payroll):
    harness, owner = payroll
    first = entry(harness)
    second = entry(harness, project=2)
    assert opening(owner).status_code == 201
    with harness.connection() as db:
        db.execute(f"""CREATE TRIGGER synthetic_allocation_failure
            BEFORE INSERT ON payroll_payment_allocations WHEN NEW.entry_id={second}
            BEGIN SELECT RAISE(ABORT,'synthetic failure'); END""")
        before = [
            db.execute(f"SELECT COUNT(*) FROM {table}").fetchone()[0]
            for table in (
                "payroll_payments",
                "payroll_payment_projects",
                "payroll_payment_allocations",
                "idempotency_requests",
            )
        ]
    result = pay(owner, [(first, 1, 1000), (second, 1, 2000)])
    assert result.status_code == 500, result.text
    assert result.json()["error_code"] == "PAYROLL_OPERATION_FAILED"
    with harness.connection() as db:
        after = [
            db.execute(f"SELECT COUNT(*) FROM {table}").fetchone()[0]
            for table in (
                "payroll_payments",
                "payroll_payment_projects",
                "payroll_payment_allocations",
                "idempotency_requests",
            )
        ]
    assert after == before


def test_hidden_credit_blocks_further_pay_without_disclosing_hidden_amount(payroll):
    harness, owner = payroll
    first = entry(harness)
    hidden = entry(harness, project=2)
    assert opening(owner).status_code == 201
    assert pay(owner, [(hidden, 1, 8765)]).status_code == 201
    with harness.connection() as db:
        db.execute(
            "UPDATE labor_entries SET cost_cents=0,revision=2 WHERE id=?", (hidden,)
        )
    limited, _ = member(harness, owner)
    assert detail(limited)["summary"]["credit_cents"] == 0
    result = pay(limited, [(first, 1, 100)])
    assert result.status_code == 409, result.text
    assert result.json()["error_code"] == "PAYROLL_CREDIT_REQUIRES_REVIEW"
    assert "PAY-B" not in result.text and "8765" not in result.text


def test_payment_facts_are_immutable_and_wrong_worker_cannot_be_paid(payroll):
    harness, owner = payroll
    first = entry(harness)
    wrong_worker = entry(harness, project=3, worker=2)
    assert opening(owner).status_code == 201
    assert pay(owner, [(wrong_worker, 1, 100)]).status_code == 422
    payment = pay(owner, [(first, 1, 1000)]).json()
    with harness.connection() as db:
        for statement in (
            "UPDATE payroll_payments SET amount_cents=1001 WHERE id=?",
            "DELETE FROM payroll_payments WHERE id=?",
            "UPDATE payroll_payment_allocations SET amount_cents=1001 WHERE payment_id=?",
            "DELETE FROM payroll_payment_allocations WHERE payment_id=?",
        ):
            with pytest.raises(sqlite3.IntegrityError):
                db.execute(statement, (payment["id"],))
    assert detail(owner)["summary"]["paid_cents"] == 1000
