import os

from setuptools import find_packages, setup

here = os.path.abspath(os.path.dirname(__file__))

with open(os.path.join(here, "..", "requires.txt")) as handle:
    requires = handle.read().splitlines()

setup(
    name="app-common",
    version="1.4.0",
    packages=find_packages(),
    install_requires=[line for line in requires if line and not line.startswith("#")],
)
