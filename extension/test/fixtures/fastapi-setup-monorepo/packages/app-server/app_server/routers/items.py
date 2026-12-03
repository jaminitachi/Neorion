from fastapi import APIRouter, Depends

from app_common.auth import api_key
from app_common.models import Item

router = APIRouter(prefix="/items", tags=["items"])


def pagination(limit: int = 20, offset: int = 0):
    return {"limit": limit, "offset": offset}


@router.get("/")
def list_items(page: dict = Depends(pagination)):
    return []


@router.post("/", dependencies=[Depends(api_key)])
def create_item(item: Item):
    return item
