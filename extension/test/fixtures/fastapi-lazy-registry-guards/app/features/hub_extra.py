from fastapi import APIRouter

router = APIRouter(prefix="/hub")


@router.get("/extra")
async def hub_extra():
    return {}
