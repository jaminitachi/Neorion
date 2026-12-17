from fastapi import APIRouter

health_router = APIRouter(prefix="/health")
early_router = APIRouter()
passthrough_router = APIRouter()
late_router = APIRouter()


@health_router.get("/live")
async def live():
    return {"ok": True}


@early_router.get("/reports/pinned")
async def pinned_report():
    return {}


@passthrough_router.get("/passthrough/{rest:path}")
async def passthrough(rest: str):
    return {}


@late_router.get("/reports/archive")
async def archived_reports():
    return {}
