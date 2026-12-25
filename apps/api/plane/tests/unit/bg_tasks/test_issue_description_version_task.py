# Copyright (c) 2023-present Plane Software, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# See the LICENSE file for details.

"""APLANE-98: work item description versions, the sibling of page versions, whose errors are swallowed too."""

import json

import pytest

from plane.bgtasks.issue_description_version_sync import sync_issue_description_version
from plane.bgtasks.issue_description_version_task import issue_description_version_task
from plane.db.models import Issue, IssueDescriptionVersion, Project, State
from plane.tests.factories import UserFactory

pytestmark = pytest.mark.unit

DOC = {"type": "doc", "content": [{"type": "paragraph"}]}


@pytest.fixture
def issue(workspace):
    project = Project.objects.create(name="Home", identifier="HOME", workspace=workspace)
    State.objects.create(name="Todo", project=project, workspace=workspace, group="unstarted", default=True)
    return Issue.objects.create(
        name="Task",
        project=project,
        workspace=workspace,
        description_html="<p>one</p>",
        description_json=DOC,
    )


def test_an_edit_keeps_a_version_and_the_next_one_updates_it(issue, create_user):
    old = json.dumps({"description_html": "<p>zero</p>"})
    issue_description_version_task(updated_issue=old, issue_id=issue.id, user_id=create_user.id)

    # The replaced text had no version either, so it gets one (APLANE-110)
    assert IssueDescriptionVersion.objects.filter(issue=issue, description_html="<p>zero</p>").count() == 1
    version = IssueDescriptionVersion.objects.exclude(description_html="<p>zero</p>").get(issue=issue)
    assert (version.description_html, version.description_json) == ("<p>one</p>", DOC)

    issue.description_html = "<p>two</p>"
    issue.description_json = {**DOC, "content": []}
    issue.save()
    issue_description_version_task(updated_issue=old, issue_id=issue.id, user_id=create_user.id)

    version = IssueDescriptionVersion.objects.exclude(description_html="<p>zero</p>").get(issue=issue)
    assert (version.description_html, version.description_json) == ("<p>two</p>", {**DOC, "content": []})


def test_a_create_logged_after_the_first_edit_does_not_hide_the_first_text(issue, create_user):
    """The worker may run the create's task when the edit is already in the row."""
    Issue.objects.filter(pk=issue.pk).update(description_html="<p>two</p>")
    issue_description_version_task(updated_issue="{}", issue_id=issue.id, user_id=create_user.id, is_creating=True)
    old = json.dumps({"description_html": "<p>one</p>"})
    issue_description_version_task(updated_issue=old, issue_id=issue.id, user_id=create_user.id)

    texts = IssueDescriptionVersion.objects.order_by("last_saved_at").values_list("description_html", flat=True)
    assert list(texts) == ["<p>one</p>", "<p>two</p>"]


def test_an_empty_first_description_takes_no_version_of_its_own(issue, create_user):
    Issue.objects.filter(pk=issue.pk).update(description_html="<p></p>")
    issue_description_version_task(updated_issue="{}", issue_id=issue.id, user_id=create_user.id, is_creating=True)
    Issue.objects.filter(pk=issue.pk).update(description_html="<p>typed</p>")
    old = json.dumps({"description_html": "<p></p>"})
    issue_description_version_task(updated_issue=old, issue_id=issue.id, user_id=create_user.id)

    assert IssueDescriptionVersion.objects.get(issue=issue).description_html == "<p>typed</p>"


def test_another_persons_edit_starts_a_version_and_keeps_the_one_before(issue, create_user):
    other = UserFactory()
    for text, user in (("two", create_user), ("three", other)):
        old = json.dumps({"description_html": Issue.objects.get(pk=issue.pk).description_html})
        Issue.objects.filter(pk=issue.pk).update(description_html=f"<p>{text}</p>")
        issue_description_version_task(updated_issue=old, issue_id=issue.id, user_id=user.id)

    texts = IssueDescriptionVersion.objects.order_by("last_saved_at").values_list("description_html", flat=True)
    assert list(texts) == ["<p>one</p>", "<p>two</p>", "<p>three</p>"]


def test_the_backfill_keeps_a_version_of_each_work_item(issue, create_user):
    # BaseModel.save() sets created_by from the request, and there is none here
    Issue.objects.filter(pk=issue.pk).update(created_by=create_user)

    sync_issue_description_version()

    version = IssueDescriptionVersion.objects.get(issue=issue)
    assert (version.description_html, version.description_json) == ("<p>one</p>", DOC)
