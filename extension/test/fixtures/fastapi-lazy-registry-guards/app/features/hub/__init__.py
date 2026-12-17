from fastapi import APIRouter

router = APIRouter(prefix="/hub")


@router.get("/items")
async def list_hub_items():
    return []
