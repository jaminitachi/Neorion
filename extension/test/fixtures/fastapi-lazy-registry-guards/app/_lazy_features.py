import asyncio
import importlib
import logging
import os
from contextlib import asynccontextmanager
from dataclasses import dataclass, field
from functools import partial
from types import MappingProxyType
from typing import Callable, Final

from fastapi import APIRouter, FastAPI
from starlette.routing import Match
from starlette.types import ASGIApp, Receive, Scope, Send

logger = logging.getLogger(__name__)


def _include_router(attr_name: str = "router") -> Callable[["FastAPI", object], None]:
    def _register(app: "FastAPI", module: object) -> None:
        app.include_router(getattr(module, attr_name))
    return _register


def _mount_app(prefix: str, attr_name: str = "app") -> Callable[["FastAPI", object], None]:
    def _register(app: "FastAPI", module: object) -> None:
        app.mount(path=prefix, app=getattr(module, attr_name))
    return _register


def _include_hub(app: "FastAPI", module: object) -> None:
    from app.features.hub_extra import router
    _include_router()(app, module)
    app.include_router(router)


@dataclass(frozen=True)
class LazyFeature:
    name: str
    module_path: str
    path_prefixes: tuple[str, ...]
    register_fn: Callable[["FastAPI", object], None] = field(default_factory=lambda: _include_router("router"))
    path_suffixes: tuple[str, ...] = ()
    persistent_stub: bool = False

    def matches(self, path: str) -> bool:
        return any(path.startswith(p) for p in self.path_prefixes) or any(path.endswith(s) for s in self.path_suffixes)


LAZY_FEATURES: Final[tuple[LazyFeature, ...]] = (
    LazyFeature(name="reports", module_path="app.features.reports.endpoints", path_prefixes=("/reports", "/v1/reports")),
    LazyFeature(name="hub", module_path="app.features.hub", path_prefixes=("/hub",), register_fn=_include_hub),
    LazyFeature(name="directory", module_path="app.features.directory.v2", path_prefixes=("/directory",),
                register_fn=_include_router("directory_router")),
    LazyFeature(name="stream", module_path="app.features.stream.server", path_prefixes=("/stream",),
                register_fn=_mount_app("/stream", attr_name="app")),
)


def _scope_value(scope: Scope, key: str) -> object:
    return scope.get(key, "")


class LazyFeatureMiddleware:
    def __init__(self, app: ASGIApp, fastapi_app: "FastAPI", features: tuple[LazyFeature, ...] = LAZY_FEATURES):
        self.app = app
        self._fastapi_app = fastapi_app
        self._features = features
        from app.utils import get_server_root_path
        self._root_path = get_server_root_path().rstrip("/")
        if not hasattr(fastapi_app.state, "lazy_loaded"):
            fastapi_app.state.lazy_loaded = set()
            fastapi_app.state.lazy_locks = {}

    @property
    def _loaded(self) -> set[str]:
        return _lazy_loaded(self._fastapi_app)

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] in ("http", "websocket") and len(self._loaded) < len(self._features):
            path: str = str(_scope_value(scope, "path"))
            root_path: Final = str(_scope_value(scope, "root_path")).rstrip("/") or self._root_path
            if root_path and path.startswith(root_path + "/"):
                path = path[len(root_path):]
            for feat in self._features:
                if feat.module_path in self._loaded or not feat.matches(path):
                    continue
                if _eager_route_wins(self._fastapi_app, feat, scope):
                    continue
                await _force_load(self._fastapi_app, feat, self._features)
        await self.app(scope, receive, send)


def _lazy_slots(app: "FastAPI") -> MappingProxyType:
    return getattr(app.state, "lazy_slots", MappingProxyType({}))


def _lazy_routes(app: "FastAPI") -> MappingProxyType:
    return getattr(app.state, "lazy_routes", MappingProxyType({}))


def _slot_index(routes: list, anchor: object) -> int:
    for index, route in enumerate(routes):
        if route is anchor:
            return index + 1
    return 0


def reserve_lazy_slot(app: "FastAPI", name: str, features: tuple[LazyFeature, ...] = LAZY_FEATURES) -> None:
    feat: Final = next(f for f in features if f.name == name)
    anchor: Final = app.router.routes[-1] if app.router.routes else None
    app.state.lazy_slots = MappingProxyType({**_lazy_slots(app), feat.module_path: anchor})


def _eager_route_wins(app: "FastAPI", feat: LazyFeature, scope: Scope) -> bool:
    slots: Final = _lazy_slots(app)
    if feat.module_path not in slots:
        return False
    ahead: Final = app.router.routes[: _slot_index(app.router.routes, slots[feat.module_path])]
    return any(route.matches(scope)[0] is Match.FULL for route in ahead)


def _lazy_lock(app: "FastAPI", module_path: str) -> asyncio.Lock:
    _lazy_loaded(app)
    return app.state.lazy_locks.setdefault(module_path, asyncio.Lock())


def _mark_failed(app: "FastAPI", feat: LazyFeature, exc: Exception) -> None:
    logger.warning("lazy feature %s failed to load: %s", feat.name, exc)


async def _force_load(app: "FastAPI", feat: LazyFeature, features: tuple[LazyFeature, ...] = LAZY_FEATURES) -> bool:
    async with _lazy_lock(app, feat.module_path):
        if feat.module_path in _lazy_loaded(app):
            return False
        imported: Final = asyncio.get_running_loop().run_in_executor(None, importlib.import_module, feat.module_path)
        await asyncio.wait((imported,))
        return _install(app, feat, imported.result, features)


def _install(app: "FastAPI", feat: LazyFeature, import_module: Callable[[], object], features: tuple[LazyFeature, ...]) -> bool:
    try:
        _register_feature(app, feat, import_module(), features)
        return True
    except Exception as exc:
        _mark_failed(app, feat, exc)
        return False


def _lazy_loaded(app: "FastAPI") -> set[str]:
    if not hasattr(app.state, "lazy_loaded"):
        app.state.lazy_loaded = set[str]()
        app.state.lazy_locks = dict[str, asyncio.Lock]()
    loaded: Final[set[str]] = app.state.lazy_loaded
    return loaded


def _route_table(app: "FastAPI", routes: list, lazy_routes: MappingProxyType, features: tuple[LazyFeature, ...]) -> list:
    lazy_ids: Final = {id(route) for group in lazy_routes.values() for route in group}
    table: Final = [route for route in routes if id(route) not in lazy_ids]
    slots: Final = _lazy_slots(app)
    for feat in reversed(features):
        group = lazy_routes.get(feat.module_path, ())
        index = _slot_index(table, slots[feat.module_path]) if feat.module_path in slots else len(table)
        table[index:index] = group
    return table


def _register_feature(app: "FastAPI", feat: LazyFeature, module: object, features: tuple[LazyFeature, ...]) -> None:
    routes_before: Final = frozenset(id(route) for route in app.router.routes)
    feat.register_fn(app, module)
    lazy_routes: Final = MappingProxyType({**_lazy_routes(app),
        feat.module_path: tuple(r for r in app.router.routes if id(r) not in routes_before)})
    app.state.lazy_routes = lazy_routes
    app.router.routes[:] = _route_table(app, app.router.routes, lazy_routes, features)
    _lazy_loaded(app).add(feat.module_path)


def _register_all_on_startup(lifespan, features: tuple[LazyFeature, ...]):
    @asynccontextmanager
    async def wrapped(app: "FastAPI"):
        register_all_features(app, features)
        async with lifespan(app) as state:
            yield state
    return wrapped


def _make_warmup_router(app: "FastAPI", features: tuple[LazyFeature, ...]) -> APIRouter:
    router = APIRouter()

    @router.post("/lazy/warm/{name}")
    async def warm(name: str):
        feat = next(f for f in features if f.name == name)
        return {"loaded": await _force_load(app, feat, features)}

    return router


def lazy_routes_disabled() -> bool:
    return os.getenv("APP_DISABLE_LAZY_ROUTES", "").lower() in ("1", "true", "yes", "on")


def register_all_features(app: "FastAPI", features: tuple[LazyFeature, ...] = LAZY_FEATURES) -> None:
    for feat in features:
        _install(app, feat, partial(importlib.import_module, feat.module_path), features)


def attach_lazy_features(app: "FastAPI", features: tuple[LazyFeature, ...] = LAZY_FEATURES) -> None:
    if lazy_routes_disabled():
        app.router.lifespan_context = _register_all_on_startup(app.router.lifespan_context, features)
        return
    app.include_router(_make_warmup_router(app, features))
    app.add_middleware(LazyFeatureMiddleware, fastapi_app=app, features=features)
