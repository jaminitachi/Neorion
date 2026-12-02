from fastapi import Depends, FastAPI

from app.portal import portal

app = FastAPI(docs_url="/api-docs")


def visitor():
    pass


@app.get("/{slug}", dependencies=[Depends(visitor)])
def page(slug: str):
    return {"slug": slug}


app.mount("/portal", portal)
