from fastapi import APIRouter, Depends, FastAPI


def current_user():
    return "user"


router = APIRouter(prefix="/api")


@router.get("/me")
def me(user: str = Depends(current_user)):
    return {"user": user}


router.frontend("/docs-site", directory="site")

app = FastAPI()
app.include_router(router)
app.frontend("/", directory="dist")
