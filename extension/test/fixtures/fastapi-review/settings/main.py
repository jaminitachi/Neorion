from fastapi import APIRouter, FastAPI
from pydantic import BaseSettings

LOG = []

class Settings(BaseSettings):
    api_prefix: str = "/api"
    class Config:
        env_file = ".env"

settings = Settings()
app = FastAPI()
router = APIRouter()

@router.get("/ping")
def ping():
    LOG.append("handler ping")
    return {}

app.include_router(router, prefix=settings.api_prefix)
