from fastapi import APIRouter

from backend.app.api.v1.user import router as user_router
from backend.common.security.jwt import DependsJwtAuth

route = APIRouter(prefix="/v1", dependencies=[DependsJwtAuth])
route.include_router(user_router, prefix="/users", tags=["users"])
