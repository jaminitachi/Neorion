import os
from types import SimpleNamespace

from setuptools import find_packages, setup

here = os.path.abspath(os.path.dirname(__file__))
project_root = os.path.normpath(os.path.join(here, os.pardir))


def get_relative_path(path):
    return os.path.join(here, os.path.pardir, path)


def get_install_requires():
    with open(os.path.join(here, "requires.txt")) as fp:
        return [line.strip() for line in fp if line.strip() and not line.startswith("#")]


about = SimpleNamespace()
with open(get_relative_path("__packaging__.py")) as fp:
    exec(fp.read(), about.__dict__)

server_install_requires = get_install_requires() + [
    "uvicorn[standard]>=0.17,<1",
    "gunicorn>=22",
]

setup(
    name="app-server",
    version="0.3.0",
    packages=find_packages(exclude=["tests"]),
    install_requires=server_install_requires + about.get_install_requires(project_root),
)
