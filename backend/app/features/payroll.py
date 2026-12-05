from __future__ import annotations

import hashlib
import json
import logging
import sqlite3
from collections.abc import Callable
from datetime import date, datetime, timezone
from uuid import UUID

from fastapi import APIRouter, Depends, Request
from fastapi.responses import JSONResponse

from backend.app.core.access import Principal, require_permission, require_principal
from backend.app.core.config import Settings
from backend.app.core.database import transaction_immediate
from backend.app.core.storage_paths import normalize_project_code, project_code_identity
from backend.app.features import payroll_service as service
from backend.app.features.api_common import (
    ApiError,
    ApiErrorRoute,
    idempotency_scope,
    restore_idempotent_response,
    save_idempotent_response,
)

logger = logging.getLogger(__name__)


class PayrollRoute(ApiErrorRoute):
    def get_route_handler(self):
        original = super().get_route_handler()

        async def handler(request: Request):
            try:
                return await original(request)
            except sqlite3.Error:
                logger.exception("Payroll database operation failed")
                return JSONResponse(
                    ApiError(
                        500, "工资操作失败，请重试", "PAYROLL_OPERATION_FAILED"
                    ).body(),
                    status_code=500,
                )

        return handler


def _invalid(field: str, message: str) -> ApiError:
    return ApiError(
        422,
        "工资请求参数无效",
        "INVALID_PAYROLL_PAYLOAD",
        field_errors={field: message},
    )


def _integer(value: object, field: str, *, minimum: int = 0) -> int:
    if type(value) is not int or not minimum <= value <= service.MAX_SAFE_INTEGER:
        raise _invalid(
            field, f"必须为 {minimum} 至 {service.MAX_SAFE_INTEGER} 范围内整数"
        )
    return value


def _identifier(value: str) -> int:
    if not value.isascii() or not value.isdigit() or len(value) > 16:
        raise _invalid("id", "必须为正整数")
    return _integer(int(value), "id", minimum=1)


def _date(value: object, field: str) -> str:
    try:
        if (
            not isinstance(value, str)
            or len(value) != 10
            or date.fromisoformat(value).isoformat() != value
        ):
            raise ValueError
    except ValueError:
        raise _invalid(field, "必须为有效的 YYYY-MM-DD 日期") from None
    return value


def _text(value: object, field: str, *, required: bool = False) -> str | None:
    if value is None and not required:
        return None
    if not isinstance(value, str) or len(value) > 4000:
        raise _invalid(field, "必须为不超过 4000 字符的文本")
    normalized = value.strip()
    if required and not normalized:
        raise _invalid(field, "不能为空")
    return normalized or None


async def _body(request: Request, fields: set[str]) -> dict:
    try:
        body = await request.json()
    except (ValueError, UnicodeError, RecursionError):
        raise _invalid("body", "必须为有效 JSON") from None
    if not isinstance(body, dict) or set(body) != fields:
        raise _invalid("body", "字段缺失或存在未知字段")
    return body


def _query(request: Request, name: str) -> str | None:
    values = request.query_params.getlist(name)
    if len(values) > 1:
        raise _invalid(name, "只能指定一次")
    return values[0] if values else None


def _pagination(request: Request) -> tuple[int, int]:
    result = []
    for name, default, limit in (
        ("page", 1, service.MAX_SAFE_INTEGER),
        ("page_size", 50, 200),
    ):
        raw = _query(request, name)
        if raw is None:
            value = default
        elif not raw.isascii() or not raw.isdigit() or len(raw) > 16:
            raise _invalid(name, "必须为正整数")
        else:
            value = int(raw)
        if not 1 <= value <= limit:
            raise _invalid(name, "超出分页范围")
        result.append(value)
    return result[0], result[1]


def _page(items: list[dict], pagination: tuple[int, int]) -> dict:
    page, page_size = pagination
    return {
        "items": items[(page - 1) * page_size : page * page_size],
        "total": len(items),
        "page": page,
        "page_size": page_size,
    }


def _filters(
    connection: sqlite3.Connection,
    principal: Principal,
    from_date: object,
    to_date: object,
    project_code: object,
) -> service.EntryFilter:
    start = _date(from_date, "from") if from_date is not None else None
    end = _date(to_date, "to") if to_date is not None else None
    if start is not None and end is not None and start > end:
        raise _invalid("to", "结束日不能早于开始日")
    project_id = None
    if project_code is not None and project_code != "":
        try:
            if not isinstance(project_code, str):
                raise TypeError
            code = normalize_project_code(project_code)
        except (TypeError, ValueError):
            raise _invalid("project_code", "项目编号无效") from None
        row = connection.execute(
            "SELECT id FROM projects WHERE project_code_key = ?",
            (project_code_identity(code),),
        ).fetchone()
        if row is None:
            raise ApiError(404, "项目不存在", "PROJECT_NOT_FOUND")
        project_id = row[0]
        require_permission(principal, "payroll.view", project_id=project_id)
    return service.EntryFilter(start, end, project_id)


def _request_filters(
    connection: sqlite3.Connection, principal: Principal, request: Request
) -> service.EntryFilter:
    return _filters(
        connection,
        principal,
        _query(request, "from"),
        _query(request, "to"),
        _query(request, "project_code"),
    )


def _authorize(
    request: Request,
    connection: sqlite3.Connection,
    settings: Settings,
    permission: str,
) -> Principal:
    principal = require_principal(request, connection, settings.session_secret)
    for key in ("workforce.view", "sensitive.salary_costs", "payroll.view", permission):
        require_permission(principal, key)
    return principal


def _idempotent(
    connection: sqlite3.Connection,
    request: Request,
    settings: Settings,
    permission: str,
    payload: dict,
    operation: Callable[[Principal], dict],
    timestamp: str,
    *,
    response_status: int = 201,
    opening_worker: int | None = None,
) -> dict:
    keys = request.headers.getlist("idempotency-key")
    try:
        if len(keys) != 1:
            raise ValueError
        key = str(UUID(keys[0]))
    except (ValueError, AttributeError):
        raise _invalid("Idempotency-Key", "必须提供单个 UUID") from None
    request_hash = hashlib.sha256(
        json.dumps(
            payload, sort_keys=True, ensure_ascii=False, separators=(",", ":")
        ).encode()
    ).hexdigest()
    with transaction_immediate(connection):
        principal = _authorize(request, connection, settings, permission)
        if opening_worker is not None:
            service.require_worker(connection, principal, opening_worker)
            for project in service.worker_projects(connection, opening_worker):
                require_permission(principal, permission, project_id=project["id"])
        scope = idempotency_scope(request)
        previous = restore_idempotent_response(
            connection, scope=scope, key=key, request_hash=request_hash
        )
        if previous is not None:
            payment = service.require_payment_scope(
                connection, principal, previous["id"], permission
            )
            return service.payment_dto(connection, principal, payment)
        response = operation(principal)
        save_idempotent_response(
            connection,
            scope=scope,
            key=key,
            request_hash=request_hash,
            response=response,
            response_status=response_status,
            resource_type="payroll_payment",
            resource_id=response["id"],
            created_at=timestamp,
        )
        return response


def create_payroll_router(
    get_connection: Callable[..., sqlite3.Connection],
    get_settings: Callable[..., Settings],
    *,
    clock: Callable[[], datetime] | None = None,
) -> APIRouter:
    router = APIRouter(route_class=PayrollRoute, tags=["payroll"])
    connection_dependency = Depends(get_connection)
    settings_dependency = Depends(get_settings)
    now = clock or (lambda: datetime.now(timezone.utc))

    def permission_dependency(permission: str):
        def dependency(
            request: Request,
            connection: sqlite3.Connection = connection_dependency,
            settings: Settings = settings_dependency,
        ):
            return _authorize(request, connection, settings, permission)

        return Depends(dependency)

    view = permission_dependency("payroll.view")
    pay = permission_dependency("payroll.pay")
    initialize = permission_dependency("payroll.initialize")
    reverse = permission_dependency("payroll.reverse")

    @router.get("/api/payroll/workers")
    def list_payroll_workers(
        request: Request,
        principal: Principal = view,
        connection: sqlite3.Connection = connection_dependency,
    ):
        pagination = _pagination(request)
        filters = _request_filters(connection, principal, request)
        query = (_query(request, "query") or "").strip().casefold()
        result = []
        for worker in connection.execute(
            "SELECT id,name,status FROM workers ORDER BY name,id"
        ):
            if query not in worker["name"].casefold():
                continue
            projects = service.worker_projects(connection, worker["id"])
            if not principal.is_owner and not any(
                service.can_see(principal, project["id"]) for project in projects
            ):
                continue
            if filters.project_id is not None and not any(
                project["id"] == filters.project_id for project in projects
            ):
                continue
            rows = service.entries(connection, principal, worker["id"], filters)
            if (filters.from_date or filters.to_date) and not rows:
                continue
            result.append(
                {
                    "worker_id": worker["id"],
                    "worker_name": worker["name"],
                    "worker_status": worker["status"],
                    "summary": service.summary(rows),
                    "initialized": service.opening_payment(connection, worker["id"])
                    is not None,
                }
            )
        return _page(result, pagination)

    @router.get("/api/payroll/workers/{worker_id}")
    def get_payroll_worker(
        request: Request,
        worker_id: str,
        principal: Principal = view,
        connection: sqlite3.Connection = connection_dependency,
    ):
        return service.worker_detail(
            connection,
            principal,
            _identifier(worker_id),
            _request_filters(connection, principal, request),
        )

    @router.get("/api/payroll/workers/{worker_id}/entries")
    def list_payroll_entries(
        request: Request,
        worker_id: str,
        principal: Principal = view,
        connection: sqlite3.Connection = connection_dependency,
    ):
        identifier = _identifier(worker_id)
        service.require_worker(connection, principal, identifier)
        filters = _request_filters(connection, principal, request)
        rows = service.entries(connection, principal, identifier, filters)
        return _page(
            [service.entry_dto(row) for row in reversed(rows)], _pagination(request)
        )

    @router.get("/api/payroll/workers/{worker_id}/payments")
    def list_payroll_payments(
        request: Request,
        worker_id: str,
        principal: Principal = view,
        connection: sqlite3.Connection = connection_dependency,
    ):
        identifier = _identifier(worker_id)
        service.require_worker(connection, principal, identifier)
        filters = _request_filters(connection, principal, request)
        result = []
        for row in connection.execute(
            "SELECT * FROM payroll_payments WHERE worker_id = ? ORDER BY id DESC",
            (identifier,),
        ):
            item = service.payment_dto(connection, principal, dict(row), filters)
            if item is not None:
                result.append(item)
        return _page(result, _pagination(request))

    @router.post("/api/payroll/workers/{worker_id}/opening", status_code=201)
    async def create_payroll_opening(
        request: Request,
        worker_id: str,
        principal: Principal = initialize,
        connection: sqlite3.Connection = connection_dependency,
        settings: Settings = settings_dependency,
    ):
        identifier = _identifier(worker_id)
        raw = await _body(request, {"cutoff_on", "amount_cents", "notes"})
        payload = {
            "cutoff_on": _date(raw["cutoff_on"], "cutoff_on"),
            "amount_cents": _integer(raw["amount_cents"], "amount_cents"),
            "notes": _text(raw["notes"], "notes"),
        }
        timestamp = now().isoformat()

        def operation(actor: Principal):
            if service.opening_payment(connection, identifier):
                raise service.conflict(
                    "该人员已有有效期初，请先冲销后再更正", "PAYROLL_OPENING_EXISTS"
                )
            service.ensure_no_credit(connection, identifier)
            projects = {
                project["id"]
                for project in service.worker_projects(connection, identifier)
            }
            rows = service.entries(
                connection,
                actor,
                identifier,
                service.EntryFilter(to_date=payload["cutoff_on"]),
            )
            allocations = service.allocate(rows, payload["amount_cents"])
            return service.insert_payment(
                connection,
                actor,
                identifier,
                payload,
                "opening",
                allocations,
                projects,
                timestamp,
            )

        return _idempotent(
            connection,
            request,
            settings,
            "payroll.initialize",
            payload,
            operation,
            timestamp,
            opening_worker=identifier,
        )

    @router.post("/api/payroll/workers/{worker_id}/preview")
    async def preview_payroll_payment(
        request: Request,
        worker_id: str,
        principal: Principal = pay,
        connection: sqlite3.Connection = connection_dependency,
    ):
        identifier = _identifier(worker_id)
        service.require_worker(connection, principal, identifier)
        raw = await _body(
            request, {"amount_cents", "from_date", "to_date", "project_code"}
        )
        amount = _integer(raw["amount_cents"], "amount_cents")
        filters = _filters(
            connection, principal, raw["from_date"], raw["to_date"], raw["project_code"]
        )
        service.require_opening(connection, identifier)
        if amount > 0:
            service.ensure_no_credit(connection, identifier)
        rows = service.entries(connection, principal, identifier, filters)
        allocations = service.allocate(rows, amount, include_unallocated=True)
        return {
            "available_cents": service.safe_total(
                sum(max(row["balance_cents"], 0) for row in rows)
            ),
            "allocations": [
                {key: value for key, value in row.items() if key != "project_id"}
                for row in allocations
            ],
        }

    @router.post("/api/payroll/workers/{worker_id}/payments", status_code=201)
    async def create_payroll_payment(
        request: Request,
        worker_id: str,
        principal: Principal = pay,
        connection: sqlite3.Connection = connection_dependency,
        settings: Settings = settings_dependency,
    ):
        identifier = _identifier(worker_id)
        raw = await _body(
            request,
            {"paid_on", "amount_cents", "payment_method", "notes", "allocations"},
        )
        method = raw["payment_method"]
        if not isinstance(method, str) or method not in {
            "bank_transfer",
            "cash",
            "other",
        }:
            raise _invalid("payment_method", "付款方式无效")
        if (
            not isinstance(raw["allocations"], list)
            or not 1 <= len(raw["allocations"]) <= 5000
        ):
            raise _invalid("allocations", "必须包含 1 至 5000 条分配")
        allocations = []
        for index, row in enumerate(raw["allocations"]):
            if not isinstance(row, dict) or set(row) != {
                "entry_id",
                "expected_revision",
                "amount_cents",
            }:
                raise _invalid(f"allocations.{index}", "分配字段无效")
            allocations.append(
                {
                    key: _integer(value, f"allocations.{index}.{key}", minimum=1)
                    for key, value in row.items()
                }
            )
        if len({row["entry_id"] for row in allocations}) != len(allocations):
            raise _invalid("allocations", "同一上工记录不可重复分配")
        amount = _integer(raw["amount_cents"], "amount_cents", minimum=1)
        if sum(row["amount_cents"] for row in allocations) != amount:
            raise _invalid("allocations", "分配合计必须等于付款金额")
        payload = {
            "paid_on": _date(raw["paid_on"], "paid_on"),
            "amount_cents": amount,
            "payment_method": method,
            "notes": _text(raw["notes"], "notes"),
            "allocations": allocations,
        }
        timestamp = now().isoformat()

        def operation(actor: Principal):
            service.require_worker(connection, actor, identifier)
            opening = service.require_opening(connection, identifier)
            if payload["paid_on"] <= opening["cutoff_on"]:
                raise _invalid("paid_on", "后续付款日期必须晚于期初截止日")
            service.ensure_no_credit(connection, identifier)
            rows = {
                row["id"]: row for row in service.entries(connection, None, identifier)
            }
            validated = []
            projects = set()
            for allocation in allocations:
                row = rows.get(allocation["entry_id"])
                if row is None:
                    raise _invalid("allocations", "上工记录不存在或不属于该人员")
                require_permission(actor, "payroll.pay", project_id=row["project_id"])
                if row["revision"] != allocation["expected_revision"]:
                    raise ApiError(
                        409,
                        "上工记录已变更，请刷新后重新分配",
                        "REVISION_CONFLICT",
                        current_revision=row["revision"],
                    )
                if row["balance_cents"] < allocation["amount_cents"]:
                    raise service.conflict(
                        "分配金额超过当前未结算工资余额，请重新预览",
                        "PAYROLL_AMOUNT_EXCEEDS_BALANCE",
                    )
                projects.add(row["project_id"])
                validated.append({**allocation, "project_id": row["project_id"]})
            return service.insert_payment(
                connection,
                actor,
                identifier,
                payload,
                "payment",
                validated,
                projects,
                timestamp,
            )

        return _idempotent(
            connection, request, settings, "payroll.pay", payload, operation, timestamp
        )

    @router.post("/api/payroll/payments/{payment_id}/void")
    async def void_payroll_payment(
        request: Request,
        payment_id: str,
        principal: Principal = reverse,
        connection: sqlite3.Connection = connection_dependency,
        settings: Settings = settings_dependency,
    ):
        identifier = _identifier(payment_id)
        raw = await _body(request, {"expected_revision", "reason"})
        payload = {
            "expected_revision": _integer(
                raw["expected_revision"], "expected_revision", minimum=1
            ),
            "reason": _text(raw["reason"], "reason", required=True),
        }
        timestamp = now().isoformat()

        def operation(actor: Principal):
            payment = service.require_payment_scope(
                connection, actor, identifier, "payroll.reverse"
            )
            if payment["revision"] != payload["expected_revision"]:
                raise ApiError(
                    409,
                    "付款记录已变更，请刷新后重试",
                    "REVISION_CONFLICT",
                    current_revision=payment["revision"],
                )
            if payment["status"] != "active":
                raise service.conflict("付款已冲销", "PAYROLL_PAYMENT_ALREADY_VOIDED")
            if (
                payment["kind"] == "opening"
                and connection.execute(
                    "SELECT 1 FROM payroll_payments WHERE worker_id = ? AND kind = 'payment' AND status = 'active' LIMIT 1",
                    (payment["worker_id"],),
                ).fetchone()
            ):
                raise service.conflict(
                    "请先冲销该人员有效的后续付款，再冲销期初",
                    "PAYROLL_OPENING_HAS_PAYMENTS",
                )
            connection.execute(
                "UPDATE payroll_payments SET status='voided',void_reason=?,voided_at=?,revision=revision+1,updated_at=? WHERE id=?",
                (payload["reason"], timestamp, timestamp, identifier),
            )
            return service.payment_dto(
                connection,
                actor,
                service.require_payment_scope(
                    connection, actor, identifier, "payroll.reverse"
                ),
            )

        return _idempotent(
            connection,
            request,
            settings,
            "payroll.reverse",
            payload,
            operation,
            timestamp,
            response_status=200,
        )

    return router
