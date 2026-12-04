from app.core.settings.app import AppSettings


class DevAppSettings(AppSettings):
    debug: bool = True

    class Config(AppSettings.Config):
        env_file = "dev.env"


class ProdAppSettings(AppSettings):
    pass


class TestAppSettings(AppSettings):
    debug: bool = True
