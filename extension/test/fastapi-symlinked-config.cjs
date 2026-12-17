// A FastAPI monorepo package whose configuration object inherits its getters from a shared library vendored into the
// package through a relative directory symlink (target: a sibling directory of the same git checkout, outside the
// analysed root). Middleware registrations depend on configuration reads at their shipped template defaults, and a
// loop registers the middleware of a configuration-selected singleton manager.
//
// build(dir, options) writes <dir>/repo (with a .git marker) and returns the analysed root <dir>/repo/core.
const fs = require('node:fs');
const path = require('node:path');

const option = (section, key, type, value) => `    ${key}:
      description: |
        The ${key.replace(/_/g, ' ')} option of the ${section} section.
        A block scalar with: colons and "quotes".
      version_added: 1.0.0
      type: ${type}
      example: ~
      default: ${value}
`;

function files(o) {
  const template = `core:
  description: |
    Core settings.
  options:
${option('core', 'auth_manager', 'string', '"pkg.api.auth.managers.simple.simple_manager.DefaultAuthManager"')}${option('core', 'all_admins', 'boolean', o.allAdmins ? '"True"' : '"False"')}${option('core', 'unit_test_mode', 'boolean', '"False"')}api:
  description: ~
  options:
${option('api', 'access_control_allow_origins', 'string', '""')}${option('api', 'access_control_allow_methods', 'string', '""')}${option('api', 'access_control_allow_headers', 'string', '""')}${option('api', 'access_control_allow_origin_regex', 'string', '""')}${option('api', 'secret_key', 'string', '~')}metrics:
  description: |
    Metrics settings.
  options:
${option('metrics', 'statsd_on', 'boolean', o.statsdOn ? '"True"' : '"False"')}${option('metrics', 'otel_on', 'boolean', '"False"')}${option('metrics', 'statsd_datadog_enabled', 'boolean', '"False"')}`;
  return {
    'shared/configuration/pyproject.toml': '[project]\nname = "pkg-shared-configuration"\nversion = "1.0.0"\n',
    'shared/configuration/src/pkg_shared/__init__.py': '',
    'shared/configuration/src/pkg_shared/configuration/__init__.py': '',
    'shared/configuration/src/pkg_shared/configuration/parser.py': `from __future__ import annotations

from configparser import ConfigParser
from importlib import import_module
from typing import Any, overload


def configure_parser_from_configuration_description(parser: ConfigParser, description: dict[str, dict[str, Any]]) -> None:
    for section, body in description.items():
        if not parser.has_section(section):
            parser.add_section(section)
        for key, spec in body.get("options", {}).items():
            if spec.get("default") is not None:
                parser.set(section, key, str(spec["default"]))


class SharedConfigParser(ConfigParser):
    @overload
    def get(self, section: str, key: str, fallback: str, **kwargs) -> str: ...

    @overload
    def get(self, section: str, key: str, **kwargs) -> str | None: ...

    def get(self, section: str, key: str, **kwargs) -> str | None:
        return super().get(section, key, **kwargs)

    def getboolean(self, section: str, key: str, **kwargs) -> bool:
        return super().getboolean(section, key, **kwargs)

    def getlist(self, section: str, key: str, delimiter=",", **kwargs):
        value = self.get(section, key, **kwargs)
        return [item.strip() for item in value.split(delimiter) if item.strip()] if value else []

    def getimport(self, section: str, key: str, **kwargs) -> Any:
        path = self.get(section, key, **kwargs)
        if not path:
            return None
        module, _, name = path.rpartition(".")
        return getattr(import_module(module), name)

    def validate(self) -> None:
        pass
`,
    'core/pyproject.toml': `[project]
name = "pkg"
version = "1.0.0"
dependencies = ["fastapi==0.79.1", "starlette==0.19.1"]
`,
    // Settings that only docs, CI and tests write: not the runtime defaults.
    'core/docs/howto/docker-compose.yaml': 'services:\n  api:\n    environment:\n      PKG__API__ACCESS_CONTROL_ALLOW_ORIGINS: "*"\n      PKG__METRICS__STATSD_ON: "True"\n',
    'core/ci/Dockerfile': 'FROM python:3.12\nENV PKG__METRICS__STATSD_ON=True\nENV PKG__CORE__ALL_ADMINS=True\n',
    'core/tests/test_cors.py': `from pkg.api.app import _ManagerState
from pkg.api.auth.managers.simple.simple_manager import OtherManager
from pkg.configuration import conf


def test_manager():
    _ManagerState.instance = OtherManager()


def test_cors():
    conf.load_test_config()
    conf.set("api", "access_control_allow_origins", "http://localhost")
`,
    'core/src/pkg/__init__.py': '',
    'core/src/pkg/_shared/__init__.py': '',
    'core/src/pkg/exceptions.py': 'class ConfigException(Exception):\n    pass\n',
    'core/src/pkg/configuration.py': `from __future__ import annotations

import os
import pathlib

import yaml

from pkg._shared.configuration.parser import (
    SharedConfigParser as _SharedConfigParser,
    configure_parser_from_configuration_description,
)


def retrieve_configuration_description() -> dict:
    with open(pathlib.Path(__file__).parent / "config_templates" / "config.yml") as handle:
        return yaml.safe_load(handle)


class ConfigParserSubclass(_SharedConfigParser):
    def __init__(self) -> None:
        super().__init__()
        configure_parser_from_configuration_description(self, retrieve_configuration_description())

    def load_test_config(self):
        unit_test_config_file = pathlib.Path(__file__).parent / "config_templates" / "unit_tests.cfg"
        self.read(unit_test_config_file)


def load_standard_configuration(parser: ConfigParserSubclass) -> None:
    home = pathlib.Path(os.environ.get("PKG_HOME", "~/pkg")).expanduser()
    parser.read(home / "pkg.cfg")


def initialize_config() -> ConfigParserSubclass:
    parser = ConfigParserSubclass()
    if parser.getboolean("core", "unit_test_mode"):
        parser.load_test_config()
    else:
        load_standard_configuration(parser)
    return parser


conf: ConfigParserSubclass = initialize_config()
conf.validate()
`,
    'core/src/pkg/config_templates/__init__.py': '',
    'core/src/pkg/config_templates/config.yml': template,
    'core/src/pkg/config_templates/unit_tests.cfg': `[core]
unit_test_mode = True
all_admins = True

[api]
access_control_allow_origins = http://localhost

[metrics]
statsd_on = True
`,
    'core/src/pkg/observability/__init__.py': '',
    'core/src/pkg/observability/metrics/__init__.py': '',
    'core/src/pkg/observability/metrics/metrics_utils.py': `from __future__ import annotations

from pkg.configuration import conf


def is_metrics_enabled() -> bool:
    return any(
        (
            conf.getboolean("metrics", "statsd_datadog_enabled", fallback=False),
            conf.getboolean("metrics", "statsd_on", fallback=False),
            conf.getboolean("metrics", "otel_on", fallback=False),
        )
    )
`,
    'core/src/pkg/api/__init__.py': '',
    'core/src/pkg/api/main.py': 'from pkg.api.app import create_app\n\napp = create_app(apps="all")\n',
    'core/src/pkg/api/middlewares.py': `from starlette.middleware.base import BaseHTTPMiddleware


class HttpAccessLogMiddleware(BaseHTTPMiddleware):
    async def dispatch(self, request, call_next):
        return await call_next(request)


class HttpMetricsMiddleware(BaseHTTPMiddleware):
    async def dispatch(self, request, call_next):
        return await call_next(request)
`,
    'core/src/pkg/api/app.py': `from __future__ import annotations

import threading
from functools import cache

from fastapi import FastAPI

from pkg.api.auth.managers.base_auth_manager import BaseAuthManager
from pkg.api.middlewares import HttpAccessLogMiddleware, HttpMetricsMiddleware
from pkg.configuration import conf
from pkg.exceptions import ConfigException
from pkg.observability.metrics import metrics_utils


class _ManagerState:
    instance: BaseAuthManager | None = None
    _lock = threading.Lock()


def create_app(apps: str = "all") -> FastAPI:
    from pkg.api.core_api.app import init_config, init_middlewares, init_views

    apps_list = apps.split(",") if apps else ["all"]
    app = FastAPI(title="pkg API")
    if "all" in apps_list or "core" in apps_list:
        init_auth_manager(app)
        init_views(app)
        init_middlewares(app)
    init_api_metrics(app)
    init_access_logging(app)
    init_config(app)
    return app


@cache
def cached_app(config=None, testing=False, apps="all") -> FastAPI:
    return create_app(apps=apps)


def purge_cached_app() -> None:
    cached_app.cache_clear()
    ${o.purge ?? '_ManagerState.instance = None'}


def get_auth_manager_cls() -> type[BaseAuthManager]:
    auth_manager_cls = conf.getimport(section="core", key="auth_manager")
    if not auth_manager_cls:
        raise ConfigException("No auth manager defined in the config.")
    return auth_manager_cls


def create_auth_manager() -> BaseAuthManager:
    auth_manager_cls = get_auth_manager_cls()
    if _ManagerState.instance is not None and isinstance(_ManagerState.instance, auth_manager_cls):
        return _ManagerState.instance
    with _ManagerState._lock:
        if _ManagerState.instance is None or not isinstance(_ManagerState.instance, auth_manager_cls):
            _ManagerState.instance = auth_manager_cls()
    return _ManagerState.instance


def init_auth_manager(app: FastAPI | None = None) -> BaseAuthManager:
    am = create_auth_manager()
    am.init()
    if app:
        app.state.auth_manager = am
    return am


def get_auth_manager() -> BaseAuthManager:
    if _ManagerState.instance is None:
        raise RuntimeError("Auth Manager has not been initialized yet.")
    return _ManagerState.instance


def init_api_metrics(app: FastAPI) -> None:
    if not metrics_utils.is_metrics_enabled():
        return
    app.add_middleware(HttpMetricsMiddleware)


def init_access_logging(app: FastAPI) -> None:
    app.add_middleware(HttpAccessLogMiddleware)
`,
    'core/src/pkg/api/auth/__init__.py': '',
    'core/src/pkg/api/auth/managers/__init__.py': '',
    'core/src/pkg/api/auth/managers/base_auth_manager.py': `from __future__ import annotations

from typing import Any, Generic, TypeVar

T = TypeVar("T")
_MiddlewareFactory = Any


class BaseAuthManager(Generic[T]):
    def init(self) -> None:
        """Run operations when the application starts."""

    def get_fastapi_middlewares(self) -> list[tuple[_MiddlewareFactory[Any], dict[str, Any]]]:
        """Middlewares the auth manager adds to the API server."""
        return []

    def get_token_refresh_middleware(self) -> list[tuple[_MiddlewareFactory[Any], dict[str, Any]]]:
        """The middleware that refreshes expiring tokens."""
        from pkg.api.auth.middlewares.refresh_token import TokenRefreshMiddleware
        from pkg.api.core_api.app import _STATIC_URL_PATH

        return [(TokenRefreshMiddleware, {"skip_path_prefixes": (f"{_STATIC_URL_PATH}/",)})]
`,
    'core/src/pkg/api/auth/managers/simple/__init__.py': '',
    'core/src/pkg/api/auth/managers/simple/middleware.py': `from starlette.middleware.base import BaseHTTPMiddleware


class AllAdminMiddleware(BaseHTTPMiddleware):
    async def dispatch(self, request, call_next):
        return await call_next(request)
`,
    'core/src/pkg/api/auth/managers/simple/simple_manager.py': `from __future__ import annotations

from typing import Any

from pkg.api.auth.managers.base_auth_manager import BaseAuthManager, _MiddlewareFactory
from pkg.configuration import conf


class SimpleUser:
    pass


class DefaultAuthManager(BaseAuthManager[SimpleUser]):
    def get_fastapi_middlewares(self) -> list[tuple[_MiddlewareFactory[Any], dict[str, Any]]]:
        """The middleware that makes every user an admin when configured."""
        if not conf.getboolean("core", "all_admins"):
            return []
        from pkg.api.auth.managers.simple.middleware import AllAdminMiddleware

        return [(AllAdminMiddleware, {})]


class OtherManager(BaseAuthManager[SimpleUser]):
    pass
`,
    'core/src/pkg/api/auth/middlewares/__init__.py': '',
    'core/src/pkg/api/auth/middlewares/refresh_token.py': `from starlette.middleware.base import BaseHTTPMiddleware


class TokenRefreshMiddleware(BaseHTTPMiddleware):
    def __init__(self, app, skip_path_prefixes: tuple[str, ...] = ()) -> None:
        super().__init__(app)
        self.skip_path_prefixes = skip_path_prefixes

    async def dispatch(self, request, call_next):
        return await call_next(request)
`,
    'core/src/pkg/api/core_api/__init__.py': '',
    'core/src/pkg/api/core_api/app.py': `from __future__ import annotations

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
from fastapi.middleware.gzip import GZipMiddleware

from pkg.exceptions import ConfigException

_STATIC_URL_PATH = "/static"


def get_signing_key(section: str, key: str) -> str:
    return section + key


def init_views(app: FastAPI) -> None:
    from pkg.api.core_api.routes.public import public_router

    app.include_router(public_router)


def init_config(app: FastAPI) -> None:
    from pkg.configuration import conf
${o.confSet ? '\n    conf.set("api", "access_control_allow_origins", "http://example.test")' : ''}
    allow_origins = conf.getlist("api", "access_control_allow_origins")
    allow_methods = conf.getlist("api", "access_control_allow_methods")
    allow_headers = conf.getlist("api", "access_control_allow_headers")
    allow_origin_regex = conf.get("api", "access_control_allow_origin_regex", fallback="") or None

    if "*" in allow_origins:
        raise ConfigException("Wildcard origins are not allowed")

    if allow_origins or allow_methods or allow_headers or allow_origin_regex:
        app.add_middleware(
            CORSMiddleware,
            allow_origins=allow_origins,
            allow_origin_regex=allow_origin_regex,
            allow_credentials=True,
            allow_methods=allow_methods,
            allow_headers=allow_headers,
        )

    app.state.secret_key = get_signing_key("api", "secret_key")


def init_middlewares(app: FastAPI) -> None:
    from pkg.api.app import get_auth_manager

    auth_manager = get_auth_manager()
    for middleware_cls, middleware_kwargs in (
        *auth_manager.get_token_refresh_middleware(),
        *auth_manager.get_fastapi_middlewares(),
    ):
        app.add_middleware(middleware_cls, **middleware_kwargs)

    app.add_middleware(GZipMiddleware, minimum_size=1024, compresslevel=5)
`,
    'core/src/pkg/api/core_api/routes/__init__.py': '',
    'core/src/pkg/api/core_api/routes/public/__init__.py': `from fastapi import APIRouter

from pkg.api.core_api.routes.public.version import version_router

public_router = APIRouter(prefix="/api/v2")
public_router.include_router(version_router)
`,
    'core/src/pkg/api/core_api/routes/public/version.py': `from fastapi import APIRouter

version_router = APIRouter()


@version_router.get("/version")
def get_version():
    return {"version": "1.0.0"}
`,
  };
}

// options: allAdmins, statsdOn (template defaults "True"), purge (the purge helper's assignment), confSet (the app
// writes the CORS option), gitInCore (the only .git marker is inside core/, so the symlink target leaves the checkout),
// noGit (no .git marker at all).
function build(dir, options = {}) {
  const repo = path.join(dir, 'repo');
  for (const [file, text] of Object.entries(files(options))) {
    fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
    fs.writeFileSync(path.join(repo, file), text);
  }
  if (!options.noGit) fs.mkdirSync(path.join(repo, options.gitInCore ? 'core' : '', '.git'), { recursive: true });
  fs.symlinkSync('../../../../shared/configuration/src/pkg_shared/configuration', path.join(repo, 'core/src/pkg/_shared/configuration'), 'dir');
  return path.join(repo, 'core');
}

module.exports = { build };
