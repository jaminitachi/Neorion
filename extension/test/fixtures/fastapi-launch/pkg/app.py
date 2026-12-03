from fastapi import FastAPI
from fastapi.middleware.gzip import GZipMiddleware

from pkg.auth import auth_app
from pkg.dashboard import dashboard_app

app = FastAPI()
app.add_middleware(GZipMiddleware)

app.mount("/admin", dashboard_app)
app.mount("/", auth_app)
