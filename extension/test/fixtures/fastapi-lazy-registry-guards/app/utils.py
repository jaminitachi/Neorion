import os


def get_server_root_path() -> str:
    return os.getenv("SERVER_ROOT_PATH", "")


def get_docs_url() -> str:
    return os.environ["DOCS_URL"]


def get_openapi_url() -> str:
    return os.getenv("OPENAPI_URL", "/openapi.json")


def hot_routes_first(routes: list) -> list:
    return sorted(routes, key=lambda route: 0 if getattr(route, "path", "").startswith("/health") else 1)
