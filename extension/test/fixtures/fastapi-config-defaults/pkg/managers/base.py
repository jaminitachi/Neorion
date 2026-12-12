from typing import Generic, TypeVar

T = TypeVar("T")

API_ROOT = "/api/v2"


class BaseAuthManager(Generic[T]):
    def get_refresh_middleware(self):
        from pkg.middlewares import JWTRefreshMiddleware

        return [
            (JWTRefreshMiddleware, {"skip_path_prefixes": (f"{API_ROOT}/auth/token", "/health")}),
        ]

    def get_fastapi_middlewares(self):
        return []
