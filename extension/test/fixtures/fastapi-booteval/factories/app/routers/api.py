from fastapi import APIRouter

router = APIRouter()


@router.get("/api")
def api():
    return {"handler": "api"}
