from fastapi import APIRouter

router = APIRouter()


@router.get("/")
def list_items():
    return {"handler": "list_items"}
