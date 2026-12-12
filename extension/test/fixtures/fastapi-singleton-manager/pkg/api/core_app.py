from fastapi import FastAPI


def init_middlewares(app):
    from pkg.app import get_manager

    m = get_manager()
    for mw_cls, kw in (*m.get_jwt_refresh_middleware(), *m.get_fastapi_middlewares()):
        app.add_middleware(mw_cls, **kw)


def create_app():
    from pkg.app import create_manager

    app = FastAPI()
    create_manager()
    init_middlewares(app)

    @app.get("/health")
    def health():
        return {"ok": True}

    return app


app = create_app()
