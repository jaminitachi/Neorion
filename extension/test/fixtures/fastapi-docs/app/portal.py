from fastapi import Depends, FastAPI

portal = FastAPI()


def require_user():
    pass


@portal.get("/{page}", dependencies=[Depends(require_user)])
def portal_page(page: str):
    return {"page": page}
