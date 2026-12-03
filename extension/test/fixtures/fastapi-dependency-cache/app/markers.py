from fastapi import Depends

# A Depends() without a callable: FastAPI uses the type of the Annotated parameter it is attached to.
auto = Depends()
