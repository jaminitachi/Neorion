from fastapi import Depends, FastAPI

from app.deps import current_user
from app.trace import TRACE, AuthRateLimit

auth_app = FastAPI()
auth_app.add_middleware(AuthRateLimit)


@auth_app.get("/me")
def me(user=Depends(current_user)):
    TRACE.append("me")
    return {}
