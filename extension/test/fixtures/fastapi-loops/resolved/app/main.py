from fastapi import Depends, FastAPI
from starlette.middleware.gzip import GZipMiddleware
from starlette.middleware.trustedhost import TrustedHostMiddleware

from .deps import audit, verify_token
from .routers import admin, auth, hooks, items, orders, reports, users

app = FastAPI()

# Each add_middleware wraps the previous ones: TrustedHostMiddleware ends up outermost.
for middleware in (GZipMiddleware, TrustedHostMiddleware):
    app.add_middleware(middleware)

# Dict literal: tags from the key, include-level dependencies, users router has its own.
ROUTERS = {"Auth": auth.router, "Users": users.router}
for tag, router in ROUTERS.items():
    app.include_router(router, prefix="/api", tags=[tag], dependencies=[Depends(verify_token)])

# List of (prefix, router) tuples, written inline.
for prefix, router in [("/items", items.router), ("/orders", orders.router)]:
    app.include_router(router, prefix=prefix)

# A list name that is only read elsewhere.
EXTRA = [reports.router, admin.router]
print(len(EXTRA), "extra routers", f"{EXTRA}", reports.router in EXTRA)
for extra in EXTRA:
    assert extra is not None
    included = extra
    app.include_router(included, prefix="/x", dependencies=[Depends(audit)])


def register(target, sub):
    target.include_router(sub, prefix="/helper")


# A helper called once per element.
for sub in (hooks.router,):
    register(app, sub)


# Registered after the loops: every included route above wins over it.
@app.get("/{path:path}")
def catch_all(path: str):
    return {"handler": "catch_all"}
