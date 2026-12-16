from __future__ import annotations

import threading

from fastapi import FastAPI

from pkg.api.auth.managers.base_auth_manager import BaseAuthManager
from pkg.api.core_api.app import ConfigException, init_config, init_middlewares, init_views
from pkg.api.middlewares import HttpAccessLogMiddleware, HttpMetricsMiddleware
from pkg.configuration import conf
from pkg.observability.metrics import metrics_utils


class _ManagerState:
    instance: BaseAuthManager | None = None
    _lock = threading.Lock()


def create_app(apps: str = "all") -> FastAPI:
    apps_list = apps.split(",") if apps else ["all"]
    app = FastAPI(title="API server")

    if "all" in apps_list or "core" in apps_list:
        init_views(app)
        init_auth_manager(app)
        init_middlewares(app)

    init_api_metrics(app)
    init_access_logging(app)
    init_config(app)
    return app


def get_auth_manager_cls() -> type[BaseAuthManager]:
    auth_manager_cls = conf.getimport(section="core", key="auth_manager")

    if not auth_manager_cls:
        raise ConfigException("No auth manager defined in the config.")

    return auth_manager_cls


def create_auth_manager() -> BaseAuthManager:
    auth_manager_cls = get_auth_manager_cls()
    if _ManagerState.instance is not None and isinstance(_ManagerState.instance, auth_manager_cls):
        return _ManagerState.instance
    with _ManagerState._lock:
        if _ManagerState.instance is None or not isinstance(_ManagerState.instance, auth_manager_cls):
            _ManagerState.instance = auth_manager_cls()
    return _ManagerState.instance


def init_auth_manager(app: FastAPI | None = None) -> BaseAuthManager:
    am = create_auth_manager()
    if app:
        app.state.auth_manager = am
    return am


def get_auth_manager() -> BaseAuthManager:
    if _ManagerState.instance is None:
        raise RuntimeError("Auth Manager has not been initialized yet.")
    return _ManagerState.instance


def init_api_metrics(app: FastAPI) -> None:
    if not metrics_utils.is_metrics_enabled():
        return

    app.add_middleware(HttpMetricsMiddleware)


def init_access_logging(app: FastAPI) -> None:
    app.add_middleware(HttpAccessLogMiddleware)


app = create_app()
