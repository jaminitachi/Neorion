import functools


class Tracer:
    def wrap(self):
        def deco(fn):
            return fn
        return deco


tracer = Tracer()


def span_wrapper(func):
    @functools.wraps(func)
    async def wrapper(*args, **kwargs):
        return await func(*args, **kwargs)
    return wrapper
