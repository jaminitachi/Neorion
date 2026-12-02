from fastapi import Depends
from starlette.applications import Starlette
from starlette.middleware import Middleware

class Constructor:
    pass

class Last:
    pass

def ignored():
    pass

app = Starlette(middleware=[Middleware(Constructor)])
app.add_middleware(Last)

@app.route("/health")
def health(request, value=Depends(ignored)):
    pass
