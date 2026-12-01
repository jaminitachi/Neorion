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

app = FastAPI()
app.add_middleware(Inner)

@app.get("/w")
def w(d=Depends(dep)):
    LOG.append("handler w")
    return {}

app = Outer(app)


import uvicorn

if __name__ == "__main__":
    uvicorn.run(app=app)
