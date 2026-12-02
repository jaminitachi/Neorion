from fastapi import Depends, FastAPI
from fastapi.staticfiles import StaticFiles

from app.admin import admin_app
from app.admin_api import api_app
from app.auth import auth_app
from app.deps import parent_key
from app.legacy import LegacyASGI
from app.trace import TRACE, ParentAudit, ParentTiming

app = FastAPI(dependencies=[Depends(parent_key)])
app.add_middleware(ParentAudit)
app.add_middleware(ParentTiming)


@app.get("/health")
def health():
    TRACE.append("health")
    return {}


@app.get("/admin/api/status")
def status():
    TRACE.append("status")
    return {}


app.mount("/admin/api", api_app)
app.mount("/admin", admin_app)
app.mount("/static", StaticFiles(directory="static"), name="static")
app.mount("/legacy", LegacyASGI())


@app.get("/admin/api/users")
def shadowed_users():
    TRACE.append("shadowed_users")
    return []


app.mount("/", auth_app)


@app.get("/late")
def late():
    TRACE.append("late")
    return {}

import uvicorn  # noqa: E402

if __name__ == "__main__":
    uvicorn.run(app)
