"""通过完整应用验证工资路由、授权、幂等和就地操作记录的接线。"""

from uuid import uuid4

import pytest

from backend.app.main import _is_frontend_navigation
from backend.tests.features.test_business_access import business as _business
from backend.tests.features.test_business_access import member

business = _business


def test_payroll_direct_navigation_and_reload_return_frontend():
    for path in ("/payroll", "/payroll/", "/payroll/workers/1"):
        assert _is_frontend_navigation(path, {"method": "GET", "path": path, "headers": [(b"accept", b"text/html")]})
    assert not _is_frontend_navigation("/api/payroll/workers", {"method": "GET", "path": "/api/payroll/workers", "headers": [(b"accept", b"text/html")]})


@pytest.fixture
def seeded(business):
    owner, app, db = business
    db.execute("INSERT INTO workers(id,name,created_at,updated_at) VALUES(1,'工资合成人员','2026-12-01','2026-12-01')")
    for project in (1, 2):
        db.execute("""INSERT INTO crew_assignments(id,project_id,worker_id,role,scheduled_start_on,pay_basis,rate_cents,created_at,updated_at)
            VALUES(?,?,1,'电工','2026-11-01','daily',20000,'2026-12-01','2026-12-01')""", (project, project))
        db.execute("""INSERT INTO labor_entries(id,project_id,assignment_id,worker_id,work_date,attendance_status,day_fraction_milli,pay_basis,rate_cents,cost_cents,work_type,created_at,updated_at)
            VALUES(?,?,?,1,'2026-11-01','present',1000,'daily',20000,20000,'regular','2026-12-01','2026-12-01')""", (project, project, project))
    return owner, app, db


def post(client, path, body, key=None):
    return client.post(path, json=body, headers={"Idempotency-Key": key or str(uuid4())})


def initialize(owner):
    response = post(owner, "/api/payroll/workers/1/opening", {
        "cutoff_on": "2026-11-30", "amount_cents": 0, "notes": "纸账核对后期初为零",
    })
    assert response.status_code == 201, response.text
    return response.json()


def payment_body():
    return {"paid_on": "2026-12-01", "amount_cents": 5000, "payment_method": "bank_transfer",
        "notes": "整笔付款私有备注", "allocations": [
            {"entry_id": 1, "expected_revision": 1, "amount_cents": 2000},
            {"entry_id": 2, "expected_revision": 1, "amount_cents": 3000},
        ]}


def test_application_payment_history_is_atomic_and_scoped_to_all_projects(seeded):
    owner, _, db = seeded
    initial = initialize(owner)
    key = str(uuid4())
    response = post(owner, "/api/payroll/workers/1/payments", payment_body(), key)
    assert response.status_code == 201, response.text
    payment = response.json()
    assert payment["actor_name"] == "主账号"
    repeated = post(owner, "/api/payroll/workers/1/payments", payment_body(), key)
    assert repeated.status_code == 201 and repeated.json()["id"] == payment["id"]
    history = owner.get(f"/api/operation-history/payroll_payment/{payment['id']}")
    assert history.status_code == 200, history.text
    event = history.json()["items"][0]
    assert event["action"] == "payroll.pay" and event["actor_name"] == "主账号"
    assert len(history.json()["items"]) == 1
    assert {row[0] for row in db.execute("SELECT project_id FROM operation_event_projects WHERE event_id=?", (event["id"],))} == {1, 2}
    opening_history = owner.get(f"/api/operation-history/payroll_payment/{initial['id']}").json()["items"]
    assert opening_history[0]["action"] == "payroll.initialize"
    result = post(owner, f"/api/payroll/payments/{payment['id']}/void", {"expected_revision": 1, "reason": "登记金额有误"})
    assert result.status_code == 200, result.text
    events = owner.get(f"/api/operation-history/payroll_payment/{payment['id']}").json()["items"]
    assert [row["action"] for row in events] == ["payroll.reverse", "payroll.pay"]
    assert db.execute("SELECT SUM(cost_cents) FROM labor_entries").fetchone()[0] == 40000


def test_application_project_limited_member_cannot_read_or_void_whole_payment(seeded):
    owner, _, _ = seeded
    keys = ["projects.view", "workforce.view", "sensitive.salary_costs", "payroll.view", "payroll.pay", "payroll.initialize", "payroll.reverse"]
    limited, _, _ = member(seeded, keys)
    detail = limited.get("/api/payroll/workers/1")
    assert detail.status_code == 200, detail.text
    assert detail.json()["summary"]["earned_cents"] == 20000
    assert detail.json()["can_initialize"] is False
    initialize(owner)
    result = post(owner, "/api/payroll/workers/1/payments", payment_body())
    assert result.status_code == 201, result.text
    payment_id = result.json()["id"]
    listed = limited.get("/api/payroll/workers/1/payments").json()["items"]
    visible = next(row for row in listed if row["id"] == payment_id)
    assert visible["amount_cents"] == 2000 and visible["partially_visible"] is True
    assert "整笔付款私有备注" not in str(visible) and "TEST-2" not in str(visible)
    assert limited.get(f"/api/operation-history/payroll_payment/{payment_id}").status_code == 403
    assert post(limited, f"/api/payroll/payments/{payment_id}/void", {"expected_revision": 1, "reason": "越权冲销"}).status_code == 403
    assert limited.get("/api/payroll/workers/1?project_code=TEST-2").status_code == 403


def test_application_group_can_pay_then_loses_replay_access_after_permission_revoked(seeded):
    owner, _, _ = seeded
    initialize(owner)
    keys = ["projects.view", "workforce.view", "sensitive.salary_costs", "payroll.view", "payroll.pay"]
    client, _, group = member(seeded, keys)
    body = payment_body()
    body.update(amount_cents=2000, allocations=body["allocations"][:1])
    key = str(uuid4())
    result = post(client, "/api/payroll/workers/1/payments", body, key)
    assert result.status_code == 201, result.text
    assert result.json()["actor_name"] == "采购张姐"
    group_state = owner.get("/api/workgroups").json()
    current = next(row for row in group_state if row["id"] == group["id"])
    changed = owner.put(f"/api/workgroups/{group['id']}/access", json={
        "expected_revision": current["revision"], "permission_keys": ["projects.view", "workforce.view"], "project_ids": [1],
    })
    assert changed.status_code == 200, changed.text
    assert post(client, "/api/payroll/workers/1/payments", body, key).status_code == 403
    assert client.get("/api/payroll/workers").status_code == 403
    assert owner.get("/api/payroll/workers/1").json()["summary"]["paid_cents"] == 2000


def test_unassigned_worker_opening_history_is_owner_only(seeded):
    owner, _, db = seeded
    db.execute("INSERT INTO workers(id,name,created_at,updated_at) VALUES(2,'未派工人员','2026-12-01','2026-12-01')")
    created = post(owner, "/api/payroll/workers/2/opening", {
        "cutoff_on": "2026-11-30", "amount_cents": 0, "notes": "无项目的私有期初备注",
    })
    assert created.status_code == 201, created.text
    path = f"/api/operation-history/payroll_payment/{created.json()['id']}"
    limited, _, _ = member(seeded, ["projects.view", "workforce.view", "sensitive.salary_costs", "payroll.view"])
    assert limited.get("/api/payroll/workers/2").status_code == 404
    assert limited.get(path).status_code == 404
    assert owner.get(path).json()["items"][0]["action"] == "payroll.initialize"
