from fastapi import APIRouter

router = APIRouter()


@router.get("/gamma")
def gamma():
    return {"handler": "gamma"}
