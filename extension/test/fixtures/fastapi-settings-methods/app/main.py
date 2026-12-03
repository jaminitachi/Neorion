from fastapi import FastAPI
from fastapi.middleware.trustedhost import TrustedHostMiddleware

from app.api import orders
from app.core.config import settings
from app.middleware.timing import HostedProxyMiddleware, LocalDevMiddleware, TimingMiddleware

app = FastAPI(title=settings.PROJECT_NAME)

app.add_middleware(TimingMiddleware)

if settings.is_deployed():
    app.add_middleware(TrustedHostMiddleware, allowed_hosts=["*.example.com"])

if settings.is_hosted():
    app.add_middleware(HostedProxyMiddleware)

if settings.is_local():
    app.add_middleware(LocalDevMiddleware)

app.include_router(orders.router, prefix="/api")
