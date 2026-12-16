from typing import Final

import uvicorn
from fastapi import FastAPI

from app._lazy_features import attach_lazy_features
from app.docs_reference import get_docs_url, mount_api_references
from app.eager import health_router
from app.middleware import RequestIdMiddleware, SizeLimitMiddleware, TimingMiddleware

docs_url: Final = get_docs_url()

app = FastAPI(title="service", docs_url=None, redoc_url=None, openapi_url=None)
mount_api_references(app, docs_url, title="service")
app.include_router(health_router)


@app.get("/reports/summary")
async def eager_summary():
    return {}


attach_lazy_features(app)
app.add_middleware(SizeLimitMiddleware, max_bytes=4096)
app.add_middleware(RequestIdMiddleware)
app.add_middleware(TimingMiddleware)

if __name__ == "__main__":
    uvicorn.run(app, host="0.0.0.0", port=8000)
