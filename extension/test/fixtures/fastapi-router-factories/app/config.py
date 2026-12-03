from pydantic import BaseSettings


class Settings(BaseSettings):
    ENABLE_LEGACY: bool = False


settings = Settings()
