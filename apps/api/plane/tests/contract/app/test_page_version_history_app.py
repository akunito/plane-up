# Copyright (c) 2023-present Plane Software, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# See the LICENSE file for details.

"""APLANE-98: page history through the API that the editor uses: save, list, read, save an old text again."""

import base64
from unittest import mock

import pytest
from rest_framework import status

from plane.bgtasks.page_version_task import track_page_version
from plane.db.models import Page, PageVersion, Project, ProjectMember, ProjectPage

pytestmark = pytest.mark.contract


@pytest.fixture
def page_url(workspace, create_user):
    project = Project.objects.create(name="Docs", identifier="DOCS", workspace=workspace)
    ProjectMember.objects.create(workspace=workspace, project=project, member=create_user, role=20)
    page = Page.objects.create(workspace=workspace, owned_by=create_user, name="Notes")
    ProjectPage.objects.create(workspace=workspace, project=project, page=page)
    return f"/api/workspaces/{workspace.slug}/projects/{project.id}/pages/{page.id}/"


@pytest.fixture(autouse=True)
def _task_runs_at_once():
    with mock.patch(
        "plane.app.views.page.base.track_page_version.delay",
        side_effect=lambda **kwargs: track_page_version.apply(kwargs=kwargs),
    ):
        yield


def _payload(text):
    return {
        "description_html": f"<p>{text}</p>",
        "description_json": {"type": "doc", "content": [{"type": "text", "text": text}]},
        "description_binary": base64.b64encode(f"yjs-{text}".encode()).decode(),
    }


def _save(client, page_url, text):
    response = client.patch(f"{page_url}description/", _payload(text), format="json")
    assert response.status_code == status.HTTP_200_OK, response.content


@pytest.mark.django_db
def test_saved_text_is_listed_read_and_can_be_saved_again(session_client, page_url):
    _save(session_client, page_url, "first")
    # Each save belongs to its own ten minutes
    PageVersion.objects.update(last_saved_at="2026-01-01T00:00:00Z")
    _save(session_client, page_url, "second")

    listed = session_client.get(f"{page_url}versions/")
    assert listed.status_code == status.HTTP_200_OK
    assert len(listed.json()) == 2

    # Newest first, as the history panel shows them
    detail = session_client.get(f"{page_url}versions/{listed.json()[1]['id']}/")
    assert detail.status_code == status.HTTP_200_OK
    assert {key: detail.json()[key] for key in _payload("first")} == _payload("first")

    # There is no restore endpoint: the web client puts the version's HTML in the editor, which saves it like any edit
    _save(session_client, page_url, "first")
    assert Page.objects.get().description_html == detail.json()["description_html"]
