from __future__ import annotations

import os
import sqlite3
from collections.abc import Callable, Iterator
from contextlib import asynccontextmanager
from datetime import datetime
from pathlib import Path

from fastapi import FastAPI, HTTPException, Request
from fastapi.staticfiles import StaticFiles
from starlette.concurrency import run_in_threadpool
from starlette.exceptions import HTTPException as StarletteHTTPException
from starlette.responses import JSONResponse, Response
from starlette.types import Scope

from backend.app.core.config import Settings, load_settings
from backend.app.core.database import connect_database
from backend.app.core.migrations import apply_migrations
from backend.app.features import files
from backend.app.features.access_policy import (
    bind_request_connection,
    protect_application_routes,
)
from backend.app.features.accounts import create_accounts_router
from backend.app.features.auth import create_auth_router
from backend.app.features.backups import create_backup, prune_backups
from backend.app.features.commercial import create_commercial_router
from backend.app.features.companies import create_companies_router
from backend.app.features.dashboards import create_dashboards_router
from backend.app.features.delivery import create_delivery_router
from backend.app.features.documents import create_documents_router
from backend.app.features.inventory import create_inventory_router
from backend.app.features.operation_history import (
    SystemActor,
    bind_backup_actor,
    create_operation_history_router,
)
from backend.app.features.payroll import create_payroll_router
from backend.app.features.procurement import create_procurement_router
from backend.app.features.procurement_extensions import (
    create_procurement_extensions_router,
)
from backend.app.features.project_stages import create_project_stages_router
from backend.app.features.projects import create_projects_router
from backend.app.features.site_operations import create_site_operations_router
from backend.app.features.system import (
    BackupCreator,
    BackupJobResult,
    BackupPruner,
    BackupScheduler,
    BackupTaskManager,
    SettingsStore,
    create_system_router,
    recover_interrupted_backups,
    run_backup_job,
)
from backend.app.features.updates import UpdateManager, create_updates_router
from backend.app.features.workforce import create_workforce_router
from backend.app.version import VERSION

_PROJECT_ROOT = Path(__file__).resolve().parents[2]
_DEFAULT_CONFIG_PATH = _PROJECT_ROOT / "config.json"
_MIGRATIONS_DIR = _PROJECT_ROOT / "backend" / "migrations"


class FrontendStaticFiles(StaticFiles):
    async def get_response(self, path: str, scope: Scope) -> Response:
        try:
            response = await super().get_response(path, scope)
        except StarletteHTTPException as error:
            if error.status_code != 404 or not _is_frontend_navigation(path, scope):
                raise
        else:
            if response.status_code != 404 or not _is_frontend_navigation(path, scope):
                return response
        return await super().get_response("index.html", scope)


def _is_frontend_navigation(_path: str, scope: Scope) -> bool:
    if scope.get("method") not in {"GET", "HEAD"}:
        return False
    headers = {
        key.decode("latin-1").lower(): value.decode("latin-1")
        for key, value in scope.get("headers", [])
    }
    url_path = scope.get("path")
    return (
        "text/html" in headers.get("accept", "")
        and isinstance(url_path, str)
        and (
            url_path.rstrip("/")
            in {
                "/companies",
                "/projects",
                "/inventory",
                "/settings",
                "/accounts",
                "/payroll",
            }
            or url_path.startswith(("/projects/", "/payroll/workers/"))
        )
    )


def create_app(
    *,
    config_path: str | Path | None = None,
    migrations_dir: str | Path | None = None,
    frontend_dist: str | Path | None = None,
    backup_creator: BackupCreator = create_backup,
    backup_pruner: BackupPruner = prune_backups,
    scheduler_factory: Callable[..., BackupScheduler] = BackupScheduler,
    update_manager: UpdateManager | None = None,
) -> FastAPI:
    selected_config_path = (
        _DEFAULT_CONFIG_PATH if config_path is None else Path(config_path)
    )
    selected_migrations_dir = (
        _MIGRATIONS_DIR if migrations_dir is None else Path(migrations_dir)
    )

    updates = update_manager or UpdateManager(selected_config_path.parent)
    backup_tasks = BackupTaskManager()

    @asynccontextmanager
    async def lifespan(application: FastAPI) -> Iterator[None]:
        settings = load_settings(selected_config_path)
        settings.data_dir.mkdir(parents=True, exist_ok=True)
        files.cleanup_stale_staged_versions(settings.data_dir)
        database_path = settings.data_dir / "iapm.sqlite"
        connection = connect_database(database_path)
        migration_failure: BaseException | None = None
        try:
            apply_migrations(connection, selected_migrations_dir)
            recover_interrupted_backups(connection)
        except BaseException as failure:
            migration_failure = failure
            raise
        finally:
            _cleanup_preserving_primary(
                connection.close,
                primary=migration_failure,
                label="database connection close",
            )

        settings_store = SettingsStore(settings)
        application.state.settings = settings_store

        def scheduled_backup_runner(
            scheduled_connection: sqlite3.Connection,
            scheduled_settings: Settings,
            now: datetime,
        ) -> BackupJobResult | None:
            if updates.writes_blocked():
                return None
            bind_backup_actor(scheduled_connection, SystemActor(), f'scheduled:{now.isoformat()}')
            with updates.business_write():
                return run_backup_job(
                    scheduled_connection,
                    scheduled_settings,
                    now,
                    creator=backup_creator,
                    pruner=backup_pruner,
                )

        scheduler = scheduler_factory(
            settings_store=settings_store,
            connection_factory=connect_database,
            runner=scheduled_backup_runner,
        )
        application.state.backup_scheduler = scheduler
        lifespan_failure: BaseException | None = None
        try:
            backup_tasks.start()
            scheduler.start()
            yield
        except BaseException as failure:
            lifespan_failure = failure
            raise
        finally:
            try:
                await run_in_threadpool(
                    _cleanup_preserving_primary,
                    backup_tasks.stop,
                    primary=lifespan_failure,
                    label="manual backup tasks stop",
                )
            finally:
                _cleanup_preserving_primary(
                    scheduler.stop,
                    primary=lifespan_failure,
                    label="backup scheduler stop",
                )

    application = FastAPI(title="SunYu ERP", lifespan=lifespan)
    application.state.updates = updates

    @application.middleware("http")
    async def update_write_guard(request: Request, call_next):
        path = request.url.path
        if (request.method in {"GET", "HEAD", "OPTIONS"}
                or path in {"/api/auth/login", "/api/auth/logout"}
                or path.startswith("/api/system/updates")):
            return await call_next(request)
        try:
            with updates.business_write():
                return await call_next(request)
        except HTTPException as error:
            return JSONResponse({"detail": error.detail}, status_code=error.status_code,
                                headers=error.headers)

    def get_settings(request: Request) -> Settings:
        store: SettingsStore = request.app.state.settings
        return store.get()

    def update_settings(
        *,
        enabled: bool | None = None,
        directory: str | None,
        interval_hours: int,
        retention_days: int,
    ) -> Settings:
        store: SettingsStore = application.state.settings
        return store.update_backup(
            enabled=enabled,
            directory=directory,
            interval_hours=interval_hours,
            retention_days=retention_days,
        )

    def get_scheduler_snapshot(request: Request) -> dict[str, object]:
        scheduler: BackupScheduler = request.app.state.backup_scheduler
        return scheduler.snapshot()

    def get_session_secret(request: Request) -> str:
        return get_settings(request).session_secret

    def get_connection(request: Request) -> Iterator[sqlite3.Connection]:
        settings = get_settings(request)
        connection = connect_database(settings.data_dir / "iapm.sqlite")
        request_failure: BaseException | None = None
        try:
            bind_request_connection(connection, request)
            yield connection
        except BaseException as failure:
            request_failure = failure
            raise
        finally:
            _cleanup_preserving_primary(
                connection.close,
                primary=request_failure,
                label="database connection close",
            )

    application.state.business_routes = []

    def include_router(router):
        protect_application_routes(router)
        application.state.business_routes.extend(router.routes)
        application.include_router(router)

    include_router(create_auth_router(get_connection, get_session_secret))
    include_router(create_accounts_router(get_connection, get_settings))
    include_router(create_operation_history_router(get_connection, get_settings))
    include_router(create_companies_router(get_connection, get_settings))
    include_router(create_projects_router(get_connection, get_settings))
    include_router(create_documents_router(get_connection, get_settings))
    include_router(create_commercial_router(get_connection, get_settings))
    include_router(
        create_project_stages_router(get_connection, get_settings)
    )
    include_router(create_procurement_router(get_connection, get_settings))
    include_router(
        create_procurement_extensions_router(get_connection, get_settings)
    )
    include_router(create_inventory_router(get_connection, get_settings))
    include_router(create_workforce_router(get_connection, get_settings))
    include_router(create_payroll_router(get_connection, get_settings))
    include_router(
        create_site_operations_router(get_connection, get_settings)
    )
    include_router(create_delivery_router(get_connection, get_settings))
    include_router(create_dashboards_router(get_connection, get_settings))
    include_router(
        create_system_router(
            get_connection,
            get_settings,
            update_settings,
            get_scheduler_snapshot,
            backup_creator=backup_creator,
            backup_pruner=backup_pruner,
            task_manager=backup_tasks,
        )
    )

    include_router(create_updates_router(get_settings, updates))

    @application.get("/api/health")
    def get_health() -> dict[str, object]:
        return {"status": "ok", "version": VERSION, "pid": os.getpid(),
                "instance_id": updates.instance_id}

    application.state.business_routes.extend(
        route for route in application.routes if getattr(route, "path", None) == "/api/health"
    )

    if frontend_dist is not None:
        application.mount(
            "/",
            FrontendStaticFiles(directory=Path(frontend_dist), html=True),
            name="frontend",
        )

    return application


def _cleanup_preserving_primary(
    cleanup: Callable[[], None],
    *,
    primary: BaseException | None,
    label: str,
) -> None:
    try:
        cleanup()
    except BaseException as failure:
        if primary is None:
            raise
        primary.add_note(f"{label} failed: {type(failure).__name__}")


app = create_app()
