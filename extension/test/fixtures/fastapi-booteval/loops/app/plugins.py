from .routers import core, extra


class Manager:
    def core(self):
        return [(core.router, "/core")]

    def extra(self):
        found = []
        found.append((extra.router, "/extra"))
        return found
