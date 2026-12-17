from typing import Final

from fastapi import APIRouter, Depends, Query, Response
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer
from pydantic import BaseModel

from app.features.directory.errors import ErrorShapingRoute

bearer = HTTPBearer()


class ListResponse(BaseModel):
    totalResults: int = 0


def premium_check():
    return True


def require_auth(credentials: HTTPAuthorizationCredentials = Depends(bearer)):
    return credentials


def set_content_type(response: Response):
    response.headers["content-type"] = "application/scim+json"


directory_router: Final = APIRouter(prefix="/directory/v2", tags=["directory"],
                                    dependencies=[Depends(premium_check)], route_class=ErrorShapingRoute)


@directory_router.get("/Users", response_model=ListResponse, status_code=200,
                      dependencies=[Depends(require_auth), Depends(set_content_type)])
async def get_users(startIndex: int = Query(1, ge=1), count: int = Query(10, ge=0), filter: str | None = Query(None)):
    return ListResponse()
