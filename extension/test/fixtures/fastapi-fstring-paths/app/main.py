import os

import uvicorn
from fastapi import APIRouter, FastAPI
from fastapi.staticfiles import StaticFiles
from pydantic import BaseSettings

VERSION = "v1"


class Settings(BaseSettings):
    api_prefix: str = ""


config = Settings()
app = FastAPI()
app.mount(f"{config.api_prefix}/static", StaticFiles(directory="static"), name="static")
users = APIRouter()
items = APIRouter(prefix=f"/api/{VERSION}")


@users.get("/users/me")
def me():
    return {"user": "me"}


@items.get("/items")
def list_items():
    return []


app.include_router(users, prefix=config.api_prefix)
app.include_router(items)

if __name__ == "__main__":
    uvicorn.run(app)
