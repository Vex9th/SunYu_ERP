from __future__ import annotations

import json
import shutil

import pytest
from fastapi import HTTPException

from backend.app.core.access import Principal
from backend.app.core.database import connect_database, transaction
from backend.app.core.migrations import apply_migrations
from backend.app.features.access_policy import _authorize_sensitive_input, redact_fields
from backend.app.features.operation_history import bind_operation_context
from backend.tests.features.test_business_access import business as _business
from backend.tests.features.test_business_access import member
from backend.tests.features.test_workforce import (
    PROJECT_ROOT,
    _build_harness,
    _create_assignment,
    _create_worker,
    _idempotency_headers,
    _single_labor_payload,
)

business = _business


@pytest.fixture
def harness(tmp_path):
    return _build_harness(tmp_path)


def assignment_payload(worker_id, **changes):
    return {
        "worker_id": worker_id,
        "role": "施工员",
        "scheduled_start_on": "2026-08-29",
        "scheduled_end_on": "2026-09-05",
        "pay_basis": "daily",
        "rate_cents": 30000,
        "night_shift_rate_cents": 45000,
        "business_trip_rate_cents": 40000,
        "notes": None,
        **changes,
    }


def create_assignment(client, worker_id, **changes):
    response = client.post(
        "/api/projects/P-001/crew-assignments",
        headers=_idempotency_headers(),
        json=assignment_payload(worker_id, **changes),
    )
    assert response.status_code == 201, response.text
    return response.json()


def create_labor(client, assignment, **changes):
    payload = {**_single_labor_payload(assignment["id"]), **changes}
    response = client.post(
        "/api/projects/P-001/labor-entries",
        headers=_idempotency_headers(),
        json=payload,
    )
    assert response.status_code == 201, response.text
    return response.json()


def update_labor(client, current, **changes):
    payload = {
        **_single_labor_payload(
            current["assignment_id"], work_date=current["work_date"]
        ),
        "expected_revision": current["revision"],
        **changes,
    }
    return client.put(
        f"/api/projects/P-001/labor-entries/{current['id']}", json=payload
    )


@pytest.mark.parametrize(
    "work_type,pay_basis,quantity,cost",
    [
        ("regular", "daily", "0.500", 15000),
        ("night_shift", "daily", "1.000", 45000),
        ("business_trip", "daily", "1.000", 40000),
        ("night_shift", "hourly", 90, 67500),
        ("business_trip", "hourly", 90, 60000),
    ],
)
def test_independent_rates_are_snapshotted(
    harness, work_type, pay_basis, quantity, cost
):
    with harness.client() as client:
        worker = _create_worker(client)
        assignment = create_assignment(client, worker["id"], pay_basis=pay_basis)
        entry = create_labor(
            client,
            assignment,
            work_type=work_type,
            day_fraction=quantity if pay_basis == "daily" else None,
            work_minutes=quantity if pay_basis == "hourly" else None,
        )
        assert entry["work_type"] == work_type
        assert entry["cost_cents"] == cost


def test_assignment_changes_do_not_reprice_history_and_legacy_edits_preserve_type(
    harness,
):
    with harness.client() as client:
        worker = _create_worker(client)
        assignment = create_assignment(client, worker["id"])
        entry = create_labor(client, assignment, work_type="night_shift")
        changed = client.put(
            f"/api/projects/P-001/crew-assignments/{assignment['id']}",
            json={
                **assignment_payload(worker["id"], night_shift_rate_cents=50000),
                "expected_revision": assignment["revision"],
            },
        )
        assert changed.status_code == 200, changed.text
        legacy = update_labor(client, entry, notes="旧客户端修改备注")
        assert legacy.status_code == 200, legacy.text
        assert legacy.json()["work_type"] == "night_shift"
        assert legacy.json()["cost_cents"] == 45000
        corrected = update_labor(
            client, legacy.json(), work_type="business_trip", rate_cents=42000
        )
        assert corrected.status_code == 200, corrected.text
        assert corrected.json()["rate_cents"] == corrected.json()["cost_cents"] == 42000
        future = create_labor(
            client, assignment, work_date="2026-08-30", work_type="night_shift"
        )
        assert future["cost_cents"] == 50000
        # Old assignment clients must not silently clear independently configured rates.
        old_payload = assignment_payload(worker["id"])
        del (
            old_payload["night_shift_rate_cents"],
            old_payload["business_trip_rate_cents"],
        )
        old_payload["expected_revision"] = changed.json()["revision"]
        legacy_assignment = client.put(
            f"/api/projects/P-001/crew-assignments/{assignment['id']}", json=old_payload
        )
        assert legacy_assignment.status_code == 200, legacy_assignment.text
        assert legacy_assignment.json()["night_shift_rate_cents"] == 50000


def test_missing_rate_requires_explicit_historical_correction_and_zero_is_valid(
    harness,
):
    with harness.client() as client:
        worker = _create_worker(client)
        assignment = _create_assignment(client, worker["id"])
        assert assignment["night_shift_rate_cents"] is None
        entry = create_labor(client, assignment)
        missing = update_labor(client, entry, work_type="night_shift")
        assert missing.status_code == 422, missing.text
        db = connect_database(harness.database_path)
        db.execute(
            "UPDATE crew_assignments SET status='completed' WHERE id=?",
            (assignment["id"],),
        )
        db.close()
        free = update_labor(client, entry, work_type="night_shift", rate_cents=0)
        assert free.status_code == 200, free.text
        assert free.json()["rate_cents"] == free.json()["cost_cents"] == 0


@pytest.mark.parametrize("invalid", [-1, True, 1.5, 2**63])
def test_special_assignment_prices_reject_invalid_values(harness, invalid):
    with harness.client() as client:
        worker = _create_worker(client)
        response = client.post(
            "/api/projects/P-001/crew-assignments",
            headers=_idempotency_headers(),
            json=assignment_payload(worker["id"], night_shift_rate_cents=invalid),
        )
        assert response.status_code == 422, response.text


def test_special_half_day_and_overflow_batch_are_atomic(harness):
    with harness.client() as client:
        first = create_assignment(client, _create_worker(client)["id"])
        second = create_assignment(
            client,
            _create_worker(client, name="李师傅")["id"],
            pay_basis="hourly",
            night_shift_rate_cents=2**63 - 1,
        )
        half = client.post(
            "/api/projects/P-001/labor-entries",
            headers=_idempotency_headers(),
            json={
                **_single_labor_payload(first["id"], day_fraction="0.500"),
                "work_type": "night_shift",
            },
        )
        assert half.status_code == 422, half.text
        rows = []
        for assignment, changes in [
            (first, {}),
            (second, {"day_fraction": None, "work_minutes": 120}),
        ]:
            row = {
                **_single_labor_payload(assignment["id"]),
                "work_type": "night_shift",
                "expected_revision": None,
                **changes,
            }
            del row["work_date"]
            rows.append(row)
        batch = client.post(
            "/api/projects/P-001/labor-entries/batch",
            headers=_idempotency_headers(),
            json={"work_date": "2026-08-29", "entries": rows},
        )
        assert batch.status_code == 422, batch.text
        assert client.get("/api/projects/P-001/labor-entries").json()["total"] == 0


def test_historical_worker_and_snapshot_survive_assignment_replacement(harness):
    with harness.client() as client:
        worker = _create_worker(client)
        replacement_worker = _create_worker(client, name="新施工员")
        assignment = create_assignment(client, worker["id"])
        entry = create_labor(client, assignment)
        db = connect_database(harness.database_path)
        db.execute(
            "UPDATE workers SET status='inactive', inactive_on='2026-08-28', inactive_reason='停用' WHERE id=?",
            (worker["id"],),
        )
        db.close()
        fixed = update_labor(client, entry, work_type="business_trip")
        assert fixed.status_code == 200, fixed.text
        changed = client.put(
            f"/api/projects/P-001/crew-assignments/{assignment['id']}",
            json={
                **assignment_payload(replacement_worker["id"]),
                "expected_revision": assignment["revision"],
            },
        )
        assert changed.status_code == 200, changed.text
        fixed_again = update_labor(client, fixed.json(), rate_cents=41000)
        assert fixed_again.status_code == 200, fixed_again.text
        assert fixed_again.json()["worker_id"] == worker["id"]
        assert fixed_again.json()["cost_cents"] == 41000


def test_new_prices_are_sensitive_on_input_output_and_audit():
    principal = Principal(
        2, "member", "成员", False, 1, "现场组", frozenset(), frozenset({1}), 1
    )
    for field in ("night_shift_rate_cents", "business_trip_rate_cents"):
        with pytest.raises(HTTPException) as error:
            _authorize_sensitive_input(
                principal, {field: 100}, "workforce.assignments.edit"
            )
        assert error.value.status_code == 403
        assert (
            redact_fields({field: 100}, principal, "workforce.assignments.view")[field]
            is None
        )
        assert (
            redact_fields(
                {"changes": {field: {"before": 100, "after": 200}}},
                principal,
                "workforce.assignments.view",
            )["changes"][field]
            is None
        )


def test_audit_captures_special_prices_and_work_type(harness):
    with harness.client() as client:
        assignment = create_assignment(client, _create_worker(client)["id"])
        entry = create_labor(client, assignment)
    db = connect_database(harness.database_path)
    actor = Principal(
        1, "owner", "主账号", True, None, None, frozenset(), frozenset(), 1
    )
    bind_operation_context(
        db,
        principal=actor,
        request_id="rate-correction",
        action="workforce.labor.edit",
        project_ids=(1,),
        reason=None,
    )
    with transaction(db):
        db.execute(
            "UPDATE labor_entries SET work_type='business_trip', rate_cents=40000, cost_cents=40000 WHERE id=?",
            (entry["id"],),
        )
        db.execute(
            "UPDATE crew_assignments SET night_shift_rate_cents=47000 WHERE id=?",
            (assignment["id"],),
        )
    events = {
        row["resource_type"]: json.loads(row["changes_json"])
        for row in db.execute("SELECT * FROM operation_events")
    }
    assert events["labor_entry"]["work_type"] == {
        "before": "regular",
        "after": "business_trip",
    }
    assert events["crew_assignment"]["night_shift_rate_cents"] == {
        "before": 45000,
        "after": 47000,
    }
    db.close()


def test_migration_preserves_all_legacy_values_including_voided_entries(tmp_path):
    migrations = tmp_path / "old-migrations"
    migrations.mkdir()
    for path in (PROJECT_ROOT / "backend/migrations").glob("*.sql"):
        if path.name < "030":
            shutil.copyfile(path, migrations / path.name)
    db = connect_database(tmp_path / "legacy.sqlite3")
    apply_migrations(db, migrations)
    db.execute(
        "INSERT INTO companies(id,name,created_at,updated_at) VALUES(1,'合成客户','2026-08-29','2026-08-29')"
    )
    db.execute(
        "INSERT INTO projects(id,project_code,project_code_key,company_id,name,status,created_at,updated_at) VALUES(1,'OLD','old',1,'合成项目','active','2026-08-29','2026-08-29')"
    )
    db.execute(
        "INSERT INTO workers(id,name,created_at,updated_at) VALUES(1,'合成工人','2026-08-29','2026-08-29')"
    )
    db.execute(
        "INSERT INTO crew_assignments(id,project_id,worker_id,role,scheduled_start_on,pay_basis,rate_cents,created_at,updated_at) VALUES(1,1,1,'施工','2026-08-29','daily',30000,'2026-08-29','2026-08-29')"
    )
    for entry_id, entry_status in [(1, "active"), (2, "voided")]:
        db.execute(
            "INSERT INTO labor_entries(id,project_id,assignment_id,worker_id,work_date,attendance_status,day_fraction_milli,pay_basis,rate_cents,cost_cents,status,void_reason,voided_at,created_at,updated_at) VALUES(?,1,1,1,?,'present',1000,'daily',30000,30000,?,?,?,'2026-08-29','2026-08-29')",
            (
                entry_id,
                f"2026-08-{28 + entry_id}",
                entry_status,
                "作废" if entry_id == 2 else None,
                "2026-08-30" if entry_id == 2 else None,
            ),
        )
    before = {
        table: [dict(row) for row in db.execute(f"SELECT * FROM {table}")]
        for table in ("crew_assignments", "labor_entries")
    }
    apply_migrations(db, PROJECT_ROOT / "backend/migrations")
    for table, original in before.items():
        after = [dict(row) for row in db.execute(f"SELECT * FROM {table}")]
        assert [{key: row[key] for key in original[0]} for row in after] == original
        for row in after:
            if table == "crew_assignments":
                assert (
                    row["night_shift_rate_cents"]
                    is row["business_trip_rate_cents"]
                    is None
                )
            else:
                assert row["work_type"] == "regular"
    db.close()


def test_batch_preserves_legacy_type_then_applies_explicit_type_change(harness):
    with harness.client() as client:
        assignment = create_assignment(client, _create_worker(client)["id"])
        current = create_labor(client, assignment, work_type="night_shift")
        row = _single_labor_payload(assignment["id"])
        del row["work_date"]
        row.update(expected_revision=current["revision"], notes="旧客户端批量更正")
        headers = _idempotency_headers()
        payload = {"work_date": "2026-08-29", "entries": [row]}
        legacy = client.post(
            "/api/projects/P-001/labor-entries/batch", headers=headers, json=payload
        )
        assert legacy.status_code == 200, legacy.text
        saved = legacy.json()["items"][0]
        assert saved["work_type"] == "night_shift" and saved["cost_cents"] == 45000
        replay = client.post(
            "/api/projects/P-001/labor-entries/batch", headers=headers, json=payload
        )
        assert replay.status_code == 200 and replay.json() == legacy.json()
        row.update(expected_revision=saved["revision"], work_type="business_trip")
        changed = client.post(
            "/api/projects/P-001/labor-entries/batch",
            headers=_idempotency_headers(),
            json=payload,
        )
        assert changed.status_code == 200, changed.text
        assert changed.json()["items"][0]["cost_cents"] == 40000
        row["rate_cents"] = 1
        forbidden = client.post(
            "/api/projects/P-001/labor-entries/batch",
            headers=_idempotency_headers(),
            json=payload,
        )
        assert forbidden.status_code == 422


def test_assignment_switch_preserves_omitted_type_but_uses_target_price(harness):
    with harness.client() as client:
        first = create_assignment(client, _create_worker(client)["id"])
        second = create_assignment(
            client,
            _create_worker(client, name="新施工员")["id"],
            pay_basis="hourly",
            night_shift_rate_cents=5000,
        )
        current = create_labor(client, first, work_type="night_shift")
        changed = update_labor(
            client,
            current,
            assignment_id=second["id"],
            day_fraction=None,
            work_minutes=90,
        )
        assert changed.status_code == 200, changed.text
        assert changed.json()["work_type"] == "night_shift"
        assert (
            changed.json()["pay_basis"] == "hourly"
            and changed.json()["cost_cents"] == 7500
        )


@pytest.mark.parametrize("attendance", ["absent", "leave"])
def test_unpaid_attendance_does_not_require_or_invent_special_rate(harness, attendance):
    with harness.client() as client:
        assignment = create_assignment(
            client, _create_worker(client)["id"], night_shift_rate_cents=None
        )
        unpaid = create_labor(
            client,
            assignment,
            attendance_status=attendance,
            day_fraction=None,
            work_type="night_shift",
        )
        assert unpaid["work_type"] == "regular"
        assert unpaid["rate_cents"] == 30000 and unpaid["cost_cents"] == 0
        existing = create_labor(
            client, assignment, work_date="2026-08-30", work_type="business_trip"
        )
        corrected = update_labor(
            client,
            existing,
            attendance_status=attendance,
            day_fraction=None,
            work_type="night_shift",
        )
        assert corrected.status_code == 200, corrected.text
        assert corrected.json()["work_type"] == "business_trip"
        assert (
            corrected.json()["rate_cents"] == 40000
            and corrected.json()["cost_cents"] == 0
        )


def test_group_member_can_set_rates_and_correct_history_with_salary_access(business):
    owner, _, _ = business
    worker = _create_worker(owner)
    permissions = [
        "projects.view",
        "workforce.view",
        "workforce.manage",
        "dispatches.view",
        "dispatches.manage",
        "sensitive.salary_costs",
    ]
    allowed, _, _ = member(business, permissions, username="foreman")
    restricted, _, _ = member(
        business,
        [key for key in permissions if key != "sensitive.salary_costs"],
        username="viewer",
    )
    try:
        assignment = allowed.post(
            "/api/projects/TEST-1/crew-assignments",
            headers=_idempotency_headers(),
            json=assignment_payload(worker["id"]),
        )
        assert assignment.status_code == 201, assignment.text
        aid = assignment.json()["id"]
        created = allowed.post(
            "/api/projects/TEST-1/labor-entries",
            headers=_idempotency_headers(),
            json={**_single_labor_payload(aid), "work_type": "night_shift"},
        )
        assert created.status_code == 201, created.text
        entry = created.json()
        corrected_payload = {
            **_single_labor_payload(aid),
            "work_type": "business_trip",
            "rate_cents": 42000,
            "expected_revision": entry["revision"],
        }
        path = f"/api/projects/TEST-1/labor-entries/{entry['id']}"
        rejected = restricted.put(path, json=corrected_payload)
        assert rejected.status_code == 403, rejected.text
        corrected = allowed.put(path, json=corrected_payload)
        assert corrected.status_code == 200, corrected.text
        assert corrected.json()["cost_cents"] == 42000
        listed = restricted.get("/api/projects/TEST-1/crew-assignments").json()[
            "items"
        ][0]
        assert (
            listed["night_shift_rate_cents"]
            is listed["business_trip_rate_cents"]
            is None
        )
        audit = allowed.get(f"/api/operation-history/crew_assignment/{aid}")
        assert audit.status_code == 200, audit.text
        assert audit.json()["items"][0]["actor_name"] == "采购张姐"
        hidden_audit = restricted.get(f"/api/operation-history/crew_assignment/{aid}")
        assert hidden_audit.status_code == 200, hidden_audit.text
        assert "45000" not in hidden_audit.text and "40000" not in hidden_audit.text
        assert (
            restricted.get("/api/projects/TEST-2/crew-assignments").status_code == 403
        )
    finally:
        allowed.close()
        restricted.close()


def test_zero_and_cleared_rate_are_distinct_and_do_not_reprice_old_entries(harness):
    with harness.client() as client:
        worker = _create_worker(client)
        assignment = create_assignment(client, worker["id"], night_shift_rate_cents=0)
        current = create_labor(client, assignment, work_type="night_shift")
        assert current["cost_cents"] == 0
        cleared = client.put(
            f"/api/projects/P-001/crew-assignments/{assignment['id']}",
            json={
                **assignment_payload(worker["id"], night_shift_rate_cents=None),
                "expected_revision": assignment["revision"],
            },
        )
        assert (
            cleared.status_code == 200
            and cleared.json()["night_shift_rate_cents"] is None
        )
        correction = update_labor(client, current, notes="保留原零元工价")
        assert correction.status_code == 200 and correction.json()["rate_cents"] == 0
        missing = client.post(
            "/api/projects/P-001/labor-entries",
            headers=_idempotency_headers(),
            json={
                **_single_labor_payload(assignment["id"], work_date="2026-08-30"),
                "work_type": "night_shift",
            },
        )
        assert missing.status_code == 422


@pytest.mark.parametrize("price", [None, -1, True, 2**63])
def test_invalid_historical_price_rejects_without_modifying_record(harness, price):
    with harness.client() as client:
        assignment = create_assignment(client, _create_worker(client)["id"])
        current = create_labor(client, assignment)
        response = update_labor(
            client, current, work_type="night_shift", rate_cents=price
        )
        assert response.status_code == 422
        stored = client.get("/api/projects/P-001/labor-entries").json()["items"][0]
        assert (
            stored["revision"] == current["revision"]
            and stored["work_type"] == "regular"
        )
