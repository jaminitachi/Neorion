from fastapi import Depends, FastAPI


def current_admin():
    return {"admin": True}


dashboard_app = FastAPI()


@dashboard_app.get("/")
def index(admin=Depends(current_admin)):
    return {"page": "dashboard"}
