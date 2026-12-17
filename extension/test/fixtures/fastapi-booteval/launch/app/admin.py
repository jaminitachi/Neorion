from fastapi import FastAPI

admin = FastAPI()


@admin.get("/api")
def admin_api():
    return {"handler": "admin_api"}
