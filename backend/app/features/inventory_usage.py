from __future__ import annotations

import sqlite3
from collections.abc import Callable, Iterable
from dataclasses import dataclass
from decimal import ROUND_HALF_UP, Decimal
from io import BytesIO

from fastapi import APIRouter, Depends, Request
from fastapi.responses import Response
from openpyxl import Workbook
from openpyxl.cell import WriteOnlyCell
from openpyxl.cell.cell import ILLEGAL_CHARACTERS_RE
from openpyxl.styles import Font, PatternFill
from openpyxl.utils import get_column_letter

from backend.app.core.access import Principal, has_permission, require_permission
from backend.app.core.config import Settings
from backend.app.core.database import transaction
from backend.app.features import inventory as base
from backend.app.features.api_common import ApiErrorRoute
from backend.app.features.auth import require_authenticated_session

_FROM = """
    FROM inventory_issue_lines AS lines
    JOIN inventory_issues AS issues ON issues.id = lines.inventory_issue_id
    JOIN inventory_items AS items ON items.id = lines.inventory_item_id
    LEFT JOIN workers ON workers.id = issues.worker_id
"""
_MATERIAL_COLUMNS = "items.id AS inventory_item_id, items.name, items.brand, items.model, items.specification, items.unit"
_SUMMARY_COLUMNS = f"""
    {_MATERIAL_COLUMNS}, COUNT(DISTINCT issues.id) AS issue_count,
    COUNT(*) AS line_count, SUM(lines.quantity_milli) AS quantity_milli,
    SUM(CASE WHEN issues.status = 'reversed' THEN lines.quantity_milli ELSE 0 END) AS reversed_quantity_milli,
    SUM(lines.cost_cents) AS value_cents,
    SUM(CASE WHEN issues.status = 'reversed' THEN lines.cost_cents ELSE 0 END) AS reversed_value_cents,
    MAX(issues.issued_on) AS last_issued_on
"""
_DETAIL_COLUMNS = f"""
    {_MATERIAL_COLUMNS}, lines.id, issues.id AS issue_id,
    issues.revision AS issue_revision, issues.issued_on, issues.worker_id,
    workers.name AS worker_name, issues.notes, issues.status, issues.created_at,
    lines.procurement_line_id, lines.quantity_milli, lines.cost_cents AS value_cents,
    (SELECT events.actor_name FROM operation_events AS events
     WHERE events.resource_type = 'inventory_issue'
       AND events.resource_id = CAST(issues.id AS TEXT)
       AND json_extract(events.changes_json, '$.id.before') IS NULL
       AND json_extract(events.changes_json, '$.id.after') IS NOT NULL
     ORDER BY events.id LIMIT 1) AS actor_name,
    (SELECT movements.reason FROM inventory_movements AS movements
     WHERE movements.source_type = 'inventory_issue_reversal'
       AND movements.source_id = issues.id
     ORDER BY movements.id LIMIT 1) AS reversal_reason,
    CASE WHEN issues.status = 'reversed' THEN issues.updated_at ELSE NULL END AS reversed_at
"""
_MATERIAL_ORDER = "items.name COLLATE NOCASE, items.brand COLLATE NOCASE, items.model COLLATE NOCASE, items.id"
_DETAIL_ORDER = "issues.issued_on DESC, issues.id DESC, lines.id"
_EXCEL_MAX_DATA_ROWS = 1_048_575


@dataclass(frozen=True)
class UsageFilters:
    view: str
    where: str
    parameters: tuple[object, ...]


def create_inventory_usage_router(
    get_connection: Callable[..., sqlite3.Connection],
    get_settings: Callable[..., Settings],
) -> APIRouter:
    router = APIRouter(route_class=ApiErrorRoute, tags=["inventory"])
    connection_dependency = Depends(get_connection)
    settings_dependency = Depends(get_settings)

    def require_session(
        request: Request,
        settings: Settings = settings_dependency,
        connection: sqlite3.Connection = connection_dependency,
    ) -> Principal:
        return require_authenticated_session(
            request, settings.session_secret, connection
        )

    authentication_dependency = Depends(require_session)

    @router.get("/api/projects/{project_code}/inventory-usage")
    def list_project_inventory_usage(
        project_code: str,
        request: Request,
        principal: Principal = authentication_dependency,
        connection: sqlite3.Connection = connection_dependency,
        settings: Settings = settings_dependency,
    ) -> dict[str, object]:
        page, page_size = base._read_pagination(request)
        with transaction(connection):
            # 认证依赖早于读事务；范围和价格权限必须使用事务内的身份快照。
            principal = require_authenticated_session(
                request, settings.session_secret, connection
            )
            project = _read_project(connection, project_code, principal)
            filters = _read_filters(request, int(project["id"]))
            prices_visible = has_permission(principal, "sensitive.procurement_prices")
            totals = _totals(connection, filters, prices_visible)
            total = int(
                totals["material_count"]
                if filters.view == "summary"
                else totals["line_count"]
            )
            offset = min((page - 1) * page_size, 2**63 - 1)
            records = _rows(connection, filters, page_size=page_size, offset=offset)
            items = [
                _summary_response(row, prices_visible)
                if filters.view == "summary"
                else _detail_response(row, project, prices_visible)
                for row in records
            ]
            workers = [
                dict(row)
                for row in connection.execute(
                    """SELECT DISTINCT workers.id, workers.name
                   FROM inventory_issues AS issues
                   JOIN workers ON workers.id = issues.worker_id
                   WHERE issues.project_id = ?
                   ORDER BY workers.name COLLATE NOCASE, workers.id""",
                    (project["id"],),
                )
            ]
        return {
            "items": items,
            "total": total,
            "page": page,
            "page_size": page_size,
            "view": filters.view,
            "project": dict(project),
            "totals": totals,
            "workers": workers,
        }

    @router.get("/api/projects/{project_code}/inventory-usage/export.xlsx")
    def export_project_inventory_usage(
        project_code: str,
        request: Request,
        principal: Principal = authentication_dependency,
        connection: sqlite3.Connection = connection_dependency,
        settings: Settings = settings_dependency,
    ) -> Response:
        with transaction(connection):
            principal = require_authenticated_session(
                request, settings.session_secret, connection
            )
            project = _read_project(connection, project_code, principal)
            filters = _read_filters(request, int(project["id"]))
            prices_visible = has_permission(principal, "sensitive.procurement_prices")
            totals = _totals(connection, filters, prices_visible)
            if int(totals["line_count"]) > _EXCEL_MAX_DATA_ROWS:
                raise base._invalid_payload(
                    "Inventory usage exceeds Excel row limit; narrow the filters"
                )
            content = _export_workbook(connection, filters, project, prices_visible)
        return Response(
            content,
            media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
            headers={
                "Content-Disposition": 'attachment; filename="inventory-usage.xlsx"'
            },
        )

    return router


def _read_project(
    connection: sqlite3.Connection, project_code: str, principal: Principal
) -> sqlite3.Row:
    require_permission(principal, "projects.view")
    require_permission(principal, "inventory.view")
    project = connection.execute(
        "SELECT id, project_code, name FROM projects WHERE project_code_key = ?",
        (base._normalize_project_path(project_code),),
    ).fetchone()
    if project is None:
        raise base._not_found("Project not found")
    require_permission(principal, "inventory.view", project_id=int(project["id"]))
    return project


def _read_filters(request: Request, project_id: int) -> UsageFilters:
    view = base._read_single_query(request, "view") or "summary"
    selected_status = base._read_single_query(request, "status") or "all"
    if view not in {"summary", "details"} or selected_status not in {
        "all",
        "active",
        "reversed",
    }:
        raise base._invalid_payload("Invalid inventory usage filter")
    clauses = ["issues.project_id = ?"]
    parameters: list[object] = [project_id]
    if selected_status != "all":
        clauses.append("issues.status = ?")
        parameters.append(selected_status)
    dates = {}
    for name, comparison in (("date_from", ">="), ("date_to", "<=")):
        value = base._read_single_query(request, name)
        if value is not None:
            dates[name] = base._business_date(value, "Invalid inventory usage date")
            clauses.append(f"issues.issued_on {comparison} ?")
            parameters.append(value)
    if dates.get("date_from", "") > dates.get("date_to", "9999-12-31"):
        raise base._invalid_payload("Inventory usage start date exceeds end date")
    for name, column in (("worker_id", "issues.worker_id"), ("issue_id", "issues.id")):
        value = base._read_single_query(request, name)
        if value is not None:
            clauses.append(f"{column} = ?")
            parameters.append(base._parse_identifier(value))
    query = base._read_single_query(request, "query")
    if query is not None:
        columns = ("items.name", "items.brand", "items.model", "items.specification")
        clauses.append(
            "("
            + " OR ".join(
                f"{column} LIKE ? ESCAPE '\\' COLLATE NOCASE" for column in columns
            )
            + ")"
        )
        parameters.extend([f"%{base._escape_like(query)}%"] * len(columns))
    return UsageFilters(view, " AND ".join(clauses), tuple(parameters))


def _totals(
    connection: sqlite3.Connection, filters: UsageFilters, prices_visible: bool
) -> dict[str, object]:
    row = connection.execute(
        f"""SELECT COUNT(DISTINCT items.id) AS material_count,
                   COUNT(DISTINCT issues.id) AS issue_count, COUNT(*) AS line_count,
                   COALESCE(SUM(lines.cost_cents), 0) AS gross_value_cents,
                   COALESCE(SUM(CASE WHEN issues.status = 'reversed' THEN lines.cost_cents ELSE 0 END), 0) AS reversed_value_cents
            {_FROM} WHERE {filters.where}""",
        filters.parameters,
    ).fetchone()
    gross, reversed_value = (
        int(row["gross_value_cents"]),
        int(row["reversed_value_cents"]),
    )
    return {
        "material_count": row["material_count"],
        "issue_count": row["issue_count"],
        "line_count": row["line_count"],
        "gross_value_cents": gross if prices_visible else None,
        "reversed_value_cents": reversed_value if prices_visible else None,
        "net_value_cents": gross - reversed_value if prices_visible else None,
    }


def _rows(
    connection: sqlite3.Connection,
    filters: UsageFilters,
    *,
    page_size: int | None = None,
    offset: int = 0,
) -> sqlite3.Cursor:
    if filters.view == "summary":
        selection = _SUMMARY_COLUMNS
        ending = f"GROUP BY items.id ORDER BY {_MATERIAL_ORDER}"
    else:
        selection = _DETAIL_COLUMNS
        ending = f"ORDER BY {_DETAIL_ORDER}"
    parameters = filters.parameters
    if page_size is not None:
        ending += " LIMIT ? OFFSET ?"
        parameters += (page_size, offset)
    return connection.execute(
        f"SELECT {selection} {_FROM} WHERE {filters.where} {ending}", parameters
    )


def _material_response(row: sqlite3.Row) -> dict[str, object]:
    return {
        key: row[key]
        for key in (
            "inventory_item_id",
            "name",
            "brand",
            "model",
            "specification",
            "unit",
        )
    }


def _summary_response(row: sqlite3.Row, prices_visible: bool) -> dict[str, object]:
    return {
        **_material_response(row),
        "issue_count": row["issue_count"],
        "line_count": row["line_count"],
        "last_issued_on": row["last_issued_on"],
        "quantity": base.format_quantity(row["quantity_milli"]),
        "reversed_quantity": base.format_quantity(row["reversed_quantity_milli"]),
        "net_quantity": base.format_quantity(
            row["quantity_milli"] - row["reversed_quantity_milli"]
        ),
        "value_cents": row["value_cents"] if prices_visible else None,
        "reversed_value_cents": row["reversed_value_cents"] if prices_visible else None,
        "net_value_cents": row["value_cents"] - row["reversed_value_cents"]
        if prices_visible
        else None,
    }


def _detail_response(
    row: sqlite3.Row, project: sqlite3.Row, prices_visible: bool
) -> dict[str, object]:
    reversed_issue = row["status"] == "reversed"
    # 仅计算展示单价；汇总和导出金额始终采用原领用明细的冻结成本。
    unit_cost = (
        (Decimal(row["value_cents"]) * 1000 / Decimal(row["quantity_milli"])).quantize(
            Decimal("0.01"), rounding=ROUND_HALF_UP
        )
        if prices_visible
        else None
    )
    return {
        **_material_response(row),
        **{
            key: row[key]
            for key in (
                "id",
                "issue_id",
                "issue_revision",
                "issued_on",
                "procurement_line_id",
                "worker_id",
                "worker_name",
                "actor_name",
                "notes",
                "status",
                "created_at",
                "reversed_at",
                "reversal_reason",
            )
        },
        "project_id": project["id"],
        "project_code": project["project_code"],
        "project_name": project["name"],
        "quantity": base.format_quantity(row["quantity_milli"]),
        "net_quantity": base.format_quantity(
            0 if reversed_issue else row["quantity_milli"]
        ),
        "value_cents": row["value_cents"] if prices_visible else None,
        "unit_cost_cents": str(unit_cost) if unit_cost is not None else None,
        "net_value_cents": (0 if reversed_issue else row["value_cents"])
        if prices_visible
        else None,
    }


def _export_workbook(
    connection: sqlite3.Connection,
    filters: UsageFilters,
    project: sqlite3.Row,
    prices_visible: bool,
) -> bytes:
    workbook = Workbook(write_only=True)
    material_columns = (
        ("物料ID", "inventory_item_id", 12),
        ("物料名称", "name", 28),
        ("品牌", "brand", 18),
        ("型号", "model", 20),
        ("规格", "specification", 24),
        ("单位", "unit", 10),
    )
    summary_columns = (
        *material_columns,
        ("领用次数", "issue_count", 12),
        ("领用数量", "quantity", 16),
        ("冲销数量", "reversed_quantity", 16),
        ("净领用数量", "net_quantity", 16),
        ("领用金额（元）", "value_cents", 18),
        ("冲销金额（元）", "reversed_value_cents", 18),
        ("净领用金额（元）", "net_value_cents", 20),
        ("最后领用日期", "last_issued_on", 18),
    )
    detail_columns = (
        ("领用单ID", "issue_id", 12),
        ("明细ID", "id", 12),
        ("领用日期", "issued_on", 16),
        *material_columns,
        ("领用数量", "quantity", 16),
        ("领用单价（元）", "unit_cost_cents", 18),
        ("领用金额（元）", "value_cents", 18),
        ("净领用数量", "net_quantity", 16),
        ("净领用金额（元）", "net_value_cents", 20),
        ("施工员", "worker_name", 18),
        ("操作人", "actor_name", 18),
        ("备注", "notes", 36),
        ("状态", "status", 12),
        ("冲销时间", "reversed_at", 28),
        ("冲销原因", "reversal_reason", 36),
    )
    try:
        for title, view, columns in (
            ("物料汇总", "summary", summary_columns),
            ("领用明细", "details", detail_columns),
        ):
            sheet = workbook.create_sheet(title)
            sheet.freeze_panes = "A2"
            all_columns = (
                ("项目编号", "project_code", 20),
                ("项目名称", "project_name", 28),
                *columns,
            )
            for index, (_title, _key, width) in enumerate(all_columns, start=1):
                sheet.column_dimensions[get_column_letter(index)].width = width
            _append_excel_row(sheet, (column[0] for column in all_columns), header=True)
            row_count = 1
            for record in _rows(
                connection, UsageFilters(view, filters.where, filters.parameters)
            ):
                row = (
                    _summary_response(record, prices_visible)
                    if view == "summary"
                    else _detail_response(record, project, prices_visible)
                )
                row.update(
                    project_code=project["project_code"], project_name=project["name"]
                )
                row["status"] = "已冲销" if row.get("status") == "reversed" else "有效"
                values = []
                for _title, key, _width in all_columns:
                    value = row.get(key)
                    if value is not None and key.endswith("_cents"):
                        value = Decimal(str(value)) / 100
                    elif value is not None and key in {
                        "quantity",
                        "reversed_quantity",
                        "net_quantity",
                    }:
                        value = Decimal(str(value))
                    values.append(value)
                _append_excel_row(sheet, values, columns=all_columns)
                row_count += 1
            sheet.auto_filter.ref = (
                f"A1:{get_column_letter(len(all_columns))}{row_count}"
            )
        output = BytesIO()
        workbook.save(output)
        return output.getvalue()
    finally:
        workbook.close()


def _append_excel_row(
    sheet, values: Iterable[object], *, header: bool = False, columns=()
) -> None:
    cells = []
    for index, value in enumerate(values):
        if isinstance(value, str) and (
            len(value) > 32767 or ILLEGAL_CHARACTERS_RE.search(value)
        ):
            raise base._invalid_payload(
                "Inventory usage contains text unsupported by Excel"
            )
        cell = WriteOnlyCell(sheet, value=value)
        if isinstance(value, str):
            cell.data_type = "s"  # 所有来源文本显式写为字符串，禁止 Excel 公式注入。
        if header:
            cell.font = Font(bold=True, color="FFFFFF")
            cell.fill = PatternFill("solid", fgColor="245778")
        elif columns:
            key = columns[index][1]
            if key == "unit_cost_cents":
                cell.number_format = "0.0000"
            elif key.endswith("_cents"):
                cell.number_format = "0.00"
            elif key in {"quantity", "reversed_quantity", "net_quantity"}:
                cell.number_format = "0.000"
        cells.append(cell)
    sheet.append(cells)
