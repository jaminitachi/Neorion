CALLS = []


def verify_token():
    CALLS.append("verify_token")


def tenant():
    CALLS.append("tenant")


def audit():
    CALLS.append("audit")
