# Copyright (c) 2023-present Plane Software, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# See the LICENSE file for details.

"""APLANE-110: descriptions changed through the external API keep versions, by the same rule as the web app's."""

from unittest import mock

import pytest
from rest_framework import status
from rest_framework.test import APIClient

from plane.celery import app as celery_app
from plane.db.models import (
    Intake,
    IntakeIssue,
    Issue,
    IssueDescriptionVersion,
    Project,
    ProjectMember,
    State,
)

pytestmark = [pytest.mark.contract, pytest.mark.django_db]


@pytest.fixture(autouse=True)
def celery_eager():
    original = celery_app.conf.task_always_eager, celery_app.conf.task_eager_propagates
    celery_app.conf.task_always_eager, celery_app.conf.task_eager_propagates = True, False
    yield
    celery_app.conf.task_always_eager, celery_app.conf.task_eager_propagates = original


@pytest.fixture
def project(workspace, create_user):
    project = Project.objects.create(name="Home", identifier="HOME", workspace=workspace, intake_view=True)
    ProjectMember.objects.create(workspace=workspace, project=project, member=create_user, role=20)
    State.objects.create(name="Todo", project=project, workspace=workspace, group="unstarted", default=True)
    return project


@pytest.fixture
def issue(project, create_user):
    issue = Issue(name="Task", project=project, workspace=project.workspace, description_html="<p>one</p>")
    issue.save(created_by_id=create_user.id)
    return issue


def v1_url(project, rest):
    return f"/api/v1/workspaces/{project.workspace.slug}/projects/{project.id}/{rest}"


def versions():
    return list(
        IssueDescriptionVersion.objects.order_by("last_saved_at", "created_at").values_list(
            "description_html", flat=True
        )
    )


def patch(client, project, issue_id, text):
    response = client.patch(
        v1_url(project, f"work-items/{issue_id}/"), {"description_html": f"<p>{text}</p>"}, format="json"
    )
    assert response.status_code == status.HTTP_200_OK, response.data


def test_a_patch_leaves_the_old_and_the_new_text(api_key_client, project, issue, create_user):
    patch(api_key_client, project, issue.id, "two")

    assert versions() == ["<p>one</p>", "<p>two</p>"]
    old, new = IssueDescriptionVersion.objects.order_by("last_saved_at")
    assert {old.owned_by_id, new.owned_by_id} == {create_user.id}
    assert old.description_stripped == "one"
    assert old.last_saved_at < new.last_saved_at
    # The history panel lists by created_at, newest first
    assert old.created_at < new.created_at


def test_twenty_quick_edits_are_one_version_beside_the_first_text(api_key_client, project, issue):
    for number in range(20):
        patch(api_key_client, project, issue.id, f"edit {number}")

    assert versions() == ["<p>one</p>", "<p>edit 19</p>"]


def test_an_edit_ten_minutes_later_is_a_version_of_its_own(api_key_client, project, issue):
    patch(api_key_client, project, issue.id, "two")
    IssueDescriptionVersion.objects.filter(description_html="<p>two</p>").update(last_saved_at="2026-01-01T00:00:00Z")
    IssueDescriptionVersion.objects.filter(description_html="<p>one</p>").update(last_saved_at="2025-12-01T00:00:00Z")
    patch(api_key_client, project, issue.id, "three")

    assert versions() == ["<p>one</p>", "<p>two</p>", "<p>three</p>"]


def test_a_patch_without_a_new_description_adds_none(api_key_client, project, issue):
    response = api_key_client.patch(v1_url(project, f"work-items/{issue.id}/"), {"priority": "high"}, format="json")
    assert response.status_code == status.HTTP_200_OK, response.data
    patch(api_key_client, project, issue.id, "one")

    assert versions() == []


@pytest.mark.parametrize("path", ["work-items", "issues", "intake-issues"])
@pytest.mark.parametrize("door", ["app", "v1"])
def test_a_change_of_priority_is_not_credited_with_anothers_text(api_token, create_user, project, issue, door, path):
    """Somebody else saves a text while this request runs. Its own version task credits that person."""
    if (door, path) == ("app", "work-items"):
        pytest.skip("no such URL")
    intake = Intake.objects.create(name="Intake", project=project, workspace=project.workspace, is_default=True)
    IntakeIssue.objects.create(intake=intake, issue=issue, project=project, workspace=project.workspace)
    client, url = APIClient(), v1_url(project, f"{path}/{issue.id}/")
    client.credentials(HTTP_X_API_KEY=api_token.token)
    if door == "app":
        client, url = APIClient(), url.replace("/api/v1/", "/api/")
        client.force_authenticate(user=create_user)
    save = Issue.save

    def save_after_another(self, *args, **kwargs):
        Issue.objects.filter(pk=self.pk).update(description_html="<p>by another</p>")
        return save(self, *args, **kwargs)

    body = {"priority": "high"}
    with mock.patch.object(Issue, "save", save_after_another):
        response = client.patch(url, {"issue": body} if path == "intake-issues" else body, format="json")

    assert response.status_code in (200, 204), response.data
    row = Issue.objects.get(pk=issue.pk)
    assert (row.priority, row.description_html) == ("high", "<p>by another</p>")
    assert versions() == []


@pytest.mark.parametrize("door", ["app", "v1"])
def test_the_text_a_work_item_was_created_with_survives_a_quick_overwrite(api_token, create_user, project, door):
    """The writer and the tool that overwrites are often one user, minutes apart."""
    api = APIClient()
    api.credentials(HTTP_X_API_KEY=api_token.token)
    client, url = api, v1_url(project, "work-items/")
    if door == "app":
        client, url = APIClient(), f"/api/workspaces/{project.workspace.slug}/projects/{project.id}/issues/"
        client.force_authenticate(user=create_user)
    created = client.post(url, {"name": "Task", "description_html": "<p>by hand</p>"}, format="json")
    assert created.status_code == status.HTTP_201_CREATED, created.data
    assert versions() == ["<p>by hand</p>"]

    patch(api, project, created.data["id"], "by a tool")
    patch(api, project, created.data["id"], "by a tool again")

    assert versions() == ["<p>by hand</p>", "<p>by a tool again</p>"]


def test_an_intake_patch_leaves_the_old_and_the_new_text(api_key_client, project, issue):
    intake = Intake.objects.create(name="Intake", project=project, workspace=project.workspace, is_default=True)
    IntakeIssue.objects.create(intake=intake, issue=issue, project=project, workspace=project.workspace)

    response = api_key_client.patch(
        v1_url(project, f"intake-issues/{issue.id}/"), {"issue": {"description_html": "<p>two</p>"}}, format="json"
    )

    assert response.status_code == status.HTTP_200_OK, response.data
    assert versions() == ["<p>one</p>", "<p>two</p>"]


def test_an_intake_item_keeps_its_first_text(api_key_client, project):
    Intake.objects.create(name="Intake", project=project, workspace=project.workspace, is_default=True)
    response = api_key_client.post(
        v1_url(project, "intake-issues/"),
        {"issue": {"name": "Asked", "description_html": "<p>one</p>"}},
        format="json",
    )
    assert response.status_code == status.HTTP_201_CREATED, response.data
    assert versions() == ["<p>one</p>"]
