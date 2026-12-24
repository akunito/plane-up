# Copyright (c) 2023-present Plane Software, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# See the LICENSE file for details.

"""APLANE-98: work item description versions, the sibling of page versions, whose errors are swallowed too."""

import json

import pytest

from plane.bgtasks.issue_description_version_sync import sync_issue_description_version
from plane.bgtasks.issue_description_version_task import issue_description_version_task
from plane.db.models import Issue, IssueDescriptionVersion, Project, State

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

    version = IssueDescriptionVersion.objects.get(issue=issue)
    assert (version.description_html, version.description_json) == ("<p>one</p>", DOC)

    issue.description_html = "<p>two</p>"
    issue.description_json = {**DOC, "content": []}
    issue.save()
    issue_description_version_task(updated_issue=old, issue_id=issue.id, user_id=create_user.id)

    version = IssueDescriptionVersion.objects.get(issue=issue)
    assert (version.description_html, version.description_json) == ("<p>two</p>", {**DOC, "content": []})


def test_the_backfill_keeps_a_version_of_each_work_item(issue, create_user):
    # BaseModel.save() sets created_by from the request, and there is none here
    Issue.objects.filter(pk=issue.pk).update(created_by=create_user)

    sync_issue_description_version()

    version = IssueDescriptionVersion.objects.get(issue=issue)
    assert (version.description_html, version.description_json) == ("<p>one</p>", DOC)
