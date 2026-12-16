from fastapi import APIRouter

version_router = APIRouter(prefix="/version", tags=["Version"])


@version_router.get("")
def get_version():
    return {"version": "1.0.0"}
