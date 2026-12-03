import os
from enum import StrEnum
from pathlib import Path

from pydantic_settings import BaseSettings, SettingsConfigDict


class Environment(StrEnum):
    development = "development"
    testing = "testing"
    sandbox = "sandbox"
    production = "production"


env = Environment(os.getenv("APP_ENV", Environment.development))
server_dir = Path(__file__).resolve().parent.parent
if env == Environment.testing:
    env_file = ".env.testing"
elif env == Environment.development:
    env_file = (server_dir.parent / ".env", server_dir / ".env")
else:
    env_file = ".env"


class Settings(BaseSettings):
    ENV: Environment = Environment.development
    DEBUG: bool = False
    PROJECT_NAME: str = "orders"

    model_config = SettingsConfigDict(env_prefix="APP_", env_file=env_file, extra="allow")

    def is_environment(self, environments: set[Environment]) -> bool:
        return self.ENV in environments

    def is_development(self) -> bool:
        return self.is_environment({Environment.development})

    def is_production(self) -> bool:
        return self.is_environment({Environment.production})


settings = Settings()
