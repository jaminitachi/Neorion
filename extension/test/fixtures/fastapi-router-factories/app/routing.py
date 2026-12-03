import time
from typing import Callable

from fastapi import APIRouter, Depends, Request, Response
from fastapi.routing import APIRoute

from .deps import require_staff


class TimedRoute(APIRoute):
    """Adds an X-Response-Time header around dependency resolution and the endpoint."""

    def get_route_handler(self) -> Callable:
        original = super().get_route_handler()

        async def timed(request: Request) -> Response:
            started = time.perf_counter()
            response = await original(request)
            response.headers["X-Response-Time"] = f"{time.perf_counter() - started:.4f}"
            return response

        return timed


class AuditedRoute(TimedRoute):
    def get_route_handler(self) -> Callable:
        original = super().get_route_handler()

        async def audited(request: Request) -> Response:
            request.state.audited = True
            return await original(request)

        return audited


class StaffRouter(APIRouter):
    """Every route requires staff credentials and is timed."""

    def __init__(self, **kwargs):
        super().__init__(dependencies=[Depends(require_staff)], route_class=AuditedRoute, **kwargs)
