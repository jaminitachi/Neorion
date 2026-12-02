from fastapi import APIRouter, Depends, FastAPI
from pydantic import BaseSettings
from starlette.applications import Starlette
from starlette.middleware import Middleware
from . import endpoints as handlers

class Settings(BaseSettings):
    prefix: str = "/api"

class ConstructorMiddleware: pass
class FirstMiddleware: pass
class LastMiddleware: pass

def app_dep(): pass
def parent_dep(): pass
def outer_include(): pass
def inner_include(): pass

parent = APIRouter(prefix="/v1", dependencies=[Depends(parent_dep)])
parent.include_router(handlers.router, prefix="/inner", dependencies=[Depends(inner_include)])

def create_app():
    settings = Settings()
    app = FastAPI(middleware=[Middleware(ConstructorMiddleware)], dependencies=[Depends(app_dep)])
    app.add_middleware(FirstMiddleware)
    app.add_middleware(LastMiddleware, enabled=True)
    app.include_router(parent, prefix=settings.prefix, dependencies=[Depends(outer_include)])
    return app

app = create_app()
