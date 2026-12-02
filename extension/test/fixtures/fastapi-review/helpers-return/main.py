from fastapi import FastAPI, Request
from fastapi.middleware.cors import CORSMiddleware

def configure_cors(app: FastAPI) -> FastAPI:
    app.add_middleware(CORSMiddleware, allow_origins=["*"])
    @app.middleware("http")
    async def timing(request: Request, call_next):
        return await call_next(request)
    return app

def create_app() -> FastAPI:
    app = FastAPI()
    @app.get("/ping")
    def ping(): return "pong"
    return configure_cors(app)

app = create_app()
