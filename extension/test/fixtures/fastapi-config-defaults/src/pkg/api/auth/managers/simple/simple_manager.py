from __future__ import annotations

from typing import Any

from pkg.api.auth.managers.base_auth_manager import BaseAuthManager, _MiddlewareFactory
from pkg.configuration import conf


class SimpleUser:
    pass


class DefaultAuthManager(BaseAuthManager[SimpleUser]):
    def get_fastapi_middlewares(self) -> list[tuple[_MiddlewareFactory[Any], dict[str, Any]]]:
        """
        Return the middlewares of the simple auth manager.
        """
        if not conf.getboolean("core", "all_admins"):
            return []

        from pkg.api.auth.managers.simple.middleware import AllAdminMiddleware

        return [(AllAdminMiddleware, {})]
