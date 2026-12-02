from fastapi import APIRouter

router = APIRouter()


@router.get("/hooks")
def hooks():
    return {"handler": "hooks"}
