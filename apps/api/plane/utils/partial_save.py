# Copyright (c) 2023-present Plane Software, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# See the LICENSE file for details.

from rest_framework.serializers import raise_errors_on_nested_writes

# BaseModel.save() sets updated_by and Django sets updated_at (auto_now), but with update_fields only what is named is
# written.
AUDIT_FIELDS = ("updated_at", "updated_by")


def save_fields(instance, *fields):
    """
    Write only `fields` of a row that was read earlier. A plain save() writes every column as it was then read, and so
    puts back what another request has changed since (APLANE-108). The model's save() adds what it derives from them.
    """
    instance.save(update_fields={*fields, *AUDIT_FIELDS})


class PartialSaveMixin:
    """ModelSerializer whose update() writes only the fields that were sent. Many-to-many fields are not handled."""

    def update(self, instance, validated_data):
        raise_errors_on_nested_writes("update", self, validated_data)
        for name, value in validated_data.items():
            setattr(instance, name, value)
        # What is no column (a list of ids for the response, for example) is only set on the instance
        columns = {name for field in instance._meta.concrete_fields for name in (field.name, field.attname)}
        save_fields(instance, *(columns & validated_data.keys()))
        return instance
