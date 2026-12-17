from fastapi import APIRouter

router = APIRouter()


@router.get("/delta")
def delta():
    return {"handler": "delta"}
