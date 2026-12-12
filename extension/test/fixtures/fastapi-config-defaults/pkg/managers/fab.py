from pkg.managers.base import BaseAuthManager


class FabManager(BaseAuthManager[dict]):
    def get_refresh_middleware(self):
        return []
