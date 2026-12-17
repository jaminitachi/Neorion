from fastapi import APIRouter

router = APIRouter()


@router.get("/public")
def public():
    return {"handler": "public"}
