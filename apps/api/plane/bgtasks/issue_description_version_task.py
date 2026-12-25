# Copyright (c) 2023-present Plane Software, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# See the LICENSE file for details.

from celery import shared_task
from django.db import transaction
from django.utils import timezone
from datetime import timedelta
from typing import Optional, Dict
import json

from plane.db.models import Issue, IssueDescriptionVersion
from plane.utils.exception_logger import log_exception
from plane.utils.html_processor import strip_tags


def should_update_existing_version(
    version: IssueDescriptionVersion, user_id: str, max_time_difference: int = 600
) -> bool:
    if not version:
        return

    time_difference = (timezone.now() - version.last_saved_at).total_seconds()
    return str(version.owned_by_id) == str(user_id) and time_difference <= max_time_difference


def update_existing_version(version: IssueDescriptionVersion, issue) -> None:
    version.description_json = issue.description_json
    version.description_html = issue.description_html
    version.description_binary = issue.description_binary
    version.description_stripped = issue.description_stripped
    version.last_saved_at = timezone.now()

    version.save(
        update_fields=[
            "description_json",
            "description_html",
            "description_binary",
            "description_stripped",
            "last_saved_at",
        ]
    )


def has_text(description_html) -> bool:
    return description_html not in (None, "", "<p></p>")


def keep_replaced_text(issue, description_html, latest_version, user_id) -> None:
    """
    Store the text an edit replaced when no version holds it. Who wrote it and when is not known: it gets the work
    item's author and the earliest date that keeps the order.
    """
    now = timezone.now()
    after_latest = latest_version.last_saved_at + timedelta(microseconds=1) if latest_version else issue.created_at
    IssueDescriptionVersion.objects.create(
        workspace_id=issue.workspace_id,
        project_id=issue.project_id,
        issue_id=issue.id,
        owned_by_id=issue.created_by_id or user_id,
        last_saved_at=min(after_latest, now),
        description_html=description_html,
        description_stripped=strip_tags(description_html),
    )


@shared_task
def issue_description_version_task(updated_issue, issue_id, user_id, is_creating=False) -> Optional[bool]:
    try:
        # Parse updated issue data
        current_issue: Dict = json.loads(updated_issue) if updated_issue else {}

        # On creation `updated_issue` is the request, not an earlier text
        old_description_html = None if is_creating else current_issue.get("description_html")

        with transaction.atomic():
            # The row lock makes runs for one work item wait for each other: two at once would both keep the old text
            issue = Issue.objects.select_for_update(no_key=True).get(id=issue_id)

            # Check if description has changed
            if old_description_html == issue.description_html and not is_creating:
                return

            versions = IssueDescriptionVersion.objects.filter(issue_id=issue_id)
            latest_version = versions.order_by("-last_saved_at").first()
            is_joined = should_update_existing_version(version=latest_version, user_id=user_id)

            # Quick edits of one person share a version, except that the first text is kept: a person writes it, and a
            # tool with the same account may replace it a minute later.
            has_one_version = latest_version is not None and not versions.exclude(id=latest_version.id).exists()
            if has_text(old_description_html) and (not is_joined or has_one_version):
                if is_joined and latest_version.description_html == old_description_html:
                    is_joined = False
                elif not versions.filter(description_html=old_description_html).exists():
                    keep_replaced_text(issue, old_description_html, latest_version, user_id)

            # Determine whether to update existing or create new version
            if is_joined:
                update_existing_version(latest_version, issue)
            else:
                IssueDescriptionVersion.log_issue_description_version(issue, user_id)

            return

    except Issue.DoesNotExist:
        # Issue no longer exists, skip processing
        return
    except json.JSONDecodeError as e:
        log_exception(f"Invalid JSON for updated_issue: {e}")
        return
    except Exception as e:
        log_exception(f"Error processing issue description version: {e}")
        return
