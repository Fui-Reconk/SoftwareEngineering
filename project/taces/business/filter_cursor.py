"""Validate bounded rowid cursors used by table-filter scans."""

import re

from taces.business.errors import ServiceError


def cursor_number(value):
    if not isinstance(value, str) or not re.fullmatch(r'-?[0-9]{1,19}', value):
        raise ServiceError(400, 'INVALID_INPUT', '筛选游标不合法。')
    result = int(value)
    if not -(2**63) <= result <= 2**63 - 1:
        raise ServiceError(400, 'INVALID_INPUT', '筛选游标不合法。')
    return result


def cursor_pair(filters):
    if ('watermark' in filters) != ('before' in filters):
        raise ServiceError(400, 'INVALID_INPUT', '筛选游标不合法。')
    if 'watermark' not in filters:
        return None, None
    watermark, before = cursor_number(filters['watermark']), cursor_number(filters['before'])
    if before > watermark:
        raise ServiceError(400, 'INVALID_INPUT', '筛选游标不合法。')
    return watermark, before
