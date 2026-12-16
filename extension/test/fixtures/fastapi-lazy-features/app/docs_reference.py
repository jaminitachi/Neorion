import os

from fastapi import FastAPI
from starlette.requests import Request
from starlette.responses import HTMLResponse


def get_docs_url() -> str:
    return os.environ["DOCS_URL"]


async def scalar_reference(request: Request) -> HTMLResponse:
    return HTMLResponse("<html></html>")


def mount_api_references(app: FastAPI, docs_url: str, title: str) -> None:
    app.add_route(docs_url, scalar_reference, methods=["GET"])
