from contextlib import asynccontextmanager
from typing import Final

import uvicorn
from fastapi import FastAPI

from app._lazy_features import attach_lazy_features, reserve_lazy_slot
from app.docs_reference import mount_api_references
from app.eager import early_router, health_router, late_router, passthrough_router
from app.middleware import (
    CompressionMiddleware,
    HeadersMiddleware,
    RequestIdMiddleware,
    SizeLimitMiddleware,
    TimingMiddleware,
    TracingMiddleware,
)
from app.utils import get_docs_url, get_openapi_url, hot_routes_first


@asynccontextmanager
async def startup(app: FastAPI):
    yield


docs_url: Final = get_docs_url()

app = FastAPI(docs_url=None, redoc_url=None, openapi_url=get_openapi_url(), lifespan=startup)
mount_api_references(app, docs_url, title="service")
app.add_middleware(RequestIdMiddleware)
app.add_middleware(TimingMiddleware)
app.add_middleware(CompressionMiddleware, minimum_size=512)
app.add_middleware(TracingMiddleware)
app.include_router(health_router)
app.include_router(early_router)
reserve_lazy_slot(app, "reports")
app.include_router(passthrough_router)
app.include_router(late_router)
attach_lazy_features(app)
app.router.routes = hot_routes_first(app.router.routes)
app.add_middleware(SizeLimitMiddleware, max_bytes=4096)
app.add_middleware(HeadersMiddleware, frame_options="DENY")

if __name__ == "__main__":
    uvicorn.run(app, host="0.0.0.0", port=8000)
