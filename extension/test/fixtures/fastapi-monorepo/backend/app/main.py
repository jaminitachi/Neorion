from fastapi import APIRouter, Depends, FastAPI


def current_user():
    return "user"


router = APIRouter(prefix="/api")


@router.get("/me")
def me(user: str = Depends(current_user)):
    return {"user": user}


app = FastAPI()
app.include_router(router)
