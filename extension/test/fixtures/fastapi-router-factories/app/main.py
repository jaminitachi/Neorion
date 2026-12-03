from fastapi import FastAPI
from starlette.middleware.gzip import GZipMiddleware

from .config import settings
from .deps import require_staff, require_user
from .routers import staff
from .routers.crud import build_crud_router

app = FastAPI(title="Inventory")
app.add_middleware(GZipMiddleware, minimum_size=1000)

app.include_router(build_crud_router("items", require_user, "/items"), prefix="/api/v1")
app.include_router(build_crud_router("suppliers", require_staff, "/suppliers"), prefix="/api/v1")
app.include_router(staff.router, prefix="/api/v1")
if settings.ENABLE_LEGACY:
    app.include_router(build_crud_router("legacy", require_user, "/legacy"))
