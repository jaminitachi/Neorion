import uvicorn
from fastapi import APIRouter, Depends, FastAPI
from pydantic import BaseSettings


class Settings(BaseSettings):
    api_prefix: str = "/internal"

    class Config:
        env_file = ".env"


settings = Settings()
app = FastAPI()
admin = APIRouter()


def require_admin():
    pass


@admin.get("/v1/health", dependencies=[Depends(require_admin)])
def admin_health():
    return {"handler": "admin"}


@app.get("/status")
def status():
    return {"ok": True}


app.include_router(admin, prefix=settings.api_prefix)


@app.get("/api/v1/health")
def public_health():
    return {"handler": "public"}


if __name__ == "__main__":
    uvicorn.run(app)
