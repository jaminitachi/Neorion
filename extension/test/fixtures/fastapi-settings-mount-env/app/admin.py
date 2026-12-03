from fastapi import Depends, FastAPI


def require_admin():
    return True


admin = FastAPI()


@admin.get("/health", dependencies=[Depends(require_admin)])
def admin_health():
    return {"ok": True}
