from typing import Callable, Final

from fastapi import HTTPException, Request, Response
from fastapi.routing import APIRoute


def _shaped(exc: Exception) -> HTTPException:
    return HTTPException(status_code=400, detail={"schemas": ["error"], "detail": str(exc)})


class ErrorShapingRoute(APIRoute):
    def get_route_handler(self) -> Callable:
        handler: Final = super().get_route_handler()

        async def answer_errors(request: Request) -> Response:
            try:
                return await handler(request)
            except Exception as exc:
                raise _shaped(exc) from exc

        return answer_errors
