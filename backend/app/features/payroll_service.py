"""工资按上工快照发生，付款分配只减少余额，不改变项目成本。"""

from __future__ import annotations

import sqlite3
from dataclasses import dataclass

from backend.app.core.access import Principal, require_permission
from backend.app.features.api_common import ApiError

MAX_SAFE_INTEGER = 2**53 - 1


@dataclass(frozen=True)
class EntryFilter:
    from_date: str | None = None
    to_date: str | None = None
    project_id: int | None = None


ALL_ENTRIES = EntryFilter()


def conflict(detail: str, code: str = "PAYROLL_CONFLICT") -> ApiError:
    return ApiError(409, detail, code)


def safe_total(value: int) -> int:
    if abs(value) > MAX_SAFE_INTEGER:
        raise conflict(
            "工资金额或数量超出安全整数范围，请缩小统计范围",
            "PAYROLL_TOTAL_OUT_OF_RANGE",
        )
    return value


def worker_projects(connection: sqlite3.Connection, worker_id: int) -> list[dict]:
    return [
        dict(row)
        for row in connection.execute(
            """SELECT id, project_code, name AS project_name FROM projects WHERE id IN (
            SELECT project_id FROM labor_entries WHERE worker_id = ?
            UNION SELECT project_id FROM crew_assignments WHERE worker_id = ?
            UNION SELECT s.project_id FROM payroll_payment_projects s
                JOIN payroll_payments p ON p.id = s.payment_id WHERE p.worker_id = ?
        ) ORDER BY project_code, id""",
            (worker_id, worker_id, worker_id),
        )
    ]


def can_see(principal: Principal, project_id: int) -> bool:
    return principal.is_owner or project_id in principal.project_ids


def require_worker(
    connection: sqlite3.Connection, principal: Principal, worker_id: int
) -> dict:
    row = connection.execute(
        "SELECT id, name, status FROM workers WHERE id = ?", (worker_id,)
    ).fetchone()
    if row is None or (
        not principal.is_owner
        and not any(
            can_see(principal, project["id"])
            for project in worker_projects(connection, worker_id)
        )
    ):
        raise ApiError(404, "找不到可查看的人员", "PAYROLL_WORKER_NOT_FOUND")
    return dict(row)


def opening_payment(connection: sqlite3.Connection, worker_id: int) -> dict | None:
    row = connection.execute(
        "SELECT * FROM payroll_payments WHERE worker_id = ? AND kind = 'opening' AND status = 'active'",
        (worker_id,),
    ).fetchone()
    return dict(row) if row else None


def require_opening(connection: sqlite3.Connection, worker_id: int) -> dict:
    opening = opening_payment(connection, worker_id)
    if opening is None:
        raise conflict("请先核对并补录期初累计已付", "PAYROLL_OPENING_REQUIRED")
    return opening


def entries(
    connection: sqlite3.Connection,
    principal: Principal | None,
    worker_id: int,
    filters: EntryFilter = ALL_ENTRIES,
) -> list[dict]:
    conditions = [
        "e.worker_id = ?",
        "(e.status = 'active' OR EXISTS (SELECT 1 FROM payroll_payment_allocations a WHERE a.entry_id = e.id))",
    ]
    params: list = [worker_id]
    if principal is not None and not principal.is_owner:
        ids = sorted(principal.project_ids)
        conditions.append(
            f"e.project_id IN ({','.join('?' for _ in ids)})" if ids else "0 = 1"
        )
        params.extend(ids)
    for clause, value in (
        ("e.work_date >= ?", filters.from_date),
        ("e.work_date <= ?", filters.to_date),
        ("e.project_id = ?", filters.project_id),
    ):
        if value is not None:
            conditions.append(clause)
            params.append(value)
    rows = connection.execute(
        f"""SELECT e.*, p.project_code, p.name AS project_name,
            COALESCE((SELECT SUM(a.amount_cents) FROM payroll_payment_allocations a
                JOIN payroll_payments payment ON payment.id = a.payment_id
                WHERE a.entry_id = e.id AND payment.status = 'active'), 0) AS paid_cents
            FROM labor_entries e JOIN projects p ON p.id = e.project_id
            WHERE {" AND ".join(conditions)} ORDER BY e.work_date, e.id""",
        params,
    ).fetchall()
    result = []
    for row in rows:
        item = dict(row)
        item["earned_cents"] = (
            item["cost_cents"]
            if item["status"] == "active" and item["attendance_status"] == "present"
            else 0
        )
        item["balance_cents"] = safe_total(item["earned_cents"] - item["paid_cents"])
        safe_total(item["cost_cents"])
        safe_total(item["rate_cents"])
        result.append(item)
    return result


def summary(rows: list[dict]) -> dict:
    active = [
        row
        for row in rows
        if row["status"] == "active" and row["attendance_status"] == "present"
    ]
    result = {
        "earned_cents": sum(row["earned_cents"] for row in rows),
        "paid_cents": sum(row["paid_cents"] for row in rows),
        "balance_cents": sum(row["balance_cents"] for row in rows),
        "unpaid_cents": sum(max(row["balance_cents"], 0) for row in rows),
        "credit_cents": sum(max(-row["balance_cents"], 0) for row in rows),
        "day_milli": sum(row["day_fraction_milli"] or 0 for row in active),
        "attendance_days": len({row["work_date"] for row in active}),
        "business_trip_days": len(
            {row["work_date"] for row in active if row["work_type"] == "business_trip"}
        ),
        "night_shift_days": len(
            {row["work_date"] for row in active if row["work_type"] == "night_shift"}
        ),
        "work_minutes": sum(row["work_minutes"] or 0 for row in active),
        **{
            f"{kind}_wage_cents": sum(
                row["earned_cents"] for row in active if row["work_type"] == kind
            )
            for kind in ("regular", "night_shift", "business_trip")
        },
    }
    return {key: safe_total(value) for key, value in result.items()}


def entry_dto(row: dict) -> dict:
    fields = (
        "id",
        "worker_id",
        "project_code",
        "project_name",
        "work_date",
        "work_type",
        "attendance_status",
        "pay_basis",
        "work_minutes",
        "rate_cents",
        "cost_cents",
        "paid_cents",
        "balance_cents",
        "status",
        "revision",
    )
    milli = row["day_fraction_milli"]
    return {
        **{key: row[key] for key in fields},
        "day_fraction": f"{milli // 1000}.{milli % 1000:03d}"
        if milli is not None
        else None,
    }


def payment_projects(connection: sqlite3.Connection, payment_id: int) -> set[int]:
    return {
        row[0]
        for row in connection.execute(
            "SELECT project_id FROM payroll_payment_projects WHERE payment_id = ?",
            (payment_id,),
        )
    }


def require_payment_scope(
    connection: sqlite3.Connection,
    principal: Principal,
    payment_id: int,
    permission: str,
) -> dict:
    row = connection.execute(
        "SELECT * FROM payroll_payments WHERE id = ?", (payment_id,)
    ).fetchone()
    if row is None:
        raise ApiError(404, "工资付款记录不存在", "PAYROLL_PAYMENT_NOT_FOUND")
    projects = payment_projects(connection, payment_id)
    for project_id in projects:
        require_permission(principal, permission, project_id=project_id)
    # 没有任何项目的期初仅主账号可操作，防止全局人员数据越权。
    if not projects:
        require_worker(connection, principal, row["worker_id"])
    return dict(row)


def payment_dto(
    connection: sqlite3.Connection,
    principal: Principal,
    payment: dict,
    filters: EntryFilter = ALL_ENTRIES,
) -> dict | None:
    projects = payment_projects(connection, payment["id"])
    visible_projects = {
        project
        for project in projects
        if can_see(principal, project)
        and (filters.project_id is None or project == filters.project_id)
    }
    allocations = [
        dict(row)
        for row in connection.execute(
            """SELECT a.entry_id, a.project_id, a.amount_cents, p.project_code,
            p.name AS project_name, e.work_date FROM payroll_payment_allocations a
            JOIN projects p ON p.id = a.project_id JOIN labor_entries e ON e.id = a.entry_id
            WHERE a.payment_id = ? ORDER BY e.work_date, e.id""",
            (payment["id"],),
        )
    ]
    visible = [
        row
        for row in allocations
        if row["project_id"] in visible_projects
        and (filters.from_date is None or row["work_date"] >= filters.from_date)
        and (filters.to_date is None or row["work_date"] <= filters.to_date)
    ]
    if not visible and allocations and payment["kind"] != "opening":
        return None
    if not visible_projects and not (
        principal.is_owner and not projects and filters.project_id is None
    ):
        return None
    partial = visible_projects != projects or len(visible) != len(allocations)
    fields = (
        "id",
        "kind",
        "paid_on",
        "cutoff_on",
        "payment_method",
        "notes",
        "status",
        "void_reason",
        "revision",
        "actor_name",
        "created_at",
    )
    result = {key: payment[key] for key in fields}
    result.update(
        amount_cents=safe_total(sum(row["amount_cents"] for row in visible)),
        partially_visible=partial,
        allocations=[
            {key: value for key, value in row.items() if key != "project_id"}
            for row in visible
        ],
    )
    if partial:
        result["notes"] = None
        result["void_reason"] = None
    return result


def worker_detail(
    connection: sqlite3.Connection,
    principal: Principal,
    worker_id: int,
    filters: EntryFilter,
) -> dict:
    worker = require_worker(connection, principal, worker_id)
    projects = worker_projects(connection, worker_id)
    limited = any(not can_see(principal, project["id"]) for project in projects)
    opening = opening_payment(connection, worker_id)
    return {
        "worker": worker,
        "summary": summary(entries(connection, principal, worker_id, filters)),
        "initialized": opening is not None,
        "opening_payment": payment_dto(connection, principal, opening)
        if opening
        else None,
        "can_initialize": opening is None
        and not limited
        and (principal.is_owner or "payroll.initialize" in principal.permissions),
        "scope_limited": limited,
        "projects": [
            {key: project[key] for key in ("project_code", "project_name")}
            for project in projects
            if can_see(principal, project["id"])
        ],
    }


def ensure_no_credit(connection: sqlite3.Connection, worker_id: int) -> None:
    # 范围外的多付同样阻止再次付款，但错误不暴露项目、金额或备注。
    if any(row["balance_cents"] < 0 for row in entries(connection, None, worker_id)):
        raise conflict(
            "该人员存在待核对的多付分配，请先核对或冲销相关付款",
            "PAYROLL_CREDIT_REQUIRES_REVIEW",
        )


def allocate(
    rows: list[dict], amount: int, *, include_unallocated: bool = False
) -> list[dict]:
    available = safe_total(sum(max(row["balance_cents"], 0) for row in rows))
    if amount > available:
        raise conflict("分配金额超过未结算工资余额", "PAYROLL_AMOUNT_EXCEEDS_BALANCE")
    remaining = amount
    result = []
    for row in rows:
        unpaid = max(row["balance_cents"], 0)
        if not unpaid:
            continue
        value = min(unpaid, remaining)
        if value or include_unallocated:
            result.append(
                {
                    "entry_id": row["id"],
                    "expected_revision": row["revision"],
                    "project_id": row["project_id"],
                    "project_code": row["project_code"],
                    "project_name": row["project_name"],
                    "work_date": row["work_date"],
                    "unpaid_cents": unpaid,
                    "amount_cents": value,
                }
            )
        remaining -= value
    return result


def insert_payment(
    connection: sqlite3.Connection,
    principal: Principal,
    worker_id: int,
    payload: dict,
    kind: str,
    allocations: list[dict],
    projects: set[int],
    timestamp: str,
) -> dict:
    cursor = connection.execute(
        """INSERT INTO payroll_payments(worker_id,kind,amount_cents,paid_on,cutoff_on,payment_method,notes,actor_id,actor_name,created_at,updated_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,?)""",
        (
            worker_id,
            kind,
            payload["amount_cents"],
            payload.get("paid_on"),
            payload.get("cutoff_on"),
            payload.get("payment_method"),
            payload["notes"],
            principal.user_id,
            principal.display_name,
            timestamp,
            timestamp,
        ),
    )
    identifier = cursor.lastrowid
    connection.executemany(
        "INSERT INTO payroll_payment_projects(payment_id,project_id) VALUES(?,?)",
        [(identifier, project) for project in sorted(projects)],
    )
    connection.executemany(
        "INSERT INTO payroll_payment_allocations(payment_id,entry_id,project_id,amount_cents) VALUES(?,?,?,?)",
        [
            (identifier, row["entry_id"], row["project_id"], row["amount_cents"])
            for row in allocations
        ],
    )
    payment = dict(
        connection.execute(
            "SELECT * FROM payroll_payments WHERE id = ?", (identifier,)
        ).fetchone()
    )
    return payment_dto(connection, principal, payment)
