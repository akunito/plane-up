# Copyright (c) 2023-present Plane Software, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# See the LICENSE file for details.

"""APLANE-108: a save writes the fields it was sent. It used to write the whole row it had read, which put back the text
another save had replaced in the meantime."""

import base64
from unittest import mock

import pytest
from django.utils import timezone
from rest_framework import status
from rest_framework.test import APIClient

from plane.bgtasks.copy_s3_object import copy_s3_objects_of_description_and_assets
from plane.celery import app as celery_app
from plane.db.models import (
    APIToken,
    DeployBoard,
    Intake,
    IntakeIssue,
    Issue,
    IssueMention,
    Page,
    Project,
    ProjectMember,
    ProjectPage,
    State,
    WorkspaceMember,
)
from plane.tests.factories import UserFactory

pytestmark = [pytest.mark.contract, pytest.mark.django_db]

OTHER_SAVE = {
    "description_html": "<p>written meanwhile</p>",
    "description_json": {"type": "doc", "content": [{"type": "text", "text": "written meanwhile"}]},
    "description_binary": b"written meanwhile",
    "description_stripped": "written meanwhile",
}


class OtherSave:
    """Another request's write that lands between this request's read of the row and its save."""

    def __init__(self, model, values):
        self.model, self.values, self.done = model, values, 0

    def __enter__(self):
        original, outer = self.model.save, self

        def save(self, *args, **kwargs):
            if not self._state.adding and not outer.done:
                outer.done = 1
                outer.model.all_objects.filter(pk=self.pk).update(**outer.values)
            return original(self, *args, **kwargs)

        self.patcher = mock.patch.object(self.model, "save", save)
        self.patcher.start()
        return self

    def __exit__(self, *exc):
        self.patcher.stop()
        assert exc[0] or self.done, "nothing was saved, so nothing was tested"


def assert_kept(row, values=OTHER_SAVE):
    row = type(row).all_objects.get(pk=row.pk)
    for field, value in values.items():
        current = getattr(row, field)
        assert (bytes(current) if isinstance(value, bytes) else current) == value, field
    return row


@pytest.fixture
def project(workspace, create_user):
    project = Project.objects.create(name="Home", identifier="HOME", workspace=workspace, intake_view=True)
    ProjectMember.objects.create(workspace=workspace, project=project, member=create_user, role=20)
    for name, group, default in (("Todo", "unstarted", True), ("Done", "completed", False), ("New", "triage", False)):
        State.objects.create(name=name, project=project, workspace=workspace, group=group, default=default)
    return project


@pytest.fixture
def issue(project, create_user):
    issue = Issue(name="Task", project=project, workspace=project.workspace, description_html="<p>old</p>")
    issue.save(created_by_id=create_user.id)
    Issue.objects.filter(pk=issue.pk).update(updated_at="2026-01-01T00:00:00Z", updated_by=None)
    return Issue.objects.get(pk=issue.pk)


@pytest.fixture
def page(project, create_user):
    page = Page.objects.create(
        workspace=project.workspace, owned_by=create_user, name="Notes", description_html="<p>old</p>"
    )
    ProjectPage.objects.create(workspace=project.workspace, project=project, page=page)
    Page.objects.filter(pk=page.pk).update(updated_at="2026-01-01T00:00:00Z", updated_by=None)
    return Page.objects.get(pk=page.pk)


@pytest.fixture
def intake_issue(issue, project, create_user):
    intake = Intake.objects.create(name="Intake", project=project, workspace=project.workspace, is_default=True)
    Issue.objects.filter(pk=issue.pk).update(state=State.triage_objects.get(project=project))
    row = IntakeIssue(intake=intake, issue=issue, project=project, workspace=project.workspace)
    row.save(created_by_id=create_user.id)
    return row


def app_url(project, rest):
    return f"/api/workspaces/{project.workspace.slug}/projects/{project.id}/{rest}"


def v1_url(project, rest):
    return f"/api/v1/workspaces/{project.workspace.slug}/projects/{project.id}/{rest}"


def assert_audited(row, user):
    """What the whole-row save also did."""
    assert row.updated_by_id == user.id
    assert (timezone.now() - row.updated_at).total_seconds() < 60


class TestWorkItem:
    def test_app_patch(self, session_client, project, issue, create_user):
        with OtherSave(Issue, OTHER_SAVE):
            response = session_client.patch(
                app_url(project, f"issues/{issue.id}/"), {"priority": "high"}, format="json"
            )
        assert response.status_code == status.HTTP_204_NO_CONTENT, response.data
        row = assert_kept(issue)
        assert row.priority == "high"
        assert row.created_by_id == create_user.id
        assert_audited(row, create_user)

    def test_api_patch(self, api_key_client, project, issue, create_user):
        with OtherSave(Issue, OTHER_SAVE):
            response = api_key_client.patch(
                v1_url(project, f"work-items/{issue.id}/"), {"priority": "high"}, format="json"
            )
        assert response.status_code == status.HTTP_200_OK, response.data
        row = assert_kept(issue)
        assert row.priority == "high"
        assert_audited(row, create_user)

    def test_a_new_description_keeps_the_other_fields(self, api_key_client, project, issue):
        other = {"name": "Renamed", "priority": "urgent", "sort_order": 7.0}
        with OtherSave(Issue, other):
            response = api_key_client.patch(
                v1_url(project, f"work-items/{issue.id}/"), {"description_html": "<p>new</p>"}, format="json"
            )
        assert response.status_code == status.HTTP_200_OK, response.data
        row = assert_kept(issue, other)
        # save() derives the plain text, which search reads
        assert (row.description_html, row.description_stripped) == ("<p>new</p>", "new")

    def test_a_new_state_still_sets_and_clears_completed_at(self, session_client, project, issue):
        url = app_url(project, f"issues/{issue.id}/")
        done, todo = State.objects.get(project=project, name="Done"), State.objects.get(project=project, name="Todo")
        with OtherSave(Issue, OTHER_SAVE):
            session_client.patch(url, {"state_id": str(done.id)}, format="json")
        row = assert_kept(issue)
        assert row.state_id == done.id
        assert row.completed_at is not None

        session_client.patch(url, {"state_id": str(todo.id)}, format="json")
        row = assert_kept(issue)
        assert (row.state_id, row.completed_at) == (todo.id, None)

    @pytest.mark.parametrize("sent, other", [("Todo", "Done"), ("Done", "Todo")])
    def test_a_state_sent_again_brings_its_completed_at(self, session_client, project, issue, sent, other):
        """The state is written although this request does not change it, so completed_at has to follow."""
        sent, other = (State.objects.get(project=project, name=name) for name in (sent, other))
        url = app_url(project, f"issues/{issue.id}/")
        session_client.patch(url, {"state_id": str(sent.id)}, format="json")

        is_other_done = other.group == "completed"
        with OtherSave(Issue, {"state": other, "completed_at": timezone.now() if is_other_done else None}):
            session_client.patch(url, {"state_id": str(sent.id)}, format="json")

        row = Issue.objects.get(pk=issue.pk)
        assert row.state_id == sent.id
        assert (row.completed_at is not None) == (sent.group == "completed")

    def test_a_work_item_without_state_still_gets_the_default(self, session_client, project, issue):
        Issue.objects.filter(pk=issue.pk).update(state=None)
        session_client.patch(
            app_url(project, f"issues/{issue.id}/"), {"state_id": None, "priority": "low"}, format="json"
        )
        assert Issue.objects.get(pk=issue.pk).state.name == "Todo"

    def test_a_change_of_labels_alone_moves_updated_at(self, api_key_client, project, issue, create_user):
        response = api_key_client.patch(
            v1_url(project, f"work-items/{issue.id}/"), {"assignees": [str(create_user.id)]}, format="json"
        )
        assert response.status_code == status.HTTP_200_OK, response.data
        assert_audited(Issue.objects.get(pk=issue.pk), create_user)

    def test_archive_and_unarchive(self, session_client, project, issue, create_user):
        Issue.objects.filter(pk=issue.pk).update(state=State.objects.get(project=project, name="Done"))
        url = app_url(project, f"issues/{issue.id}/archive/")
        with OtherSave(Issue, OTHER_SAVE):
            assert session_client.post(url).status_code == status.HTTP_200_OK
        row = assert_kept(issue)
        assert row.archived_at is not None
        assert_audited(row, create_user)

        other = {**OTHER_SAVE, "description_html": "<p>again</p>"}
        with OtherSave(Issue, other):
            assert session_client.delete(url).status_code == status.HTTP_204_NO_CONTENT
        assert assert_kept(issue, other).archived_at is None


class TestIntake:
    @pytest.mark.parametrize("door", ["app", "v1"])
    def test_accepting_with_a_new_description_keeps_the_description(
        self, session_client, api_token, project, issue, intake_issue, door
    ):
        """No second request is needed here: the accept read the work item before this same request saved its text."""
        client, url = session_client, app_url(project, f"intake-issues/{issue.id}/")
        if door == "v1":
            client, url = APIClient(), v1_url(project, f"intake-issues/{issue.id}/")
            client.credentials(HTTP_X_API_KEY=api_token.token)

        response = client.patch(url, {"status": 1, "issue": {"description_html": "<p>new</p>"}}, format="json")

        assert response.status_code == status.HTTP_200_OK, response.data
        row = Issue.objects.get(pk=issue.pk)
        assert row.state.name == "Todo"
        assert (row.description_html, row.description_stripped) == ("<p>new</p>", "new")

    @pytest.mark.parametrize("door", ["app", "v1"])
    def test_a_guest_who_renames_does_not_send_the_old_text(self, workspace, project, issue, intake_issue, door):
        guest = UserFactory()
        WorkspaceMember.objects.create(workspace=workspace, member=guest, role=5)
        ProjectMember.objects.create(project=project, member=guest, workspace=workspace, role=5)
        IntakeIssue.objects.filter(pk=intake_issue.pk).update(created_by=guest)
        Issue.objects.filter(pk=issue.pk).update(created_by=guest)
        client, url = APIClient(), app_url(project, f"intake-issues/{issue.id}/")
        if door == "app":
            client.force_authenticate(user=guest)
        else:
            token = APIToken.objects.create(user=guest, label="Guest", token="guest-saves-token")
            client.credentials(HTTP_X_API_KEY=token.token)
            url = v1_url(project, f"intake-issues/{issue.id}/")

        with OtherSave(Issue, OTHER_SAVE):
            response = client.patch(url, {"issue": {"name": "Renamed", "priority": "urgent"}}, format="json")

        assert response.status_code == status.HTTP_200_OK, response.data
        row = assert_kept(issue)
        # A guest still changes nothing but the name and the text
        assert (row.name, row.priority) == ("Renamed", "none")

    @pytest.mark.parametrize("body, is_kept", [({"name": "Renamed"}, True), ({"description_html": "<p>hi</p>"}, False)])
    def test_only_a_new_text_removes_mentions(
        self, session_client, project, issue, intake_issue, create_user, body, is_kept
    ):
        guest = UserFactory()
        WorkspaceMember.objects.create(workspace=project.workspace, member=guest, role=5)
        ProjectMember.objects.create(project=project, member=guest, workspace=project.workspace, role=5)
        mention = f'<mention-component entity_name="user_mention" entity_identifier="{create_user.id}"/>'
        Issue.objects.filter(pk=issue.pk).update(description_html=f"<p>hi {mention}</p>", created_by=guest)
        IssueMention.objects.create(issue=issue, mention=create_user, project=project, workspace=project.workspace)
        IntakeIssue.objects.filter(pk=intake_issue.pk).update(created_by=guest)
        client = APIClient()
        client.force_authenticate(user=guest)
        eager = celery_app.conf.task_always_eager
        celery_app.conf.task_always_eager = True
        try:
            response = client.patch(app_url(project, f"intake-issues/{issue.id}/"), {"issue": body}, format="json")
        finally:
            celery_app.conf.task_always_eager = eager

        assert response.status_code == status.HTTP_200_OK, response.data
        assert IssueMention.objects.filter(issue=issue).exists() == is_kept

    def test_the_public_board_rename_does_not_send_the_old_text(self, session_client, project, issue, intake_issue):
        board = DeployBoard.objects.create(
            entity_name="project",
            entity_identifier=project.id,
            project=project,
            workspace=project.workspace,
            intake=intake_issue.intake,
        )
        with OtherSave(Issue, OTHER_SAVE):
            response = session_client.patch(
                f"/api/public/anchor/{board.anchor}/intakes/{intake_issue.intake_id}/intake-issues/{intake_issue.id}/",
                {"issue": {"name": "Renamed"}},
                format="json",
            )
        assert response.status_code == status.HTTP_200_OK, response.data
        assert assert_kept(issue).name == "Renamed"


class TestPage:
    def test_a_new_title(self, session_client, project, page, create_user):
        with OtherSave(Page, OTHER_SAVE):
            response = session_client.patch(app_url(project, f"pages/{page.id}/"), {"name": "Renamed"}, format="json")
        assert response.status_code == status.HTTP_200_OK, response.data
        row = assert_kept(page)
        assert row.name == "Renamed"
        assert_audited(row, create_user)

    @pytest.mark.parametrize(
        "method, rest, body, field, value",
        [
            ("post", "lock/", {}, "is_locked", True),
            ("delete", "lock/", {}, "is_locked", False),
            ("post", "access/", {"access": 1}, "access", 1),
        ],
    )
    def test_lock_unlock_and_access(self, session_client, project, page, create_user, method, rest, body, field, value):
        if field == "is_locked":
            Page.objects.filter(pk=page.pk).update(is_locked=not value)
        with OtherSave(Page, OTHER_SAVE):
            response = getattr(session_client, method)(app_url(project, f"pages/{page.id}/{rest}"), body, format="json")
        assert response.status_code == status.HTTP_204_NO_CONTENT
        row = assert_kept(page)
        assert getattr(row, field) == value
        assert_audited(row, create_user)

    def test_a_new_body_keeps_the_title_and_the_lock(self, session_client, project, page, create_user):
        other = {"name": "Renamed", "is_locked": True, "access": 1}
        with OtherSave(Page, other):
            response = session_client.patch(
                app_url(project, f"pages/{page.id}/description/"),
                {
                    "description_html": "<p>new</p>",
                    "description_json": {"type": "doc"},
                    "description_binary": base64.b64encode(b"new body").decode(),
                },
                format="json",
            )
        assert response.status_code == status.HTTP_200_OK, response.data
        row = assert_kept(page, other)
        assert (row.description_html, row.description_stripped) == ("<p>new</p>", "new")
        assert (row.description_json, bytes(row.description_binary)) == ({"type": "doc"}, b"new body")
        assert_audited(row, create_user)


@pytest.mark.parametrize("entity_name", ["PAGE", "ISSUE"])
def test_the_copy_worker_keeps_a_title_typed_while_it_converts(project, issue, page, create_user, entity_name):
    row = page if entity_name == "PAGE" else issue
    type(row).objects.filter(pk=row.pk).update(created_by=create_user)

    def rename(*_args):
        type(row).objects.filter(pk=row.pk).update(name="Typed meanwhile")
        return {"description_json": {"type": "doc"}, "description_binary": base64.b64encode(b"converted").decode()}

    with (
        mock.patch("plane.bgtasks.copy_s3_object.S3Storage"),
        mock.patch("plane.bgtasks.copy_s3_object.sync_with_external_service", side_effect=rename),
    ):
        copy_s3_objects_of_description_and_assets(
            entity_name, row.id, project.id, project.workspace.slug, create_user.id
        )

    row.refresh_from_db()
    assert row.name == "Typed meanwhile"
    assert row.created_by_id == create_user.id
    assert (row.description_json, bytes(row.description_binary)) == ({"type": "doc"}, b"converted")
