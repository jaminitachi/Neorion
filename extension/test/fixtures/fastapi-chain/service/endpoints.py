from fastapi import APIRouter, Depends, Security
from service.dependencies import Constructed, User
from .dependencies import check, choose, leaf, middle, outer, scoped

def router_dep(): pass
def route_dep(value=Depends(outer)): pass

router = APIRouter(prefix="/records", dependencies=[Depends(router_dep)])

@router.get("/user", dependencies=[Depends(route_dep)])
def read(
    repeated=Depends(leaf), again=Depends(leaf, use_cache=False),
    a=Security(scoped, scopes=["read"]), b=Security(scoped, scopes=["write"]),
    c=Security(scoped, scopes=["read"]),
    first=Depends(choose(enforce=False)), second=Depends(choose()),
    third=Depends(check), fourth: Constructed = Depends(),
):
    pass

@router.post("/users")
def create():
    pass

@router.get("/annotated")
def annotated(user: User):
    pass

def external_flag():
    return bool(input())

@router.get("/dynamic", dependencies=[*[Depends(middle)]])
def dynamic(unresolved=Depends(choose(enforce=external_flag()))):
    pass

router.add_api_route("/explicit/{number:int}/", create, methods=["POST", "PUT"])
