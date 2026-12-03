from enum import Enum
from functools import lru_cache

from pydantic_settings import BaseSettings, SettingsConfigDict


class Environment(str, Enum):
    DEVELOPMENT = "development"
    STAGING = "staging"
    PRODUCTION = "production"


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_prefix="APP_")

    ENV: Environment = Environment.DEVELOPMENT
    PROJECT_NAME: str = "orders"
    ENABLE_GZIP: bool = True
    ENABLE_SENTRY: bool = False

    def is_development(self) -> bool:
        return self.ENV == Environment.DEVELOPMENT

    def is_staging(self) -> bool:
        return self.ENV == Environment.STAGING

    @property
    def is_production(self) -> bool:
        return self.ENV == "production"


@lru_cache
def get_settings() -> Settings:
    return Settings()


settings = get_settings()
