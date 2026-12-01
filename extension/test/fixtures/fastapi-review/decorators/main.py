import functools, inspect
from fastapi import Depends, FastAPI

LOG = []
app = FastAPI()

def current_user():
    LOG.append("dep current_user")
    return "u"

def audit_log():
    LOG.append("dep audit_log")

def audited(fn):
    # fastapi-cache / slowapi style: extend the endpoint signature with an injected dependency
    @functools.wraps(fn)
    def wrapper(*args, _audit=None, **kwargs):
        LOG.append("decorator audited")
        return fn(*args, **kwargs)
    sig = inspect.signature(fn)
    wrapper.__signature__ = sig.replace(parameters=[*sig.parameters.values(),
        inspect.Parameter("_audit", inspect.Parameter.KEYWORD_ONLY, default=Depends(audit_log))])
    return wrapper

def no_wraps(fn):
    def inner():
        LOG.append("decorator no_wraps")
        return fn(user="static")
    return inner

@app.get("/audited")
@audited
def audited_route(user=Depends(current_user)):
    LOG.append("handler audited_route")
    return {}

@app.get("/plain")
@no_wraps
def plain_route(user=Depends(current_user)):
    LOG.append("handler plain_route")
    return {}


def audit_at_level(level):
    return no_wraps

@app.get("/configured")
@audit_at_level(2)
def configured(user=Depends(current_user)):
    LOG.append("handler configured")
    return {}

@no_wraps
@app.get("/above")
def above(user=Depends(current_user)):
    LOG.append("handler above")
    return {}

def nested_yield():
    def iterator():
        yield "value"
    return next(iterator())

@app.get("/registered")
def registered(value=Depends(nested_yield)):
    LOG.append(f"handler registered: {value}")
    return {}

app.add_api_route("/explicit", above)
