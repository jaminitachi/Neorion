TRACE = []


class Recorder:
    label = ""

    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope["type"] == "http":
            TRACE.append(self.label)
        await self.app(scope, receive, send)


class ParentTiming(Recorder):
    label = "ParentTiming"


class ParentAudit(Recorder):
    label = "ParentAudit"


class ApiCors(Recorder):
    label = "ApiCors"


class AdminSession(Recorder):
    label = "AdminSession"


class AuthRateLimit(Recorder):
    label = "AuthRateLimit"
