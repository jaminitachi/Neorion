from fastapi import Header, HTTPException


def api_key(x_api_key: str = Header(...)):
    if x_api_key != "secret":
        raise HTTPException(status_code=401)
    return x_api_key
