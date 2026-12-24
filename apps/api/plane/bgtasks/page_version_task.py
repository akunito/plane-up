# Copyright (c) 2023-present Plane Software, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# See the LICENSE file for details.

# Python imports
import json
from datetime import timedelta


# Third party imports
from celery import shared_task

# Django imports
from django.db import transaction
from django.utils import timezone

# Module imports
from plane.db.models import Page, PageVersion
from plane.utils.exception_logger import log_exception

PAGE_VERSION_TASK_TIMEOUT = 600
PAGE_VERSION_LIMIT = 20


@shared_task
def track_page_version(page_id, existing_instance, user_id):
    try:
        current_instance = json.loads(existing_instance) if existing_instance is not None else {}
        old_description_html = current_instance.get("description_html")

        with transaction.atomic():
            # The row lock makes runs for one page wait for each other: two at once would both keep the old text
            page = Page.objects.select_for_update(no_key=True).get(id=page_id)

            # Create a version only if description_html is updated
            if old_description_html == page.description_html:
                return

            page_version = PageVersion.objects.filter(page_id=page_id).order_by("-last_saved_at").first()

            # Update the latest version if it is the user's own and recent
            if (
                page_version
                and str(page_version.owned_by_id) == str(user_id)
                and (timezone.now() - page_version.last_saved_at).total_seconds() <= PAGE_VERSION_TASK_TIMEOUT
            ):
                page_version.description_html = page.description_html
                page_version.description_binary = page.description_binary
                page_version.description_json = page.description_json
                page_version.description_stripped = page.description_stripped
                page_version.sub_pages_data = {}
                page_version.save(
                    update_fields=[
                        "description_html",
                        "description_binary",
                        "description_json",
                        "description_stripped",
                        "sub_pages_data",
                        "updated_at",
                    ]
                )
            else:
                now = timezone.now()

                # The replaced text gets a version too when none holds it (edits made while no versions were kept).
                # Who wrote it and when is not known: it shows the page's owner and an approximate date, the
                # earliest one that keeps the order.
                if (
                    old_description_html not in (None, "", "<p></p>")
                    and not PageVersion.objects.filter(page_id=page_id, description_html=old_description_html).exists()
                ):
                    after_latest = page_version.last_saved_at + timedelta(microseconds=1) if page_version else None
                    PageVersion.objects.create(
                        page_id=page_id,
                        workspace_id=page.workspace_id,
                        description_html=old_description_html,
                        owned_by_id=page.owned_by_id,
                        last_saved_at=min(after_latest or page.created_at, now),
                    )

                PageVersion.objects.create(
                    page_id=page_id,
                    workspace_id=page.workspace_id,
                    description_json=page.description_json,
                    description_html=page.description_html,
                    description_binary=page.description_binary,
                    description_stripped=page.description_stripped,
                    owned_by_id=user_id,
                    last_saved_at=now,
                    sub_pages_data={},
                )

                # One save can add two. The queryset's delete() queues no task, which here would run before the commit.
                excess = list(
                    PageVersion.objects.filter(page_id=page_id)
                    .order_by("-last_saved_at", "-created_at")
                    .values_list("id", flat=True)[PAGE_VERSION_LIMIT:]
                )
                if excess:
                    PageVersion.objects.filter(id__in=excess).delete()

        return
    except Page.DoesNotExist:
        return
    except Exception as e:
        log_exception(e)
        return
