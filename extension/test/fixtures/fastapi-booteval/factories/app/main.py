from fastapi import FastAPI

from .registry import register_all, routers


def create_app(mode="prod"):
    # An early return its argument decides: the call below never takes it.
    if mode == "test":
        return FastAPI()
    app = FastAPI()
    register_all(app, routers())
    return app


app = create_app()
