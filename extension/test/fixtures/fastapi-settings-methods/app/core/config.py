import os
from enum import Enum

from pydantic_settings import BaseSettings


class Environment(str, Enum):
    development = "development"
    test = "test"
    staging = "staging"
    production = "production"


class Settings(BaseSettings):
    ENV: Environment = Environment.development
    PROJECT_NAME: str = "orders"

    def is_environment(self, envs: set[Environment]) -> bool:
        return self.ENV in envs

    def is_staging(self) -> bool:
        return self.is_environment({Environment.staging, Environment.test})

    def is_deployed(self) -> bool:
        return self.is_staging() or self.ENV == Environment.production

    def is_local(self) -> bool:
        return not self.is_deployed() and self.ENV in (Environment.development, "test")

    def is_hosted(self) -> bool:
        return "HOSTED" in os.environ


settings = Settings()
