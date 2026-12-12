from typing import Generic, TypeVar

from pkg.middlewares import CorsMiddleware, RequestIdMiddleware

T = TypeVar("T")


class BaseManager(Generic[T]):
    def get_jwt_refresh_middleware(self):
        return []

    def get_fastapi_middlewares(self):
        return [(RequestIdMiddleware, {"header": "X-Request-ID"}), (CorsMiddleware, {"origins": ["*"]})]
