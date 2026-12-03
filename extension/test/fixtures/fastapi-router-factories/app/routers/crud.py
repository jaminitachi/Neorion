from typing import Callable

from fastapi import APIRouter, Depends

from ..deps import get_db
from ..routing import TimedRoute


def build_crud_router(resource: str, guard: Callable, prefix: str) -> APIRouter:
    router = APIRouter(prefix=prefix, tags=[resource], dependencies=[Depends(guard)], route_class=TimedRoute)

    @router.get("/")
    def list_items(db=Depends(get_db)):
        return []

    @router.get("/{item_id}")
    def read_item(item_id: int, db=Depends(get_db)):
        return {"resource": resource, "id": item_id}

    @router.post("/", status_code=201)
    def create_item(db=Depends(get_db)):
        return {}

    return router
