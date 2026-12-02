from fastapi import APIRouter, Depends

from ..deps import tenant

router = APIRouter(dependencies=[Depends(tenant)])


@router.get("/{user_id}")
def get_user(user_id: str):
    return {"handler": "get_user"}
