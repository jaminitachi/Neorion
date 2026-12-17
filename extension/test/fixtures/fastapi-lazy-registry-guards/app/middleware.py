class _Passthrough:
    def __init__(self, app, **options):
        self.app = app
        self.options = options

    async def __call__(self, scope, receive, send):
        await self.app(scope, receive, send)


class RequestIdMiddleware(_Passthrough):
    pass


class TimingMiddleware(_Passthrough):
    pass


class CompressionMiddleware(_Passthrough):
    pass


class TracingMiddleware(_Passthrough):
    pass


class SizeLimitMiddleware(_Passthrough):
    pass


class HeadersMiddleware(_Passthrough):
    pass
