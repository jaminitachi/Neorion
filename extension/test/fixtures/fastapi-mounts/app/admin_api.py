from fastapi import APIRouter, Depends, FastAPI

from app.deps import api_key, require_admin
from app.trace import TRACE, ApiCors

api_app = FastAPI(dependencies=[Depends(api_key)])
api_app.add_middleware(ApiCors)

users = APIRouter(dependencies=[Depends(require_admin)])


@users.get("/users")
def list_users():
    TRACE.append("list_users")
    return []


api_app.include_router(users)


@api_app.exception_handler(ValueError)
async def value_error(request, exc):
    return None
