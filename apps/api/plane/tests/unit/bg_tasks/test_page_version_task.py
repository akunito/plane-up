# Copyright (c) 2023-present Plane Software, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# See the LICENSE file for details.

"""APLANE-98: an edited page keeps versions, with its text as saved.

A person's next edit within ten minutes overwrites their version instead of adding one.

The task swallows its own errors, so a renamed model field left it doing nothing without a trace:
these tests read the rows it leaves, never its return value.
"""

import json
import threading
from datetime import timedelta
from unittest import mock

import pytest
from django.db import connections
from django.utils import timezone

from plane.bgtasks.page_version_task import PAGE_VERSION_TASK_TIMEOUT, track_page_version
from plane.bgtasks.workspace_seed_task import create_pages
from plane.db.models import Page, PageVersion, Project, User

pytestmark = pytest.mark.unit


def _doc(text):
    return {"type": "doc", "content": [{"type": "paragraph", "content": [{"type": "text", "text": text}]}]}


@pytest.fixture
def page(workspace, create_user):
    return Page.objects.create(
        workspace=workspace,
        owned_by=create_user,
        name="Notes",
    )


@pytest.fixture
def old_page(workspace, create_user):
    """Written before versions were kept: it has text and no version."""
    page = Page.objects.create(
        workspace=workspace,
        owned_by=create_user,
        name="Old notes",
        description_html="<p>zero</p>",
        description_json=_doc("zero"),
        description_binary=b"yjs-zero",
    )
    Page.objects.filter(pk=page.pk).update(created_at=timezone.now() - timedelta(days=30))
    page.refresh_from_db()
    return page


def _edit(page, text, user):
    """What the description endpoint does: save the page, then hand the task the text it replaced."""
    old = json.dumps({"description_html": page.description_html})
    page.description_html = f"<p>{text}</p>"
    page.description_json = _doc(text)
    page.description_binary = f"yjs-{text}".encode()
    page.save()
    track_page_version(page_id=page.id, existing_instance=old, user_id=user.id)


def _versions(page):
    return list(PageVersion.objects.filter(page=page).order_by("last_saved_at"))


def _age(version, seconds):
    PageVersion.objects.filter(pk=version.pk).update(last_saved_at=timezone.now() - timedelta(seconds=seconds))


def _assert_holds(version, text):
    assert version.description_html == f"<p>{text}</p>"
    assert version.description_json == _doc(text)
    assert bytes(version.description_binary) == f"yjs-{text}".encode()
    assert version.description_stripped == text


def test_an_edit_keeps_a_version_with_the_saved_text(page, create_user):
    _edit(page, "one", create_user)

    (version,) = _versions(page)
    _assert_holds(version, "one")
    assert version.owned_by_id == create_user.id
    assert version.workspace_id == page.workspace_id


def test_the_first_edit_of_an_old_page_keeps_the_text_it_replaces(old_page, create_user):
    editor = User.objects.create(email="other@plane.so", username="other")

    _edit(old_page, "one", editor)

    old, new = _versions(old_page)
    assert (old.description_html, old.description_stripped) == ("<p>zero</p>", "zero")
    assert (old.description_json, old.description_binary) == ({}, None)
    assert (old.owned_by_id, old.last_saved_at) == (create_user.id, old_page.created_at)
    _assert_holds(new, "one")
    assert new.owned_by_id == editor.id


@pytest.mark.parametrize("age", [timedelta(days=30), timedelta(0)], ids=["old", "created just now"])
def test_a_second_edit_within_the_window_adds_no_version(old_page, create_user, age):
    Page.objects.filter(pk=old_page.pk).update(created_at=timezone.now() - age)
    old_page.refresh_from_db()

    _edit(old_page, "one", create_user)
    _edit(old_page, "two", create_user)

    old, new = _versions(old_page)
    assert old.description_html == "<p>zero</p>"
    _assert_holds(new, "two")


def test_two_runs_for_one_save_keep_the_old_text_once(old_page, create_user):
    saved = {"existing_instance": json.dumps({"description_html": "<p>zero</p>"}), "user_id": create_user.id}
    _edit(old_page, "one", create_user)
    track_page_version(page_id=old_page.id, **saved)

    assert [v.description_html for v in _versions(old_page)] == ["<p>zero</p>", "<p>one</p>"]


@pytest.mark.django_db(transaction=True)
def test_two_runs_at_the_same_time_keep_the_old_text_once(old_page, create_user):
    """The first run is held right after it looked for a version, until the second one waits or has finished."""
    Page.objects.filter(pk=old_page.pk).update(description_html="<p>one</p>")
    saved = json.dumps({"description_html": "<p>zero</p>"})
    first_looked, second_ended = threading.Event(), threading.Event()
    now = timezone.now

    def run():
        try:
            track_page_version(page_id=old_page.id, existing_instance=saved, user_id=create_user.id)
        finally:
            connections.close_all()

    def second():
        first_looked.wait(10)
        run()
        second_ended.set()

    def held_now():
        # Called once a version was looked for and before the new one is written
        if threading.current_thread().name == "first" and not first_looked.is_set():
            first_looked.set()
            second_ended.wait(2)
        return now()

    threads = [threading.Thread(target=run, name="first"), threading.Thread(target=second, name="second")]
    with mock.patch("plane.bgtasks.page_version_task.timezone.now", side_effect=held_now):
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join(30)

    assert second_ended.is_set()
    assert [v.description_html for v in _versions(old_page)] == ["<p>zero</p>", "<p>one</p>"]


def test_the_same_person_within_the_window_updates_the_version(page, create_user):
    PageVersion.objects.create(
        page=page, workspace=page.workspace, owned_by=create_user, description_html="<p>zero</p>"
    )

    _edit(page, "one", create_user)

    (version,) = _versions(page)
    _assert_holds(version, "one")


def test_after_the_window_a_new_version_starts_and_the_old_one_stays(page, create_user):
    _edit(page, "one", create_user)
    _age(_versions(page)[0], PAGE_VERSION_TASK_TIMEOUT + 1)

    _edit(page, "two", create_user)

    first, second = _versions(page)
    _assert_holds(first, "one")
    _assert_holds(second, "two")


def test_another_person_gets_a_version_of_their_own(page, create_user):
    other = User.objects.create(email="other@plane.so", username="other")
    _edit(page, "one", create_user)
    _edit(page, "two", other)

    first, second = _versions(page)
    _assert_holds(first, "one")
    _assert_holds(second, "two")
    assert [first.owned_by_id, second.owned_by_id] == [create_user.id, other.id]


def test_a_save_that_changes_no_text_keeps_no_version(page, create_user):
    track_page_version(
        page_id=page.id,
        existing_instance=json.dumps({"description_html": page.description_html}),
        user_id=create_user.id,
    )

    assert _versions(page) == []


def test_text_from_an_edit_that_left_no_version_is_kept_between(old_page, create_user):
    """The latest version is older than the page's text: "zero" was saved while the task kept nothing."""
    latest = PageVersion.objects.create(
        page=old_page,
        workspace=old_page.workspace,
        owned_by=create_user,
        description_html="<p>before</p>",
        last_saved_at=timezone.now() - timedelta(days=20),
    )

    _edit(old_page, "one", create_user)

    before, old, new = _versions(old_page)
    assert before.pk == latest.pk
    assert (old.description_html, old.owned_by_id) == ("<p>zero</p>", old_page.owned_by_id)
    assert latest.last_saved_at < old.last_saved_at < new.last_saved_at
    _assert_holds(new, "one")


@pytest.mark.parametrize(
    "existing_instance", [None, json.dumps({"description_html": ""})], ids=["no instance", "empty text"]
)
def test_no_old_text_keeps_only_the_new_one(old_page, create_user, existing_instance):
    track_page_version(page_id=old_page.id, existing_instance=existing_instance, user_id=create_user.id)

    (version,) = _versions(old_page)
    _assert_holds(version, "zero")


def test_a_save_that_adds_two_versions_stays_within_the_limit(old_page, create_user):
    now = timezone.now()
    for hours in range(20, 0, -1):
        PageVersion.objects.create(
            page=old_page,
            workspace=old_page.workspace,
            owned_by=create_user,
            description_html=f"<p>{hours}</p>",
            last_saved_at=now - timedelta(hours=hours),
        )

    _edit(old_page, "one", create_user)

    kept = [f"<p>{hours}</p>" for hours in range(18, 0, -1)]
    assert [v.description_html for v in _versions(old_page)] == [*kept, "<p>zero</p>", "<p>one</p>"]


def test_the_twenty_first_version_drops_the_oldest(page, create_user):
    now = timezone.now()
    kept = [
        PageVersion.objects.create(
            page=page,
            workspace=page.workspace,
            owned_by=create_user,
            description_html=f"<p>{hours}</p>",
            last_saved_at=now - timedelta(hours=hours),
        )
        for hours in range(20, 0, -1)
    ]

    _edit(page, "new", create_user)

    versions = _versions(page)
    assert len(versions) == 20
    assert [v.pk for v in versions[:-1]] == [v.pk for v in kept[1:]]
    _assert_holds(versions[-1], "new")


def test_seeded_pages_carry_their_document(workspace, create_user):
    """The same rename: the seeder reads `description_json`, the seed file has to call it that."""
    project = Project.objects.create(name="Demo", identifier="DEMO", workspace=workspace)

    create_pages(workspace, {1: project.id}, create_user)

    pages = list(Page.objects.filter(workspace=workspace))
    assert len(pages) == 2
    for page in pages:
        assert page.description_json.get("type") == "doc", page.name
        assert page.description_json["content"], page.name
