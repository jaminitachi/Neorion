from typing import Annotated
from fastapi import Depends
from fastapi.security import OAuth2PasswordBearer

def leaf():
    yield 1

def middle(value=Depends(leaf)):
    return value

def outer(value=Depends(middle)):
    return value

def optional():
    return None

def required():
    return True

def choose(*, enforce=True):
    return required if enforce == True else optional

def scoped():
    return True

class Checker:
    def __call__(self, value=Depends(leaf)):
        return value

class Constructed:
    def __init__(self, value=Depends(middle)):
        self.value = value

check = Checker()
bearer = OAuth2PasswordBearer(tokenUrl="/token", auto_error=False)
User = Annotated[str, Depends(bearer)]
