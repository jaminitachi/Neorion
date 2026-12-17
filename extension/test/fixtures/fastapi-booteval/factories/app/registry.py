from starlette.middleware.gzip import GZipMiddleware

from .routers import admin, api


def routers():
    return [api.router, admin.router]


def register_all(target, items):
    target.add_middleware(GZipMiddleware)
    for router in items:
        include(target, router)


def include(target, router):
    target.include_router(router, prefix="/v1")
