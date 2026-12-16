from __future__ import annotations

from fastapi import FastAPI
from starlette.middleware.cors import CORSMiddleware
from starlette.middleware.gzip import GZipMiddleware

_STATIC_URL_PATH = "/static"


class ConfigException(Exception):
    pass


def get_signing_key(section: str, key: str) -> str:
    return "secret"


def init_views(app: FastAPI) -> None:
    from pkg.api.core_api.routes.public import public_router

    app.include_router(public_router)


def init_config(app: FastAPI) -> None:
    from pkg.configuration import conf

    allow_origins = conf.getlist("api", "access_control_allow_origins")
    allow_methods = conf.getlist("api", "access_control_allow_methods")
    allow_headers = conf.getlist("api", "access_control_allow_headers")
    allow_origin_regex = conf.get("api", "access_control_allow_origin_regex", fallback="") or None

    if "*" in allow_origins:
        raise ConfigException("Wildcard origins are not allowed")

    if allow_origins or allow_methods or allow_headers or allow_origin_regex:
        app.add_middleware(
            CORSMiddleware,
            allow_origins=allow_origins,
            allow_origin_regex=allow_origin_regex,
            allow_credentials=True,
            allow_methods=allow_methods,
            allow_headers=allow_headers,
        )

    app.state.secret_key = get_signing_key("api", "secret_key")


def init_middlewares(app: FastAPI) -> None:
    from pkg.api.app import get_auth_manager

    auth_manager = get_auth_manager()
    for middleware_cls, middleware_kwargs in (
        *auth_manager.get_token_refresh_middleware(),
        *auth_manager.get_fastapi_middlewares(),
    ):
        app.add_middleware(middleware_cls, **middleware_kwargs)

    app.add_middleware(GZipMiddleware, minimum_size=1024, compresslevel=5)
