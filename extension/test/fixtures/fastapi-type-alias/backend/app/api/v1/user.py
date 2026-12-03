from datetime import datetime
from typing import Annotated, Optional

from fastapi import APIRouter, Depends, Path
from pydantic import BaseModel
from pagination_kit import PageParams

from backend.common.security.jwt import CurrentUser, DependsJwtAuth
from backend.database import CurrentSession, CurrentSessionTransaction, PageQuery, ReadSession

router = APIRouter()


class CreateUserParam(BaseModel):
    name: str
    joined: Optional[datetime] = None


def audit_log(db: CurrentSessionTransaction) -> None:
    pass


@router.get("/{pk}")
async def get_user(db: CurrentSession, pk: Annotated[int, Path(gt=0)]) -> dict:
    return {}


@router.get("")
async def list_users(db: ReadSession, page: PageQuery, since: datetime | None = None) -> list[dict]:
    return []


@router.post("", dependencies=[DependsJwtAuth, Depends(audit_log)])
async def create_user(db: CurrentSessionTransaction, obj: CreateUserParam, user: CurrentUser) -> dict:
    return {}


@router.get("/search/external")
async def search_users(db: CurrentSession, page: PageParams, q: str = "") -> list[dict]:
    return []
