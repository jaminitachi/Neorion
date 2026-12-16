from configparser import ConfigParser
from typing import Any
from importlib import import_module


class BaseConfigParser(ConfigParser):
    def getboolean(self, section: str, key: str, **kwargs) -> bool:
        val = str(self.get(section, key, **kwargs)).lower().strip()
        return val in ("t", "true", "1")

    def getlist(self, section: str, key: str, delimiter=",", **kwargs):
        val = self.get(section, key, **kwargs)
        return [item.strip() for item in val.split(delimiter) if item.strip()] if val else []

    def getimport(self, section: str, key: str, **kwargs) -> Any:
        full_qualified_path = self.get(section=section, key=key, **kwargs)
        if not full_qualified_path:
            return None
        module_path, _, name = full_qualified_path.rpartition(".")
        return getattr(import_module(module_path), name)
