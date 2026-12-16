from __future__ import annotations

from typing import Any, Callable, Generic, TypeVar

T = TypeVar("T")
_MiddlewareFactory = Callable[..., Any]


class BaseAuthManager(Generic[T]):
    def get_fastapi_middlewares(self) -> list[tuple[_MiddlewareFactory[Any], dict[str, Any]]]:
        """
        Return a list of middlewares to add to the API server.

        By default, no middleware is added.
        """
        return []

    def get_token_refresh_middleware(self) -> list[tuple[_MiddlewareFactory[Any], dict[str, Any]]]:
        """
        Return the middleware that refreshes the token.
        """
        from pkg.api.auth.middlewares.refresh_token import TokenRefreshMiddleware
        from pkg.api.core_api.app import _STATIC_URL_PATH

        return [(TokenRefreshMiddleware, {"skip_path_prefixes": (f"{_STATIC_URL_PATH}/",)})]
