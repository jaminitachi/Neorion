from collections.abc import AsyncGenerator
from typing import Annotated, TypeAlias

from fastapi import Depends, Query
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine
from typing_extensions import TypeAliasType

engine = create_async_engine("sqlite+aiosqlite://")
async_db_session = async_sessionmaker(engine, autoflush=False, expire_on_commit=False)


async def get_db() -> AsyncGenerator[AsyncSession, None]:
    """Session without an explicit transaction."""
    async with async_db_session() as session:
        yield session


async def get_db_transaction() -> AsyncGenerator[AsyncSession, None]:
    """Session that commits when the request succeeds."""
    async with async_db_session.begin() as session:
        yield session


def page_params(page: int = Query(1), size: int = Query(20)) -> dict[str, int]:
    return {"page": page, "size": size}


type CurrentSession = Annotated[AsyncSession, Depends(get_db)]
type CurrentSessionTransaction = Annotated[AsyncSession, Depends(get_db_transaction)]
ReadSession: TypeAlias = Annotated[AsyncSession, Depends(get_db)]
PageQuery = TypeAliasType("PageQuery", Annotated[dict[str, int], Depends(page_params)])
