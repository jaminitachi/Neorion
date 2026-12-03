from fastapi import APIRouter, Depends

router = APIRouter(prefix="/items")


def pagination(limit: int = 20):
    return {"limit": limit}


@router.get("/")
def list_items(page=Depends(pagination)):
    return []
