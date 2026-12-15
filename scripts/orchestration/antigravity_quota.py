"""Antigravity per-model quota helpers.

The local language server probe (internal GetUserStatus API with a CSRF token
read from the process command line) was disabled on 2026-12-01 at the user's
request: Google's Antigravity terms forbid third-party access, so this kit no
longer touches Antigravity internals. Use Orca's rate-limit buckets, or check
the quota by hand in the Antigravity app.
"""
import datetime as dt

FIVE_HOURS = 300


def parse_status(status, now_ms):
    """Turn a GetUserStatus reply into per-model scheduler windows.

    A model without remainingFraction has used its whole short window; the
    Antigravity settings page shows that state as 0% remaining.
    """
    models = {}
    configs = status.get('userStatus', {}).get('cascadeModelConfigData', {}).get('clientModelConfigs', [])
    for c in configs:
        quota = c.get('quotaInfo')
        if not c.get('modelId') or not isinstance(quota, dict):
            continue
        remaining = quota.get('remainingFraction', 0)
        resets_at = None
        try:
            resets_at = dt.datetime.fromisoformat(quota['resetTime'].replace('Z', '+00:00')).timestamp() * 1000
        except (KeyError, AttributeError, ValueError):
            pass
        models[c['modelId']] = [{'window': 'session', 'used_percent': round((1 - remaining) * 100, 1),
                                 'resets_at': resets_at, 'window_minutes': FIVE_HOURS}]
    return {'status': 'ok' if models else 'unknown', 'windows': [], 'models': models,
            'updated_at_ms': now_ms if models else None,
            'weekly_window': 'not exposed by GetUserStatus'}


def probe(now_ms):
    """Disabled: never read Antigravity processes or call its local server."""
    return {'status': 'unknown', 'windows': [], 'models': {}, 'updated_at_ms': None,
            'reason': 'Antigravity local probe disabled (ToS risk); use Orca buckets or check the app by hand'}
