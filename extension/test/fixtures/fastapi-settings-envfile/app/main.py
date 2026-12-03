from fastapi import FastAPI
from fastapi.middleware.trustedhost import TrustedHostMiddleware

from app.api import orders
from app.core.config import settings
from app.middleware.timing import DebugToolbarMiddleware, TimingMiddleware

app = FastAPI(title=settings.PROJECT_NAME)

app.add_middleware(TimingMiddleware)

if settings.is_production():
    app.add_middleware(TrustedHostMiddleware, allowed_hosts=["*.example.com"])

if settings.is_development() or settings.DEBUG:
    app.add_middleware(DebugToolbarMiddleware)

app.include_router(orders.router, prefix="/api")
