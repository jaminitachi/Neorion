from configparser import ConfigParser
from importlib import import_module


class PkgConfigParser(ConfigParser):
    def getimport(self, section, key, **kwargs):
        full_path = self.get(section=section, key=key, **kwargs)
        if not full_path:
            return None
        module_path, _, name = full_path.rpartition(".")
        return getattr(import_module(module_path), name)

    def getlist(self, section, key, delimiter=",", **kwargs):
        val = self.get(section, key, **kwargs)
        if not val:
            return []
        return [item.strip() for item in val.split(delimiter)]


conf = PkgConfigParser()
