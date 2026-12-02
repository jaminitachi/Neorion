from starlette.applications import Starlette
from starlette.middleware import Middleware
from starlette.responses import PlainTextResponse
from starlette.routing import Mount, Route

from app.trace import TRACE, AdminSession
from app.legacy import LegacyASGI


def dashboard(request):
    TRACE.append("dashboard")
    return PlainTextResponse("dashboard")


routes = [Route("/dashboard", dashboard), Mount("/old", LegacyASGI())]
admin_app = Starlette(routes=routes, middleware=[Middleware(AdminSession)])
