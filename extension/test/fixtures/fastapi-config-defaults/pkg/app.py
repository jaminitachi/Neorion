from pkg.configuration import conf


class _State:
    instance = None


def get_auth_manager_cls():
    auth_manager_cls = conf.getimport(section="core", key="auth_manager")
    if not auth_manager_cls:
        raise ValueError("No auth manager defined in the config")
    return auth_manager_cls


def create_auth_manager():
    auth_manager_cls = get_auth_manager_cls()
    _State.instance = auth_manager_cls()
    return _State.instance


def get_auth_manager():
    if _State.instance is None:
        raise RuntimeError("Auth Manager has not been initialized")
    return _State.instance
