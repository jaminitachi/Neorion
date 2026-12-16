from starlette.middleware.base import BaseHTTPMiddleware


class TokenRefreshMiddleware(BaseHTTPMiddleware):
    def __init__(self, app, skip_path_prefixes=()):
        super().__init__(app)
        self.skip_path_prefixes = skip_path_prefixes

    async def dispatch(self, request, call_next):
        return await call_next(request)
