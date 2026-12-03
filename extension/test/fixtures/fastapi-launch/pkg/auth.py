from fastapi import FastAPI

auth_app = FastAPI()


@auth_app.get("/{tenant_slug}/")
def tenant_home(tenant_slug: str):
    return {"tenant": tenant_slug}
