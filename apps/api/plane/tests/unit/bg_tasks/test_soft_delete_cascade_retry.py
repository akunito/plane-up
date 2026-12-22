# Copyright (c) 2023-present Plane Software, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# See the LICENSE file for details.

"""APLANE-50: a soft-delete cascade that fails part-way says so and is retried.

It used to print() the failure and end as a success, leaving sub-items alive under a deleted parent.
`.apply()` runs the task the way a worker does, its retries included, without waiting the countdown.
"""

import json
import uuid
from contextlib import contextmanager
from unittest import mock

import pytest
from celery.exceptions import Reject, Retry
from django.apps import apps
from django.db import OperationalError, connection, connections, transaction
from django.db.models import QuerySet
from django.utils import timezone

from plane.bgtasks import deletion_task
from plane.bgtasks.deletion_task import SoftDeleteCascadeError, soft_delete_related_objects
from plane.db.models import Estimate, EstimatePoint, Issue, IssueLink, Project, State

pytestmark = pytest.mark.unit

HOOK = "plane.bgtasks.webhook_task.webhook_activity"  # imported inside deletion_task at call time


@pytest.fixture
def hook():
    with mock.patch(HOOK) as mocked:
        yield mocked


@pytest.fixture
def project(db, workspace, create_user):
    project = Project.objects.create(name="Home", identifier="HOME", workspace=workspace, created_by=create_user)
    State.objects.create(name="Todo", project=project, workspace=workspace, group="unstarted", default=True)
    return project


def _issue(project, name, parent=None):
    return Issue.objects.create(name=name, project=project, workspace=project.workspace, parent=parent)


@pytest.fixture
def chain(project):
    """root > child > grandchild > leaf"""
    root = _issue(project, "root")
    child = _issue(project, "child", root)
    grandchild = _issue(project, "grandchild", child)
    return root, child, grandchild, _issue(project, "leaf", grandchild)


def _mark_deleted(obj, user):
    """What SoftDeleteModel.delete() leaves for the task: deleted_at, and updated_by = the deleter."""
    type(obj).all_objects.filter(pk=obj.pk).update(deleted_at=timezone.now(), updated_by=user)


def _args(obj):
    return [obj._meta.app_label, obj._meta.model_name, str(obj.pk)]


@contextmanager
def _save_fails(row, times=None, before=None, after_commit=False):
    """`row`'s save() raises `times` times (always when None). Yields the list of its attempts."""
    real, attempts = Issue.save, []

    def save(self, *args, **kwargs):
        if self.pk != row.pk or (times is not None and len(attempts) >= times):
            return real(self, *args, **kwargs)
        attempts.append(1)
        if before:
            before()
        if after_commit:
            real(self, *args, **kwargs)
        raise RuntimeError("save refused")

    with mock.patch.object(Issue, "save", save):
        yield attempts


@contextmanager
def _retries():
    """The (kwargs, options) of every retry message the task builds."""
    real, sent = soft_delete_related_objects.signature_from_request, []

    def spy(request=None, args=None, kwargs=None, **options):
        sent.append((args, kwargs, options))
        return real(request, args, kwargs, **options)

    with mock.patch.object(soft_delete_related_objects, "signature_from_request", spy):
        yield sent


def _alive(*issues):
    return set(Issue.objects.filter(pk__in=[i.pk for i in issues]).values_list("name", flat=True))


def _announced(hook):
    return sorted(c.kwargs["event_id"] for c in hook.delay.call_args_list)


@pytest.mark.parametrize("failing", [1, 2, 3], ids=["child", "grandchild", "leaf"])
def test_a_failure_at_any_depth_is_retried_to_the_end(chain, create_user, hook, failing):
    root, *below = chain
    _mark_deleted(root, create_user)
    with _save_fails(chain[failing], times=2):
        result = soft_delete_related_objects.apply(args=_args(root))
    assert _alive(*below) == set()
    assert result.state == "SUCCESS"
    # a list, not a set: once each, over three runs
    assert _announced(hook) == sorted(str(i.pk) for i in below)
    assert {c.kwargs["actor_id"] for c in hook.delay.call_args_list} == {str(create_user.pk)}


def test_walking_again_from_the_root_does_not_reach_a_deep_failure(chain, create_user, hook):
    """Why the retry carries the failed nodes: the child is already deleted, so it is skipped with its subtree."""
    root, child, grandchild, leaf = chain
    _mark_deleted(root, create_user)
    with _save_fails(grandchild, times=1), pytest.raises(SoftDeleteCascadeError):
        soft_delete_related_objects(*_args(root))
    soft_delete_related_objects(*_args(root))
    assert _alive(child, grandchild, leaf) == {"grandchild", "leaf"}


def test_the_rest_is_walked_before_the_retry_is_asked_for(project, create_user, hook):
    root = _issue(project, "root")
    older = _issue(project, "older", root)
    bad = _issue(project, "bad", root)
    newer = _issue(project, "newer", root)
    link = IssueLink.objects.create(issue=root, url="https://example.com", project=project)
    _mark_deleted(root, create_user)
    with _save_fails(bad), pytest.raises(SoftDeleteCascadeError):
        soft_delete_related_objects(*_args(root))
    assert _alive(older, bad, newer) == {"bad"}
    assert not IssueLink.objects.filter(pk=link.pk).exists()


def test_a_failure_is_logged_with_model_pk_and_relation(chain, create_user, hook):
    root, child, grandchild, _ = chain
    _mark_deleted(root, create_user)
    with mock.patch.object(deletion_task, "log_exception") as log, _save_fails(grandchild, times=1):
        soft_delete_related_objects.apply(args=_args(root))
    (call,) = log.call_args_list
    message = str(call.args[0])
    for part in (f"db.issue {child.pk}", "relation parent_issue", f"row db.issue {grandchild.pk}", "save refused"):
        assert part in message


def test_retries_are_bounded_back_off_and_end_as_a_failure(chain, create_user, hook):
    root, child, grandchild, leaf = chain
    _mark_deleted(root, create_user)
    with mock.patch.object(deletion_task, "log_exception") as log, _save_fails(grandchild) as attempts:
        with _retries() as sent:
            result = soft_delete_related_objects.apply(args=_args(root))
    assert result.state == "FAILURE"
    assert isinstance(result.result, SoftDeleteCascadeError)
    assert len(attempts) == 6  # the first run and five retries
    # celery builds the message once more before it refuses the sixth retry
    assert [options["countdown"] for _, _, options in sent[:5]] == [30, 60, 120, 240, 480]
    for args, kwargs, _ in sent:
        assert args == _args(root)
        assert json.loads(json.dumps(kwargs)) == kwargs
        assert kwargs["actor_id"] == str(create_user.pk)
        assert kwargs["pending"] == [[*_args(child), []], [*_args(grandchild), []]]
    assert "incomplete after 5 retries" in str(log.call_args.args[0])
    assert _alive(child, grandchild, leaf) == {"grandchild", "leaf"}
    assert _announced(hook) == [str(child.pk)]


def test_a_clean_run_asks_for_no_retry(chain, create_user, hook):
    root, *below = chain
    _mark_deleted(root, create_user)
    with mock.patch.object(deletion_task, "log_exception") as log, _retries() as sent:
        # the message SoftDeleteModel.delete() queues, now and in older versions
        result = soft_delete_related_objects.apply(args=_args(root), kwargs={"using": None})
    assert (result.state, sent, log.call_count) == ("SUCCESS", [], 0)
    assert _alive(*below) == set()


def test_a_failed_set_null_does_not_kill_the_task_and_is_retried(project, create_user, hook):
    estimate = Estimate.objects.create(name="Points", project=project)
    point = EstimatePoint.objects.create(estimate=estimate, key=1, value="1", project=project)
    item = _issue(project, "estimated")
    Issue.objects.filter(pk=item.pk).update(estimate_point=point)
    _mark_deleted(estimate, create_user)
    real, attempts = QuerySet.update, []

    def update(self, **kwargs):
        if "estimate_point" in kwargs and not attempts:
            attempts.append(1)
            raise RuntimeError("update refused")
        return real(self, **kwargs)

    with mock.patch.object(QuerySet, "update", update):
        result = soft_delete_related_objects.apply(args=_args(estimate))
    assert (attempts, result.state) == ([1], "SUCCESS")
    assert Issue.objects.get(pk=item.pk).estimate_point_id is None
    assert not EstimatePoint.objects.filter(pk=point.pk).exists()


def test_a_root_that_cannot_be_read_is_retried_with_its_deleter(chain, create_user, hook):
    root, *below = chain
    _mark_deleted(root, create_user)
    real, calls = Issue.all_objects.get, []

    def get(*args, **kwargs):
        calls.append(1)
        if len(calls) == 1:
            raise OperationalError("database is down")
        return real(*args, **kwargs)

    with mock.patch.object(Issue.all_objects, "get", get):
        result = soft_delete_related_objects.apply(args=_args(root))
    assert result.state == "SUCCESS"
    assert _alive(*below) == set()
    assert {c.kwargs["actor_id"] for c in hook.delay.call_args_list} == {str(create_user.pk)}


def test_a_save_that_committed_and_still_raised_does_not_lose_the_subtree(chain, create_user, hook):
    root, child, grandchild, leaf = chain
    _mark_deleted(root, create_user)
    with _save_fails(child, times=1, after_commit=True):
        soft_delete_related_objects.apply(args=_args(root))
    assert _alive(child, grandchild, leaf) == set()


def test_a_retry_skips_a_listed_node_that_is_alive(chain, create_user, hook):
    root, child, grandchild, leaf = chain
    _mark_deleted(root, create_user)
    soft_delete_related_objects.apply(args=_args(root), kwargs={"pending": [[*_args(child), []]]}, retries=1)
    assert _alive(child, grandchild, leaf) == {"child", "grandchild", "leaf"}


def _first_run(root):
    """Run the task as a worker would and return the retry message it asks for, undelivered."""
    with mock.patch.object(soft_delete_related_objects, "retry", side_effect=Retry()) as retry:
        soft_delete_related_objects.apply(args=_args(root))
    return {"args": retry.call_args.kwargs["args"], "kwargs": retry.call_args.kwargs["kwargs"], "retries": 1}


def test_a_tree_restored_before_the_retry_stays_alive(project, create_user, hook):
    root = _issue(project, "root")
    good = _issue(project, "good", root)
    bad = _issue(project, "bad", root)
    _mark_deleted(root, create_user)
    with _save_fails(bad):
        message = _first_run(root)
    assert _announced(hook) == [str(good.pk)]
    Issue.all_objects.filter(pk__in=[root.pk, good.pk]).update(deleted_at=None)

    assert soft_delete_related_objects.apply(**message).state == "SUCCESS"
    assert _alive(root, good, bad) == {"root", "good", "bad"}
    assert _announced(hook) == [str(good.pk)]


def test_a_live_root_whose_own_save_failed_is_logged_and_stays_alive(project, create_user, hook):
    """The price of the test above: the retry cannot tell this root from a restored one."""
    root = _issue(project, "root")
    child = _issue(project, "child", root)
    with mock.patch.object(deletion_task, "log_exception") as log, _save_fails(root, times=1):
        assert soft_delete_related_objects.apply(args=_args(root)).state == "SUCCESS"
    assert _alive(root, child) == {"root"}
    (call,) = log.call_args_list
    assert f"db.issue {root.pk}, saving its own deleted_at" in str(call.args[0])


def test_repeated_failures_are_logged_in_full_only_first_and_last(project, create_user, hook):
    root = _issue(project, "root")
    rows = [_issue(project, f"bad {i}", root) for i in range(3)]
    _mark_deleted(root, create_user)
    real = Issue.save

    def save(self, *args, **kwargs):
        if self.pk in {r.pk for r in rows}:
            raise RuntimeError("save refused")
        return real(self, *args, **kwargs)

    with mock.patch.object(deletion_task, "log_exception") as log, mock.patch.object(Issue, "save", save):
        soft_delete_related_objects.apply(args=_args(root))
    messages = [str(c.args[0]) for c in log.call_args_list]
    in_full = [m for m in messages if m.startswith("Soft-delete cascade failed on")]
    summaries = [m for m in messages if "incomplete after" in m]
    assert [sum(f"row db.issue {r.pk}" in m for m in in_full) for r in rows] == [2, 2, 2]
    assert len(summaries) == 5 and len(messages) == len(in_full) + len(summaries)
    assert ["{'RuntimeError': 3}" in m for m in summaries] == [True] * 4 + [False]


def test_a_failure_first_seen_on_a_middle_attempt_is_logged_in_full(chain, create_user, hook):
    root, child, grandchild, leaf = chain
    _mark_deleted(root, create_user)
    # attempt 1 fails on the child, attempt 2 gets past it and fails on the grandchild
    with mock.patch.object(deletion_task, "log_exception") as log:
        with _save_fails(child, times=1), _save_fails(grandchild, times=1):
            result = soft_delete_related_objects.apply(args=_args(root))
    assert (result.state, _alive(child, grandchild, leaf)) == ("SUCCESS", set())
    messages = [str(c.args[0]) for c in log.call_args_list]
    for row in (child, grandchild):
        assert sum("cascade failed on" in m and f"row db.issue {row.pk}" in m for m in messages) == 1


def test_a_new_relation_failing_on_a_listed_node_is_logged_in_full(chain, create_user, hook):
    root, *_ = chain
    _mark_deleted(root, create_user)
    seen = ["relation parent_issue"]
    real = deletion_task._cascade_relation

    def relation_fails(run, instance, relation, related_name):
        if related_name in ("parent_issue", "issue_link"):
            raise RuntimeError("relation refused")
        return real(run, instance, relation, related_name)

    with (
        mock.patch.object(deletion_task, "log_exception") as log,
        mock.patch.object(deletion_task, "_cascade_relation", relation_fails),
        mock.patch.object(soft_delete_related_objects, "retry", side_effect=Retry()),
    ):
        soft_delete_related_objects.apply(args=_args(root), kwargs={"pending": [[*_args(root), seen]]}, retries=1)
    in_full = [str(c.args[0]) for c in log.call_args_list if "cascade failed on" in str(c.args[0])]
    assert len(in_full) == 1 and "relation issue_link" in in_full[0]


def test_a_retry_that_cannot_be_published_is_logged(chain, create_user, hook):
    """celery's own retry(), with only the publish failing."""
    root, child, *_ = chain
    _mark_deleted(root, create_user)
    task = soft_delete_related_objects
    task.push_request(id=str(uuid.uuid4()), called_directly=False, is_eager=False, retries=0, delivery_info={})
    try:
        with (
            mock.patch.object(deletion_task, "log_exception") as log,
            mock.patch("celery.canvas.Signature.apply_async", side_effect=OSError("broker down")),
            _save_fails(child),
            pytest.raises(Reject),
        ):
            task.run(*_args(root))
    finally:
        task.pop_request()
    message = str(log.call_args.args[0])
    for part in ("incomplete after 0 retries", f"db.issue {child.pk}", "could not be queued: broker down"):
        assert part in message


def test_inside_a_broken_transaction_the_failure_is_the_cascades_own(chain, create_user, hook):
    root, child, *_ = chain
    _mark_deleted(root, create_user)

    def break_transaction():
        with connection.cursor() as cur:
            cur.execute("SELECT 1/0")

    with pytest.raises(SoftDeleteCascadeError), transaction.atomic():
        with _save_fails(child, before=break_transaction):
            soft_delete_related_objects(*_args(root))
    assert _alive(child) == {"child"}


@pytest.mark.django_db(transaction=True)
def test_a_connection_lost_half_way_is_reopened_for_the_other_relations(workspace, create_user, hook):
    """Outside a transaction, as in a worker."""
    project = Project.objects.create(name="Home", identifier="HOME", workspace=workspace)
    root = _issue(project, "root")
    child = _issue(project, "child", root)
    link = IssueLink.objects.create(issue=root, url="https://example.com", project=project)
    names = [r.get_accessor_name() for r in Issue._meta.related_objects]
    assert names.index("parent_issue") < names.index("issue_link")  # the link comes after the break
    _mark_deleted(root, create_user)

    def die():
        with connection.cursor() as cur:
            cur.execute("SELECT pg_terminate_backend(pg_backend_pid())")

    try:
        with _save_fails(child, before=die), pytest.raises(SoftDeleteCascadeError):
            soft_delete_related_objects(*_args(root))
        assert _alive(child) == {"child"}
        assert not IssueLink.objects.filter(pk=link.pk).exists()
    finally:
        # A dead connection fails the teardown's flush, and the rows left behind (--reuse-db) break
        # every later run.
        connection.close()


@pytest.mark.django_db(transaction=True)
def test_with_the_database_down_a_relation_stops_at_its_first_row(workspace, create_user, hook):
    project = Project.objects.create(name="Home", identifier="HOME", workspace=workspace)
    root = _issue(project, "root")
    rows = [_issue(project, f"child {i}", root) for i in range(3)]
    _mark_deleted(root, create_user)
    down = mock.patch.object(connections["default"], "connect", side_effect=OperationalError("database is down"))

    def die():
        down.start()
        with connection.cursor() as cur:
            cur.execute("SELECT pg_terminate_backend(pg_backend_pid())")

    try:
        # ordering is -created_at: the last one is walked first
        with mock.patch.object(deletion_task, "log_exception") as log, _save_fails(rows[-1], before=die):
            with pytest.raises(SoftDeleteCascadeError):
                soft_delete_related_objects(*_args(root))
        assert sum(", row " in str(c.args[0]) for c in log.call_args_list) == 1
    finally:
        mock.patch.stopall()
        connection.close()
    assert _alive(*rows) == {"child 0", "child 1", "child 2"}


@pytest.mark.django_db
def test_every_relation_can_be_queried():
    """A relation the cascade can never read was one print() line per delete; now it would be five
    retries and a FAILURE for every delete of that model. Only the queries are covered, on a row
    with nothing under it: whether existing rows can be SAVED is not."""
    broken = []
    with mock.patch.object(deletion_task, "log_exception", lambda e: broken.append(str(e))):
        for model in apps.get_models():
            if not hasattr(model, "deleted_at"):
                continue
            run = deletion_task._CascadeRun(None)
            # deleted, so that the node itself is not saved
            row = model(pk=uuid.uuid4(), deleted_at=timezone.now())
            with mock.patch.object(model.all_objects, "get", return_value=row):
                deletion_task._cascade_node(run, tuple(_args(row)))
    assert broken == []
