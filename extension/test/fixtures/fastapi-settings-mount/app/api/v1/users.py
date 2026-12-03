from fastapi import APIRouter, Depends

from app.core.config import settings
from app.core.deps import current_user

router = APIRouter(prefix=settings.USERS_PREFIX, tags=["users"])


@router.get("/me")
def read_me(user=Depends(current_user)):
    return user


@router.get("/{pk}")
def read_user(pk: int):
    return {"id": pk}
