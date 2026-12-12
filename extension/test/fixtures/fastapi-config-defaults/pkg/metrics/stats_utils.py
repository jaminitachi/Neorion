from pkg.configuration import conf


def is_metrics_enabled():
    return conf.getboolean("metrics", "statsd_on") or conf.getboolean("metrics", "otel_on")
