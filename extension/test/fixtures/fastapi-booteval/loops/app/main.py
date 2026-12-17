from fastapi import FastAPI
from starlette.middleware.gzip import GZipMiddleware
from starlette.middleware.trustedhost import TrustedHostMiddleware

from .plugins import Manager
from .routers import alpha, beta, delta, gamma

app = FastAPI()

# A module list built up by appends before the loop.
ROUTERS = [alpha.router]
ROUTERS.append(beta.router)
for router in ROUTERS:
    app.include_router(router, prefix="/mod")


# A list a local function builds and returns.
def build_middleware():
    middleware = [GZipMiddleware]
    middleware.append(TrustedHostMiddleware)
    return middleware


for cls in build_middleware():
    app.add_middleware(cls)

# Lists returned by methods of a project class instance, spread into one tuple.
manager = Manager()
for router, prefix in (*manager.core(), *manager.extra()):
    app.include_router(router, prefix=prefix)

# A comprehension over a literal, and a computed prefix.
for name, router in [(n, r) for n, r in (("gamma", gamma.router),)]:
    app.include_router(router, prefix="/c/" + name)

# An element skipped by a guard decided per element.
ENABLED = {"gamma": True, "delta": False}
for name, router in [("gamma", gamma.router), ("delta", delta.router)]:
    if not ENABLED[name]:
        continue
    app.include_router(router, prefix=f"/on/{name}")
