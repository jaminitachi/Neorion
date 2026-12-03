import os

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
from fastapi.middleware.gzip import GZipMiddleware
from fastapi.middleware.trustedhost import TrustedHostMiddleware

from app.api import orders
from app.core.config import settings
from app.middleware.timing import DebugToolbarMiddleware, SentryMiddleware, TimingMiddleware

app = FastAPI(title=settings.PROJECT_NAME)

app.add_middleware(TimingMiddleware)

if settings.is_development():
    app.add_middleware(DebugToolbarMiddleware)

if settings.is_staging() or settings.is_production:
    app.add_middleware(TrustedHostMiddleware, allowed_hosts=["*.example.com"])

if not settings.is_development():
    app.add_middleware(CORSMiddleware, allow_origins=["https://example.com"])

if settings.ENABLE_GZIP:
    app.add_middleware(GZipMiddleware, minimum_size=1000)

if settings.ENABLE_SENTRY and "SENTRY_DSN" in os.environ:
    app.add_middleware(SentryMiddleware)

if os.environ.get("REQUEST_LOG", "false").lower() == "true":
    @app.middleware("http")
    async def log_requests(request, call_next):
        return await call_next(request)

app.include_router(orders.router, prefix="/api")
