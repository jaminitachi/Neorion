from fastapi import FastAPI
from starlette.requests import Request
from starlette.responses import HTMLResponse


async def docs_page(request: Request) -> HTMLResponse:
    return HTMLResponse("<html></html>")


def mount_api_references(app: FastAPI, docs_url: str, title: str) -> None:
    if docs_url:
        app.add_route(docs_url, docs_page, methods=["GET"], include_in_schema=False)
