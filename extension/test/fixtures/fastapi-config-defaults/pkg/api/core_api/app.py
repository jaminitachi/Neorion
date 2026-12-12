from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware

from pkg.configuration import conf
from pkg.metrics import stats_utils
from pkg.middlewares import GZipLikeMiddleware, MetricsMiddleware


def init_middlewares(app):
    from pkg.app import get_auth_manager

    mgr = get_auth_manager()
    for cls, kw in (*mgr.get_refresh_middleware(), *mgr.get_fastapi_middlewares()):
        app.add_middleware(cls, **kw)
    app.add_middleware(GZipLikeMiddleware)


def init_config(app):
    allow_origins = conf.getlist("api", "access_control_allow_origins")
    allow_methods = conf.getlist("api", "access_control_allow_methods")
    allow_headers = conf.getlist("api", "access_control_allow_headers")
    base_url = conf.get("api", "base_url", fallback="")
    if allow_origins or allow_methods or allow_headers or base_url:
        app.add_middleware(
            CORSMiddleware,
            allow_origins=allow_origins,
            allow_methods=allow_methods,
            allow_headers=allow_headers,
        )


def init_metrics(app):
    if not stats_utils.is_metrics_enabled():
        return
    app.add_middleware(MetricsMiddleware)


def create_app():
    from pkg.app import create_auth_manager

    app = FastAPI()
    create_auth_manager()
    init_middlewares(app)
    init_config(app)
    init_metrics(app)

    @app.get("/health")
    def health():
        return {"ok": True}

    return app


app = create_app()
