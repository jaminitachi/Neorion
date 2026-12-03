from fastapi import FastAPI

from backend.app.router import route

app = FastAPI(title="type alias fixture")
app.include_router(route, prefix="/api")
