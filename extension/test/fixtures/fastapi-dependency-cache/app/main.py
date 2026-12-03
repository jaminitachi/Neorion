from typing import Annotated

from fastapi import Depends, FastAPI, Request, Security
from fastapi.security import OAuth2PasswordBearer, SecurityScopes

from app.markers import auto

app = FastAPI()
calls = []


class Session:
    pass


def get_db():
    calls.append("get_db")
    yield Session()


type SessionDep = Annotated[Session, Depends(get_db)]
PlainSession = Annotated[Session, Depends(get_db)]


def get_current_user(db: SessionDep):
    calls.append("get_current_user")
    return db


def audit():
    calls.append("audit")


@app.get("/items")
def read_items(
    user: Annotated[object, Security(get_current_user, scopes=["items:read"])],
    db: SessionDep,
    _audit: Annotated[None, Depends(audit)],
    export_db: Annotated[object, Depends(get_db, scope="function")],
):
    return {"calls": calls, "shared": user is db, "separate": db is not export_db}


def load_user(db: PlainSession):
    calls.append("load_user")
    return db


@app.get("/plain")
def read_plain(
    user: Annotated[object, Security(load_user, scopes=["items:read"])],
    db: PlainSession,
):
    return {"calls": calls, "shared": user is db}


def scoped_check(security_scopes: SecurityScopes):
    calls.append("scoped_check")


def require_admin(_check: Annotated[None, Depends(scoped_check)]):
    calls.append("require_admin")


@app.get("/scoped")
def read_scoped(
    _admin: Annotated[None, Security(require_admin, scopes=["admin"])],
    _check: Annotated[None, Depends(scoped_check)],
):
    return {"calls": calls}


class Bearer(OAuth2PasswordBearer):
    async def __call__(self, request: Request):
        calls.append("bearer")
        return "token"


bearer = Bearer(tokenUrl="token")


def token_user(token: Annotated[str, Depends(bearer)]):
    calls.append("token_user")


@app.get("/token")
def read_token(
    _user: Annotated[None, Security(token_user, scopes=["me"])],
    token: Annotated[str, Depends(bearer)],
):
    return {"calls": calls}


class Pager:
    def __init__(self, page: int = 1):
        calls.append("Pager")
        self.page = page


@app.get("/pager")
def read_pager(pager: Annotated[Pager, auto]):
    return {"calls": calls, "page": pager.page}
