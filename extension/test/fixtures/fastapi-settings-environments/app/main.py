import uvicorn
from fastapi import APIRouter, FastAPI

from app.core.config import get_app_settings

api_router = APIRouter()


@api_router.get("/users/me")
def me():
    return {"user": "me"}


settings = get_app_settings()
app = FastAPI()
app.include_router(api_router, prefix=settings.api_prefix)

if __name__ == "__main__":
    uvicorn.run(app)
