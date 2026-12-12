import fastapi
from fastapi import Request
from fastapi.security import APIKeyHeader

from ..tracing import tracer

api_key_header = APIKeyHeader(name="Authorization", auto_error=False)
azure_api_key_header = APIKeyHeader(name="API-Key", auto_error=False)
anthropic_api_key_header = APIKeyHeader(name="x-api-key", auto_error=False)
google_key_header = APIKeyHeader(name="x-goog-api-key", auto_error=False)
apim_header = APIKeyHeader(name="Ocp-Apim-Subscription-Key", auto_error=False)
custom_key_header = APIKeyHeader(name="x-custom-key", auto_error=False)


class Auth:
    pass


@tracer.wrap()
async def user_api_key_auth(
    request: Request,
    api_key: str = fastapi.Security(api_key_header),
    azure_api_key_header: str | None = fastapi.Security(azure_api_key_header),
    anthropic_api_key_header: str | None = fastapi.Security(anthropic_api_key_header),
    google_key_header: str | None = fastapi.Security(google_key_header),
    apim_header: str | None = fastapi.Security(apim_header),
    custom_key_header: str | None = fastapi.Security(custom_key_header),
) -> Auth:
    return Auth()
