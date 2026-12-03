import os


def get_install_requires(here):
    with open(os.path.join(here, "requires.txt")) as fp:
        return [line.strip() for line in fp if line.strip() and not line.startswith("#")]
