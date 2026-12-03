from fastapi import FastAPI
from fastapi.middleware.gzip import GZipMiddleware

from app_server.routers import items


def create_app() -> FastAPI:
    app = FastAPI(title="app-server")
    app.add_middleware(GZipMiddleware, minimum_size=1000)
    app.include_router(items.router, prefix="/api")

    @app.get("/health")
    def health():
        return {"status": "ok"}

    return app


app = create_app()
