from __future__ import annotations

from pkg.configuration import conf


def is_metrics_enabled() -> bool:
    return any(
        (
            conf.getboolean("metrics", "statsd_datadog_enabled", fallback=False),
            conf.getboolean("metrics", "statsd_on", fallback=False),
            conf.getboolean("metrics", "otel_on", fallback=False),
        )
    )
