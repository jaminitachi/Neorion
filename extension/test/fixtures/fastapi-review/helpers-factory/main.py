from fastapi import APIRouter, Depends, FastAPI
from fastapi.responses import JSONResponse
from starlette.middleware import Middleware

LOG = []

class Outer:
    def __init__(self, app, label="outer"):
        self.app = app
        self.label = label
    async def __call__(self, scope, receive, send):
        if scope["type"] == "http": LOG.append("mw " + self.label)
        await self.app(scope, receive, send)

class Inner:
    def __init__(self, app): self.app = app
    async def __call__(self, scope, receive, send):
        if scope["type"] == "http": LOG.append("mw Inner")
        await self.app(scope, receive, send)

class Added:
    def __init__(self, app): self.app = app
    async def __call__(self, scope, receive, send):
        if scope["type"] == "http": LOG.append("mw Added")
        await self.app(scope, receive, send)

class Boom(Exception):
    pass

def dep():
    LOG.append("dep dep")

router = APIRouter()

@router.get("/user")
def user(d=Depends(dep)):
    LOG.append("handler user")
    return {}

def make_middleware():
    return [Middleware(Outer, label="Outer"), Middleware(Inner)]

def init_routers(app_: FastAPI):
    app_.include_router(router, prefix="/api/v1")

def init_listeners(app_: FastAPI):
    @app_.exception_handler(Boom)
    async def boom(request, exc):
        return JSONResponse({}, status_code=418)
    app_.add_exception_handler(KeyError, boom)

def init_layers(app_: FastAPI):
    app_.add_middleware(Added)

def create_app():
    app_ = FastAPI(middleware=make_middleware())
    init_routers(app_=app_)
    init_listeners(app_=app_)
    init_layers(app_)
    return app_

app = create_app()
