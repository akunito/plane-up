# Copyright (c) 2023-present Plane Software, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# See the LICENSE file for details.

# Python imports
import json

# Django imports
from django.core.serializers.json import DjangoJSONEncoder
from django.utils import timezone
from django.db.models import Q, Value, UUIDField
from django.db.models.functions import Coalesce
from django.contrib.postgres.aggregates import ArrayAgg
from django.contrib.postgres.fields import ArrayField

# Third party imports
from rest_framework import status
from rest_framework.response import Response
from drf_spectacular.utils import OpenApiResponse, OpenApiRequest

# Module imports
from plane.api.serializers import (
    IntakeIssueSerializer,
    IssueSerializer,
    IntakeIssueCreateSerializer,
    IntakeIssueUpdateSerializer,
)
from plane.app.permissions import ProjectLitePermission
from plane.bgtasks.issue_activities_task import issue_activity
from plane.bgtasks.issue_description_version_task import issue_description_version_task
from plane.db.models import Intake, IntakeIssue, Issue, Project, ProjectMember, State, StateGroup, WorkspaceMember
from plane.utils.favorites import drop_work_item_favorites
from plane.utils.recent_visits import drop_work_item_recent_visits
from plane.utils.host import base_host
from plane.utils.serializers import writable_data
from plane.utils.content_validator import validate_html_content
from .base import BaseAPIView
from .issue import is_restricted_guest
from plane.db.models.intake import SourceType
from plane.utils.openapi import (
    intake_docs,
    WORKSPACE_SLUG_PARAMETER,
    PROJECT_ID_PARAMETER,
    ISSUE_ID_PARAMETER,
    CURSOR_PARAMETER,
    PER_PAGE_PARAMETER,
    FIELDS_PARAMETER,
    EXPAND_PARAMETER,
    create_paginated_response,
    # Request Examples
    INTAKE_ISSUE_CREATE_EXAMPLE,
    INTAKE_ISSUE_UPDATE_EXAMPLE,
    # Response Examples
    INTAKE_ISSUE_EXAMPLE,
    INVALID_REQUEST_RESPONSE,
    DELETED_RESPONSE,
)


class IntakeIssueListCreateAPIEndpoint(BaseAPIView):
    """Intake Work Item List and Create Endpoint"""

    serializer_class = IntakeIssueSerializer

    model = Intake
    permission_classes = [ProjectLitePermission]
    use_read_replica = True

    def get_queryset(self):
        intake = Intake.objects.filter(
            workspace__slug=self.kwargs.get("slug"),
            project_id=self.kwargs.get("project_id"),
        ).first()

        project = Project.objects.get(workspace__slug=self.kwargs.get("slug"), pk=self.kwargs.get("project_id"))

        if intake is None or not project.intake_view:
            return IntakeIssue.objects.none()

        queryset = (
            IntakeIssue.objects.filter(
                Q(snoozed_till__gte=timezone.now()) | Q(snoozed_till__isnull=True),
                workspace__slug=self.kwargs.get("slug"),
                project_id=self.kwargs.get("project_id"),
                intake_id=intake.id,
            )
            .select_related("issue", "workspace", "project")
            .order_by(self.kwargs.get("order_by", "-created_at"))
        )
        # Restricted guests only see the intake work items they submitted
        if is_restricted_guest(self.request.user.id, self.kwargs.get("project_id"), self.kwargs.get("slug")):
            queryset = queryset.filter(created_by=self.request.user)
        return queryset

    @intake_docs(
        operation_id="get_intake_work_items_list",
        summary="List intake work items",
        description="Retrieve all work items in the project's intake queue. Returns paginated results when listing all intake work items.",  # noqa: E501
        parameters=[
            WORKSPACE_SLUG_PARAMETER,
            PROJECT_ID_PARAMETER,
            CURSOR_PARAMETER,
            PER_PAGE_PARAMETER,
            FIELDS_PARAMETER,
            EXPAND_PARAMETER,
        ],
        responses={
            200: create_paginated_response(
                IntakeIssueSerializer,
                "PaginatedIntakeIssueResponse",
                "Paginated list of intake work items",
                "Paginated Intake Work Items",
            ),
        },
    )
    def get(self, request, slug, project_id):
        """List intake work items

        Retrieve all work items in the project's intake queue.
        Returns paginated results when listing all intake work items.
        """
        issue_queryset = self.get_queryset()
        return self.paginate(
            request=request,
            queryset=(issue_queryset),
            on_results=lambda intake_issues: IntakeIssueSerializer(
                intake_issues, many=True, fields=self.fields, expand=self.expand
            ).data,
        )

    @intake_docs(
        operation_id="create_intake_work_item",
        summary="Create intake work item",
        description="Submit a new work item to the project's intake queue for review and triage. Automatically creates the work item with default triage state and tracks activity.",  # noqa: E501
        parameters=[
            WORKSPACE_SLUG_PARAMETER,
            PROJECT_ID_PARAMETER,
        ],
        request=OpenApiRequest(
            request=IntakeIssueCreateSerializer,
            examples=[INTAKE_ISSUE_CREATE_EXAMPLE],
        ),
        responses={
            201: OpenApiResponse(
                description="Intake work item created",
                response=IntakeIssueSerializer,
                examples=[INTAKE_ISSUE_EXAMPLE],
            ),
            400: INVALID_REQUEST_RESPONSE,
        },
    )
    def post(self, request, slug, project_id):
        """Create intake work item

        Submit a new work item to the project's intake queue for review and triage.
        Automatically creates the work item with default triage state and tracks activity.
        """
        if not request.data.get("issue", {}).get("name", False):
            return Response({"error": "Name is required"}, status=status.HTTP_400_BAD_REQUEST)

        intake = Intake.objects.filter(workspace__slug=slug, project_id=project_id).first()

        project = Project.objects.get(workspace__slug=slug, pk=project_id)

        # Intake view. The condition was `intake is None and not project.intake_view`, which never
        # fired with the feature on, so the next line's `intake.id` raised -> 500 (APLANE-31).
        # Deliberately NOT `or`, which is what get_queryset uses: a project whose intake_view was
        # switched off while its intake row survived must keep working through this endpoint exactly
        # as it did -- test_api_intake_destroy_drops_the_pin covers precisely that project.
        if intake is None:
            return Response(
                {"error": "Intake is not enabled for this project enable it through the project's api"},
                status=status.HTTP_400_BAD_REQUEST,
            )

        # Check for valid priority
        if request.data.get("issue", {}).get("priority", "none") not in [
            "low",
            "medium",
            "high",
            "urgent",
            "none",
        ]:
            return Response({"error": "Invalid priority"}, status=status.HTTP_400_BAD_REQUEST)

        # get the triage state
        triage_state = State.triage_objects.filter(project_id=project_id, workspace__slug=slug).first()

        if not triage_state:
            triage_state = State.objects.create(
                name="Triage",
                group=StateGroup.TRIAGE.value,
                project_id=project_id,
                workspace_id=project.workspace_id,
                color="#4E5355",
                sequence=65000,
                default=False,
            )

        # create an issue
        issue_data = request.data.get("issue", {})
        # Accept both "description" and "description_json" keys for the description_json field
        description_json = issue_data.get("description") or issue_data.get("description_json") or {}
        # Sanitize description_html before saving to prevent stored XSS (GHSA-hh2r-3hwp-mvq3)
        raw_description_html = issue_data.get("description_html", "<p></p>")
        _, _, sanitized_description_html = validate_html_content(raw_description_html)
        safe_description_html = sanitized_description_html if sanitized_description_html is not None else "<p></p>"
        issue = Issue.objects.create(
            name=issue_data.get("name"),
            description_json=description_json,
            description_html=safe_description_html,
            priority=issue_data.get("priority", "none"),
            project_id=project_id,
            state_id=triage_state.id,
        )

        # create an intake issue
        intake_issue = IntakeIssue.objects.create(
            intake_id=intake.id,
            project_id=project_id,
            issue=issue,
            source=SourceType.IN_APP,
        )
        # Create an Issue Activity
        issue_activity.delay(
            type="issue.activity.created",
            requested_data=json.dumps(request.data, cls=DjangoJSONEncoder),
            actor_id=str(request.user.id),
            issue_id=str(issue.id),
            project_id=str(project_id),
            current_instance=None,
            epoch=int(timezone.now().timestamp()),
            intake=str(intake_issue.id),
        )

        issue_description_version_task.delay(
            updated_issue=None, issue_id=str(issue.id), user_id=request.user.id, is_creating=True
        )

        serializer = IntakeIssueSerializer(intake_issue)
        return Response(serializer.data, status=status.HTTP_201_CREATED)


class IntakeIssueDetailAPIEndpoint(BaseAPIView):
    """Intake Issue API Endpoint"""

    permission_classes = [ProjectLitePermission]

    serializer_class = IntakeIssueSerializer
    model = IntakeIssue
    use_read_replica = True

    filterset_fields = ["status"]

    def get_queryset(self):
        intake = Intake.objects.filter(
            workspace__slug=self.kwargs.get("slug"),
            project_id=self.kwargs.get("project_id"),
        ).first()

        project = Project.objects.get(workspace__slug=self.kwargs.get("slug"), pk=self.kwargs.get("project_id"))

        if intake is None or not project.intake_view:
            return IntakeIssue.objects.none()

        queryset = (
            IntakeIssue.objects.filter(
                Q(snoozed_till__gte=timezone.now()) | Q(snoozed_till__isnull=True),
                workspace__slug=self.kwargs.get("slug"),
                project_id=self.kwargs.get("project_id"),
                intake_id=intake.id,
            )
            .select_related("issue", "workspace", "project")
            .order_by(self.kwargs.get("order_by", "-created_at"))
        )
        # Restricted guests only see the intake work items they submitted
        if is_restricted_guest(self.request.user.id, self.kwargs.get("project_id"), self.kwargs.get("slug")):
            queryset = queryset.filter(created_by=self.request.user)
        return queryset

    @intake_docs(
        operation_id="retrieve_intake_work_item",
        summary="Retrieve intake work item",
        description="Retrieve details of a specific intake work item.",
        parameters=[
            WORKSPACE_SLUG_PARAMETER,
            PROJECT_ID_PARAMETER,
            ISSUE_ID_PARAMETER,
        ],
        responses={
            200: OpenApiResponse(
                description="Intake work item",
                response=IntakeIssueSerializer,
                examples=[INTAKE_ISSUE_EXAMPLE],
            ),
        },
    )
    def get(self, request, slug, project_id, issue_id):
        """Retrieve intake work item

        Retrieve details of a specific intake work item.
        """
        intake_issue_queryset = self.get_queryset().get(issue_id=issue_id)
        intake_issue_data = IntakeIssueSerializer(intake_issue_queryset, fields=self.fields, expand=self.expand).data
        return Response(intake_issue_data, status=status.HTTP_200_OK)

    @intake_docs(
        operation_id="update_intake_work_item",
        summary="Update intake work item",
        description="Modify an existing intake work item's properties or status for triage processing. Supports status changes like accept, reject, or mark as duplicate.",  # noqa: E501
        parameters=[
            WORKSPACE_SLUG_PARAMETER,
            PROJECT_ID_PARAMETER,
            ISSUE_ID_PARAMETER,
        ],
        request=OpenApiRequest(
            request=IntakeIssueUpdateSerializer,
            examples=[INTAKE_ISSUE_UPDATE_EXAMPLE],
        ),
        responses={
            200: OpenApiResponse(
                description="Intake work item updated",
                response=IntakeIssueSerializer,
                examples=[INTAKE_ISSUE_EXAMPLE],
            ),
            400: INVALID_REQUEST_RESPONSE,
        },
    )
    def patch(self, request, slug, project_id, issue_id):
        """Update intake work item

        Modify an existing intake work item's properties or status for triage processing.
        Supports status changes like accept, reject, or mark as duplicate.
        """
        intake = Intake.objects.filter(workspace__slug=slug, project_id=project_id).first()

        # Kept as a lookup rather than an assignment: `intake_view` is no longer read here
        # (see the guard below), but a project id that does not belong to this workspace must
        # still raise DoesNotExist -> 404 instead of falling through to the intake query.
        Project.objects.get(workspace__slug=slug, pk=project_id)

        # Intake view. The condition was `intake is None and not project.intake_view`, which never
        # fired with the feature on, so the next line's `intake.id` raised -> 500 (APLANE-31).
        # Deliberately NOT `or`, which is what get_queryset uses: a project whose intake_view was
        # switched off while its intake row survived must keep working through this endpoint exactly
        # as it did -- test_api_intake_destroy_drops_the_pin covers precisely that project.
        if intake is None:
            return Response(
                {"error": "Intake is not enabled for this project enable it through the project's api"},
                status=status.HTTP_400_BAD_REQUEST,
            )

        # Get the intake issue
        intake_issue = IntakeIssue.objects.get(
            issue_id=issue_id,
            workspace__slug=slug,
            project_id=project_id,
            intake_id=intake.id,
        )

        # Get the project member
        project_member = ProjectMember.objects.get(
            workspace__slug=slug,
            project_id=project_id,
            member=request.user,
            is_active=True,
        )

        # Only project members admins and created_by users can access this endpoint
        if project_member.role <= 5 and str(intake_issue.created_by_id) != str(request.user.id):
            return Response(
                {"error": "You cannot edit intake work items"},
                status=status.HTTP_400_BAD_REQUEST,
            )

        # Get issue data
        issue_data = request.data.pop("issue", False)
        issue_serializer = None
        intake_serializer = None

        # Validate issue data if provided
        if bool(issue_data):
            issue = Issue.objects.annotate(
                label_ids=Coalesce(
                    ArrayAgg(
                        "labels__id",
                        distinct=True,
                        filter=Q(~Q(labels__id__isnull=True) & Q(label_issue__deleted_at__isnull=True)),
                    ),
                    Value([], output_field=ArrayField(UUIDField())),
                ),
                assignee_ids=Coalesce(
                    ArrayAgg(
                        "assignees__id",
                        distinct=True,
                        filter=Q(
                            ~Q(assignees__id__isnull=True)
                            & Q(assignees__member_project__is_active=True)
                            & Q(issue_assignee__deleted_at__isnull=True)
                        ),
                    ),
                    Value([], output_field=ArrayField(UUIDField())),
                ),
            ).get(pk=issue_id, workspace__slug=slug, project_id=project_id)

            # Only allow guests to edit name and description
            if project_member.role <= 5:
                # Only what was sent: filling in the rest from `issue` would write an old text back.
                # The serializer takes no description_json.
                issue_data = {field: issue_data[field] for field in ("name", "description_html") if field in issue_data}

            issue_serializer = IssueSerializer(
                issue,
                data=issue_data,
                context={"project_id": project_id, "workspace_id": issue.workspace_id},
                partial=True,
            )

            if not issue_serializer.is_valid():
                return Response(issue_serializer.errors, status=status.HTTP_400_BAD_REQUEST)

        # Only project admins and members can edit intake issue attributes
        if project_member.role > 15:
            intake_serializer = IntakeIssueUpdateSerializer(intake_issue, data=request.data, partial=True)

            if not intake_serializer.is_valid():
                return Response(intake_serializer.errors, status=status.HTTP_400_BAD_REQUEST)

        # Both serializers are valid, now save them
        if issue_serializer:
            current_instance = json.dumps(IssueSerializer(issue).data, cls=DjangoJSONEncoder)
            # Log all the updates; read-only fields are ignored on save, so they are not reported either.
            requested_data = json.dumps(writable_data(issue_serializer, issue_data), cls=DjangoJSONEncoder)
            issue_activity.delay(
                type="issue.activity.updated",
                requested_data=requested_data,
                actor_id=str(request.user.id),
                issue_id=str(issue_id),
                project_id=str(project_id),
                current_instance=current_instance,
                epoch=int(timezone.now().timestamp()),
                intake=str(intake_issue.id),
            )
            issue_serializer.save()
            if "description_html" in issue_data:
                issue_description_version_task.delay(
                    updated_issue=current_instance, issue_id=str(issue_id), user_id=request.user.id
                )

        # Save intake issue (state transition happens in serializer's update method)
        if intake_serializer:
            current_instance = json.dumps(IntakeIssueSerializer(intake_issue).data, cls=DjangoJSONEncoder)
            intake_serializer.save()

            # create a activity for status change
            issue_activity.delay(
                type="intake.activity.created",
                requested_data=json.dumps(request.data, cls=DjangoJSONEncoder),
                actor_id=str(request.user.id),
                issue_id=str(issue_id),
                project_id=str(project_id),
                current_instance=current_instance,
                epoch=int(timezone.now().timestamp()),
                notification=False,
                origin=base_host(request=request, is_app=True),
                intake=str(intake_issue.id),
            )
            return Response(IntakeIssueSerializer(intake_issue).data, status=status.HTTP_200_OK)
        else:
            return Response(IntakeIssueSerializer(intake_issue).data, status=status.HTTP_200_OK)

    @intake_docs(
        operation_id="delete_intake_work_item",
        summary="Delete intake work item",
        description="Permanently remove an intake work item from the triage queue. Also deletes the underlying work item if it hasn't been accepted yet.",  # noqa: E501
        parameters=[
            WORKSPACE_SLUG_PARAMETER,
            PROJECT_ID_PARAMETER,
            ISSUE_ID_PARAMETER,
        ],
        responses={
            204: DELETED_RESPONSE,
        },
    )
    def delete(self, request, slug, project_id, issue_id):
        """Delete intake work item

        Permanently remove an intake work item from the triage queue.
        Also deletes the underlying work item if it hasn't been accepted yet.
        """
        intake = Intake.objects.filter(workspace__slug=slug, project_id=project_id).first()

        # Kept as a lookup rather than an assignment: `intake_view` is no longer read here
        # (see the guard below), but a project id that does not belong to this workspace must
        # still raise DoesNotExist -> 404 instead of falling through to the intake query.
        Project.objects.get(workspace__slug=slug, pk=project_id)

        # Intake view. The condition was `intake is None and not project.intake_view`, which never
        # fired with the feature on, so the next line's `intake.id` raised -> 500 (APLANE-31).
        # Deliberately NOT `or`, which is what get_queryset uses: a project whose intake_view was
        # switched off while its intake row survived must keep working through this endpoint exactly
        # as it did -- test_api_intake_destroy_drops_the_pin covers precisely that project.
        if intake is None:
            return Response(
                {"error": "Intake is not enabled for this project enable it through the project's api"},
                status=status.HTTP_400_BAD_REQUEST,
            )

        # Get the intake issue
        intake_issue = IntakeIssue.objects.get(
            issue_id=issue_id,
            workspace__slug=slug,
            project_id=project_id,
            intake_id=intake.id,
        )
        # Restricted guests only see the intake work items they submitted
        if intake_issue.created_by_id != request.user.id and is_restricted_guest(request.user.id, project_id, slug):
            raise IntakeIssue.DoesNotExist()

        # Only the work item's creator, a project admin or a workspace admin can delete it
        issue = Issue.objects.filter(workspace__slug=slug, project_id=project_id, pk=issue_id).first()
        if not (
            (issue is not None and issue.created_by_id == request.user.id)
            or ProjectMember.objects.filter(
                workspace__slug=slug,
                member=request.user,
                role=20,
                project_id=project_id,
                is_active=True,
            ).exists()
            or WorkspaceMember.objects.filter(
                workspace__slug=slug, member=request.user, role=20, is_active=True
            ).exists()
        ):
            return Response(
                {"error": "Only admin or creator can delete the work item"},
                status=status.HTTP_403_FORBIDDEN,
            )

        # Check the issue status
        if intake_issue.status in [-2, -1, 0, 2]:
            # Delete the issue also
            # `issue` comes from a .first() above and can be None: the work item is already
            # soft-deleted and only this intake row outlived it (celery's
            # soft_delete_related_objects has not reached it yet, or was lost, or failed on it
            # through all its retries, which it logs since APLANE-50). This used to fall through to None.delete() ->
            # AttributeError -> 500, leaving the orphan row undeletable until hard_delete reaped
            # the work item HARD_DELETE_AFTER_DAYS (60) later (APLANE-31); the permission check
            # above already treats None as possible.
            if issue is not None:
                issue.delete()
                # Its sidebar pins, and its sub-items' (APLANE-29)
                drop_work_item_favorites([issue_id], project_id)
                # Its recently-visited rows (APLANE-37)
                drop_work_item_recent_visits([issue_id], project_id, slug)
                # And the activity row, as the app's intake destroy and both work-item deletes do.
                # notification=False: the notification task resolves the issue through
                # `Issue.objects`, which is already None by now.
                issue_activity.delay(
                    type="issue.activity.deleted",
                    requested_data=json.dumps({"issue_id": str(issue_id)}),
                    actor_id=str(request.user.id),
                    issue_id=str(issue_id),
                    project_id=str(project_id),
                    current_instance={},
                    epoch=int(timezone.now().timestamp()),
                    notification=False,
                    origin=base_host(request=request, is_app=True),
                    subscriber=False,
                )
            else:
                # cascade=False deliberately: nothing is being deleted here, so nothing licenses
                # dropping a sub-item's pin -- the children may well still be alive, that cascade
                # being exactly what failed.
                drop_work_item_favorites([issue_id], project_id, cascade=False)

        intake_issue.delete()
        return Response(status=status.HTTP_204_NO_CONTENT)
