from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware

import service

gateway = FastAPI()
gateway.add_middleware(CORSMiddleware, allow_origins=["*"])


@gateway.get("/health")
def health():
    return {"gateway": True}


gateway.mount("/internal", service.app)
