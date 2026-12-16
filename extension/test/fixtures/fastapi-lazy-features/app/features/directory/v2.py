from typing import Callable, Final

from fastapi import APIRouter, Depends, Request, Response
from fastapi.routing import APIRoute
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer

bearer = HTTPBearer()


def premium_check():
    return True


def require_auth(credentials: HTTPAuthorizationCredentials = Depends(bearer)):
    return credentials


def set_content_type(response: Response):
    response.headers["content-type"] = "application/scim+json"


class ErrorShapingRoute(APIRoute):
    def get_route_handler(self) -> Callable:
        original = super().get_route_handler()

        async def answer_errors(request: Request) -> Response:
            return await original(request)

        return answer_errors


directory_router: Final = APIRouter(prefix="/directory/v2", dependencies=[Depends(premium_check)], route_class=ErrorShapingRoute)


@directory_router.get("/Users", dependencies=[Depends(require_auth), Depends(set_content_type)])
async def get_users(start_index: int = 1):
    return {"Resources": []}
