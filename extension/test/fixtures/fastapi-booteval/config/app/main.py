import configparser
import os
from dataclasses import dataclass

from fastapi import FastAPI
from starlette.middleware.cors import CORSMiddleware
from starlette.middleware.gzip import GZipMiddleware
from starlette.middleware.trustedhost import TrustedHostMiddleware

from .routers import admin, audit, public

config = configparser.ConfigParser()
config.read("app.ini")


@dataclass
class Features:
    admin: bool = True
    audit: bool = False


app = FastAPI()

# A key the config file sets: its value decides.
if config.getboolean("web", "gzip", fallback=False):
    app.add_middleware(GZipMiddleware)

# A key no config file sets: the fallback decides.
if config.getboolean("web", "cors", fallback=True):
    app.add_middleware(CORSMiddleware, allow_origins=["*"])

# An env var read with a default.
if os.getenv("ENABLE_TRUSTED", "0") == "1":
    app.add_middleware(TrustedHostMiddleware, allowed_hosts=["example.com"])

# Dataclass field defaults on an instance built without arguments.
if Features().admin:
    app.include_router(admin.router, prefix="/admin")


def setup(target, features):
    if features.audit:
        target.include_router(audit.router, prefix="/audit")


setup(app, Features())

app.include_router(public.router)
