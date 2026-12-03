import os

from setuptools import find_packages, setup

here = os.path.abspath(os.path.dirname(__file__))


def get_install_requires(base):
    with open(os.path.join(base, "..", "requires.txt")) as handle:
        return [line.strip() for line in handle if line.strip() and not line.startswith("#")]


setup(
    name="app-server",
    version="1.4.0",
    packages=find_packages(exclude=["tests"]),
    install_requires=get_install_requires(here),
    extras_require={"uvicorn": ["uvicorn[standard]"]},
    entry_points={"console_scripts": ["app-server=app_server.cli:main"]},
)
