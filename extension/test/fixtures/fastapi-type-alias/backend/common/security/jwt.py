from typing import Annotated

from fastapi import Depends, Request, Security
from fastapi.security import HTTPBearer, SecurityScopes

from backend.database import CurrentSession


class JWTAuth(HTTPBearer):
    async def __call__(self, request: Request):
        return await super().__call__(request)


DependsJwtAuth = Depends(JWTAuth())


async def get_current_user(db: CurrentSession, request: Request) -> dict:
    return {"id": 1}


def require_scopes(security_scopes: SecurityScopes, user: Annotated[dict, Depends(get_current_user)]) -> dict:
    return user


AuthUser = Annotated[dict, Depends(get_current_user)]
type CurrentUser = Annotated[AuthUser, Security(require_scopes, scopes=["user:write"])]
