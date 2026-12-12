from pkg.managers.base import BaseManager
from pkg.middlewares import JwtRefreshMiddleware


class SimpleManager(BaseManager[dict]):
    def get_jwt_refresh_middleware(self):
        return [(JwtRefreshMiddleware, {})]
