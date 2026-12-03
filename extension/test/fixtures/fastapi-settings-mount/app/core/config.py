from functools import lru_cache

from pydantic import Field
from pydantic_settings import BaseSettings


class Settings(BaseSettings):
    PROJECT_NAME: str = "service"
    API_V1_STR: str = "/api/v1"
    USERS_PREFIX: str = Field(default="/users")
    METRICS_ENABLE: bool = False
    METRICS_PATH: str = Field(default="/metrics")
    CORS_ORIGINS: list[str] = ["*"]


@lru_cache
def get_settings() -> Settings:
    return Settings()


settings = get_settings()
