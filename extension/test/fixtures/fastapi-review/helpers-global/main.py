from fastapi import APIRouter, Depends, FastAPI

LOG = []

class Timing:
    def __init__(self, app): self.app = app
    async def __call__(self, scope, receive, send):
        if scope["type"] == "http": LOG.append("mw Timing")
        await self.app(scope, receive, send)

def current_user():
    LOG.append("dep current_user")

users = APIRouter(prefix="/users")
auth = APIRouter(prefix="/auth")

@users.get("/self")
def get_self(user=Depends(current_user)):
    LOG.append("handler get_self")
    return {}

@auth.post("/token")
def get_token():
    LOG.append("handler get_token")
    return {}

app = FastAPI()
app.add_middleware(Timing)

def api_routers():
    app.include_router(users, prefix="/api")
    app.include_router(auth, prefix="/api")

api_routers()
