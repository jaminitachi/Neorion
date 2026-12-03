from fastapi import FastAPI

from app_server.routers import items

app = FastAPI(title="app-server")
app.include_router(items.router, prefix="/api")


@app.get("/health")
def health():
    return {"status": "ok"}
