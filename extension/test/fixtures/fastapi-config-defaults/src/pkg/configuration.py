from __future__ import annotations

import os

from pkg.shared.parser import BaseConfigParser


class ConfigParserSubclass(BaseConfigParser):
    def load_test_config(self) -> None:
        self.read(os.path.join(os.path.dirname(__file__), "config_templates", "unit_tests.cfg"))


def load_standard_configuration(parser: ConfigParserSubclass) -> None:
    parser.read(os.path.expanduser("~/pkg/pkg.cfg"))


def initialize_config() -> ConfigParserSubclass:
    parser = ConfigParserSubclass()
    if parser.getboolean("core", "unit_test_mode"):
        parser.load_test_config()
    else:
        load_standard_configuration(parser)
    return parser


conf: ConfigParserSubclass = initialize_config()
conf.validate()
