from fastapi import FastAPI

from app.admin import admin
from app.config import Settings

app = FastAPI()
app.mount(Settings().admin_prefix, admin)


@app.get("/ops/health")
def ops_health():
    return {"ok": True}
