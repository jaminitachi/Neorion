from app.trace import TRACE


def parent_key():
    TRACE.append("parent_key")


def api_key():
    TRACE.append("api_key")


def require_admin():
    TRACE.append("require_admin")


def current_user():
    TRACE.append("current_user")
