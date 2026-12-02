from fastapi import Depends, FastAPI

LOG = []

class Outer:
    def __init__(self, app):
        self.app = app
    async def __call__(self, scope, receive, send):
        if scope["type"] == "http":
            LOG.append("asgi Outer")
        await self.app(scope, receive, send)

class Inner:
    def __init__(self, app): self.app = app
    async def __call__(self, scope, receive, send):
        if scope["type"] == "http": LOG.append("mw Inner")
        await self.app(scope, receive, send)

def dep():
    LOG.append("dep dep")

fastapi_app = FastAPI()
fastapi_app.add_middleware(Inner)

@fastapi_app.get("/w")
def w(d=Depends(dep)):
    LOG.append("handler w")
    return {}

app = Outer(fastapi_app)


import uvicorn

unserved = FastAPI()

@unserved.get("/w")
def other():
    return {}

if __name__ == "__main__":
    uvicorn.run("main:app")
