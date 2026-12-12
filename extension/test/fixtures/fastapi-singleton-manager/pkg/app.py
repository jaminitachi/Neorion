from pkg.configuration import conf


class _State:
    instance = None


def get_manager_cls():
    cls = conf.getimport(section="core", key="manager")
    if not cls:
        raise ValueError("No manager configured")
    return cls


def create_manager():
    cls = get_manager_cls()
    _State.instance = cls()
    return _State.instance


def get_manager():
    if _State.instance is None:
        raise RuntimeError("Manager not initialized")
    return _State.instance
