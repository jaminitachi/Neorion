from fastapi import FastAPI
from prometheus_client import make_asgi_app
from starlette.middleware.cors import CORSMiddleware

from app.api.v1.api import api_router
from app.core.config import settings


def register_middleware(app: FastAPI) -> None:
    app.add_middleware(CORSMiddleware, allow_origins=settings.CORS_ORIGINS)


def register_router(app: FastAPI) -> None:
    app.include_router(api_router, prefix=settings.API_V1_STR)


def register_metrics(app: FastAPI) -> None:
    metrics_app = make_asgi_app()
    app.mount(settings.METRICS_PATH, metrics_app)


def register_app() -> FastAPI:
    app = FastAPI(title=settings.PROJECT_NAME)
    register_middleware(app)
    if settings.METRICS_ENABLE:
        register_metrics(app)
    register_router(app)
    return app
