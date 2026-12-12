from starlette.middleware.base import BaseHTTPMiddleware


class JwtRefreshMiddleware(BaseHTTPMiddleware):
    pass


class RequestIdMiddleware(BaseHTTPMiddleware):
    pass


class CorsMiddleware(BaseHTTPMiddleware):
    pass
