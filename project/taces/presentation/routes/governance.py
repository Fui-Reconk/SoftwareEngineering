"""Administrator configuration and self-contained auditor queries."""

from decimal import Decimal, DecimalException
from io import BytesIO

from flask import Blueprint, current_app, jsonify, request, send_file
from werkzeug.exceptions import BadRequest

from taces.business.audit.service import AuditService
from taces.business.config.service import ConfigService
from taces.business.errors import ServiceError
from taces.business.auth.service import invalid
from .auth import payload, protected, service, token


governance = Blueprint("governance", __name__)


def database():
    return current_app.extensions["taces_database"]


def decimal_literal(value):
    try:
        return Decimal(value)
    except DecimalException:
        # Preserve the field location so business validation returns its 422.
        return Decimal("NaN")


@governance.get("/admin/config")
@protected()
def config_get():
    return jsonify(data=ConfigService(database(), service()).get(token()))


@governance.patch("/admin/config")
@protected(write=True)
def config_patch():
    if not request.is_json:
        raise ServiceError(415, "UNSUPPORTED_MEDIA_TYPE", "请使用application/json。")
    try:
        body = current_app.json.loads(request.get_data(), parse_float=decimal_literal)
    except ValueError:
        raise BadRequest() from None
    return jsonify(data=ConfigService(database(), service()).update(token(), body))


@governance.get("/admin/budgets")
@protected()
def course_budgets():
    return jsonify(data={"budgets": ConfigService(database(), service()).list_budgets(token())})


@governance.get("/admin/audit")
@protected()
def audit_list():
    if any(len(request.args.getlist(key)) != 1 for key in request.args):
        raise invalid()
    return jsonify(data=AuditService(database(), service()).list(token(), request.args.to_dict()))


@governance.post("/admin/audit/export")
@protected(write=True)
def audit_export():
    if request.args:
        raise invalid()
    # Export carries the selected options from every filtered column.
    request.max_content_length = 1024 * 1024
    content, filename = AuditService(database(), service()).export_csv(
        token(), payload((), {"from", "to", "course", "columns"}))
    return send_file(BytesIO(content), mimetype="text/csv", as_attachment=True,
                     download_name=filename, max_age=0, etag=False)


@governance.get("/admin/audit/filter-snapshot")
@protected()
def audit_filter_snapshot():
    if set(request.args) - {"from", "to", "course", "watermark", "before"} or any(len(request.args.getlist(key)) != 1 for key in request.args):
        raise invalid()
    return jsonify(data=AuditService(database(), service()).list(token(), request.args.to_dict(), snapshot=True))


@governance.post("/admin/audit/filter-labels")
@protected(write=True)
def audit_filter_labels():
    return jsonify(data=AuditService(database(), service()).filter_labels(token(), payload({"rowids"})))
