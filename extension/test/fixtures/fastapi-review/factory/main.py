from fastapi import APIRouter, Depends, FastAPI
from fastapi.testclient import TestClient

LOG = []


class Outer:
    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope["type"] == "http":
            LOG.append("asgi Outer")
        await self.app(scope, receive, send)


class Inner:
    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope["type"] == "http":
            LOG.append("mw Inner")
        await self.app(scope, receive, send)


def dep():
    LOG.append("dep dep")


router = APIRouter()


@router.get("/w")
def w(d=Depends(dep)):
    LOG.append("handler w")
    return {}


def create_app():
    fa = FastAPI()
    fa.add_middleware(Inner)
    fa.include_router(router)
    return Outer(fa)


app = create_app()
client = TestClient(app)
