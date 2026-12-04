from fastapi import Depends

from ..deps import rate_limit
from ..routing import StaffRouter

router = StaffRouter(prefix="/staff", tags=["staff"])


@router.get("/reports", dependencies=[Depends(rate_limit)])
def reports():
    return []


@router.delete("/cache")
def purge_cache():
    return {}
