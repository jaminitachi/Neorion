from fastapi import APIRouter

from pkg.api.core_api.routes.public.version import version_router

public_router = APIRouter(prefix="/api/v2")
public_router.include_router(version_router)
