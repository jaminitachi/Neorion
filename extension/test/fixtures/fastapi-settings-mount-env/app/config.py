from pydantic import BaseSettings, Field


class Settings(BaseSettings):
    admin_prefix: str = Field(default="/internal")
