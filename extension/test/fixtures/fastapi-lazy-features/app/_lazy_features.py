import asyncio
import importlib
import os
from dataclasses import dataclass, field
from typing import Callable, Final

from fastapi import APIRouter, FastAPI


def _include_router(attr_name: str = "router") -> Callable[["FastAPI", object], None]:
    def _register(app: "FastAPI", module: object) -> None:
        app.include_router(getattr(module, attr_name))
    return _register


def _mount_app(prefix: str, attr_name: str = "app") -> Callable[["FastAPI", object], None]:
    def _register(app: "FastAPI", module: object) -> None:
        app.mount(path=prefix, app=getattr(module, attr_name))
    return _register


@dataclass(frozen=True)
class LazyFeature:
    name: str
    module_path: str
    path_prefixes: tuple[str, ...]
    register_fn: Callable[["FastAPI", object], None] = field(default_factory=lambda: _include_router("router"))
    path_suffixes: tuple[str, ...] = ()

    def matches(self, path: str) -> bool:
        return any(path.startswith(p) for p in self.path_prefixes) or any(path.endswith(s) for s in self.path_suffixes)


LAZY_FEATURES: Final[tuple[LazyFeature, ...]] = (
    LazyFeature(name="reports", module_path="app.features.reports.endpoints", path_prefixes=("/reports", "/v1/reports")),
    LazyFeature(name="directory", module_path="app.features.directory.v2", path_prefixes=("/directory",),
                register_fn=_include_router("directory_router")),
    LazyFeature(name="stream_app", module_path="app.features.stream.server", path_prefixes=("/stream",),
                register_fn=_mount_app("/stream", attr_name="app")),
)


class LazyFeatureMiddleware:
    def __init__(self, app, fastapi_app, features=LAZY_FEATURES):
        self.app = app
        self._fastapi_app = fastapi_app
        self._features = features

    async def __call__(self, scope, receive, send):
        if scope["type"] in ("http", "websocket"):
            path = scope["path"]
            for feat in self._features:
                if feat.matches(path):
                    await _force_load(self._fastapi_app, feat)
        await self.app(scope, receive, send)


async def _force_load(app, feat):
    imported = asyncio.get_running_loop().run_in_executor(None, importlib.import_module, feat.module_path)
    await asyncio.wait((imported,))
    _install(app, feat, imported.result)


def _install(app, feat, import_module):
    _register_feature(app, feat, import_module())


def _register_feature(app, feat, module):
    feat.register_fn(app, module)


def _register_all_on_startup(lifespan, features):
    return lifespan


def _make_warmup_router(app: "FastAPI", features: tuple[LazyFeature, ...]) -> APIRouter:
    router = APIRouter()

    @router.post("/lazy/warm/{name}")
    async def warm(name: str):
        return {"name": name}

    return router


def lazy_routes_disabled() -> bool:
    return os.getenv("APP_DISABLE_LAZY_ROUTES", "false").lower() == "true"


def attach_lazy_features(app: "FastAPI", features: tuple[LazyFeature, ...] = LAZY_FEATURES) -> None:
    if lazy_routes_disabled():
        app.router.lifespan_context = _register_all_on_startup(app.router.lifespan_context, features)
        return
    app.include_router(_make_warmup_router(app, features))
    app.add_middleware(LazyFeatureMiddleware, fastapi_app=app, features=features)
