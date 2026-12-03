from fastapi import Header


def get_db():
    db = object()
    try:
        yield db
    finally:
        pass


def require_user(authorization: str = Header(None)):
    return authorization


def require_staff(authorization: str = Header(None)):
    return authorization


def rate_limit():
    return True
