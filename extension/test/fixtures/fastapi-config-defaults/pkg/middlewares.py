from starlette.middleware.base import BaseHTTPMiddleware


class JWTRefreshMiddleware(BaseHTTPMiddleware):
    def __init__(self, app, skip_path_prefixes=()):
        super().__init__(app)
        self.skip_path_prefixes = skip_path_prefixes


class GZipLikeMiddleware(BaseHTTPMiddleware):
    pass


class MetricsMiddleware(BaseHTTPMiddleware):
    pass
