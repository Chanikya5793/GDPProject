from __future__ import annotations

import contextlib
import hashlib
import json
import logging
import os
import re
from contextlib import asynccontextmanager
from datetime import date, datetime, timedelta, timezone
from typing import Annotated, Any, Dict, List, Literal, Optional, Union
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from fastapi import Depends, FastAPI, Header, HTTPException, Query, Request, Response
from fastapi.concurrency import run_in_threadpool
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse, StreamingResponse
from pydantic import BaseModel, ConfigDict, Field, ValidationError

from .ai import GenerationTimeout
from .auth import CurrentUser, Forbidden
from .config import get_settings
from .models import (
    ActionProposal,
    AiProviderInfo,
    BobbyUsage,
    BobbyUsageDay,
    BobbyUsageTotals,
    ChatRequest,
    ChatResponse,
    ChatTurn,
    ConfirmProposalRequest,
    Conversation,
    ConversationDetail,
    ConversationMessage,
    EntityType,
    IndexRequest,
    MigrationItem,
    MigrationRequest,
    MigrationResult,
    PlannerRecord,
    PlannerSettings,
    PlannerTag,
    PrivacySettings,
    ProposalOperation,
    ProposedChange,
    RecordCompleteRequest,
    RecordDeleteRequest,
    RecordId,
    RecordUpsertRequest,
    RejectedMigrationItem,
    RejectProposalRequest,
    RenameConversationRequest,
    TagFields,
)
from .proposals import InvalidProposal
from .rag import AgentStep
from .ratelimit import RateLimitExceeded
from .repository import (
    USAGE_METRICS,
    IdempotencyConflict,
    NotFound,
    ProposalStateError,
    RevisionConflict,
    changed_accounts,
    current_client,
)
from .runtime import Container, build_production_container
from .signup_policy import get_signup_policy


class McpRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    jsonrpc: str = Field(pattern=r"^2\.0$")
    id: Optional[Any] = None
    method: str
    params: Dict[str, Any] = Field(default_factory=dict)


# A streamed response is committed as HTTP 200 the moment the body starts, so
# anything that must surface as a status code has to be settled before then.
SSE_HEADERS = {
    "Cache-Control": "no-cache, no-transform",
    "Connection": "keep-alive",
    # Without this an intermediary is free to buffer the whole body and hand it
    # over at the end, which would deliver the wait it exists to remove.
    "X-Accel-Buffering": "no",
}


def sse_event(event: str, payload: Any) -> str:
    return f"event: {event}\ndata: {json.dumps(payload)}\n\n"


def local_today(timezone_name: str) -> date:
    """The student's calendar date, from the zone the client sent.

    Both clients send the device zone with every question and the request
    model validates it, but the answer used to be built on the server's own
    clock -- UTC on Cloud Run -- so from early evening in Missouri "today"
    was already tomorrow: work due today read as overdue and tomorrow's as
    due today. An unknown zone name falls back to UTC rather than failing
    the question over it.
    """
    try:
        return datetime.now(ZoneInfo(timezone_name)).date()
    except (ZoneInfoNotFoundError, ValueError):
        return datetime.now(timezone.utc).date()


def known_zone(timezone_name: Optional[str]) -> Optional[str]:
    """The zone name if it is a real IANA zone, else None."""
    if not timezone_name:
        return None
    try:
        ZoneInfo(timezone_name)
    except (ZoneInfoNotFoundError, ValueError):
        return None
    return timezone_name


def note_usage(
    services: Container, uid: str, metric: str, dedupe_key: str,
    timezone_name: Optional[str] = None,
) -> None:
    """Count one Bobby prompt or proposal outcome on the student's own day.

    Only the count is stored. It is independent of chat retention, and a
    failure here must never fail the question or confirmation it describes.
    Confirmations carry no zone, so they fall back to the zone the student
    last asked from.
    """
    try:
        zone = known_zone(timezone_name)
        day_zone = zone or services.repository.usage_timezone(uid) or "UTC"
        services.repository.record_usage(
            uid, local_today(day_zone), metric, dedupe_key, timezone_name=zone,
        )
    except Exception:  # pragma: no cover - logged, never raised
        logging.getLogger(__name__).warning("Could not record Bobby usage", exc_info=True)


def _rationale(action) -> str:
    """One line saying what a proposal is, for the card's heading.

    Deliberately mechanical. The card below it already renders every field that
    changes, and the assistant's own prose used to be pressed into this job --
    which meant it had to write prose even when the student had asked for a
    change and wanted nothing said.
    """
    verb = {
        "create": "Add", "update": "Change", "complete": "Complete",
        "reschedule": "Move", "delete": "Delete",
    }.get(action.operation.value, "Change")
    label = (action.title or "").strip()
    kind = action.entity_type.value
    return f"{verb} {kind}: {label}" if label else f"{verb} this {kind}"


def _same_title(a: str, b: str) -> bool:
    return " ".join(a.split()).casefold() == " ".join(b.split()).casefold()


def coerce_creates_of_existing_records(
    services: Container, uid: str, actions: list, referenced: set[str],
) -> list:
    """Turn a create that names an existing record into an update on it.

    The deterministic end of the duplicate-record bug. Everything upstream --
    the ids in the briefing, the instruction, the focus -- makes the right
    answer available; this is what makes the wrong one unreachable. A model
    that has been talking about "AI in the workplace" for five turns and then
    emits create with that exact title did not want a second note.

    Notes are coerced on a title match alone: two open notes with the same
    title are near-zero legitimate, and the preview shows before and after
    with a reject button, which is the escape if this is ever wrong. Tasks and
    reminders are held to more, because "Read chapter 4" next week is a new
    task: the existing record must be one the thread has cited, the create
    must not repeat, and its date must be absent or the same.
    """
    return [_coerced(services, uid, action, referenced) for action in actions]


def _coerced(services: Container, uid: str, action, referenced: set[str]):
    """One action, rewritten to an update if it is really one. See above."""
    if action.operation != ProposalOperation.create or not action.title:
        return action
    if action.entity_type not in (EntityType.note, EntityType.task, EntityType.reminder):
        return action

    candidates = [
        record for record in services.repository.list_records(uid, action.entity_type)
        if _same_title(record.content.title, action.title)
        and not getattr(record.content, "completed", False)
    ]
    if len(candidates) != 1:
        return action
    existing = candidates[0]

    if action.entity_type != EntityType.note:
        if existing.record_id not in referenced or action.repeat_frequency:
            return action
        wanted_day = (action.due_date or "")[:10]
        have_day = getattr(existing.content, "due_date", None) or getattr(existing.content, "date", None)
        if wanted_day and have_day and wanted_day != have_day.isoformat():
            return action

    return action.model_copy(update={
        "operation": ProposalOperation.update,
        "record_id": existing.record_id,
        # The title matched; carrying it would be a no-op field in the diff.
        "title": None,
    })


def build_chat_response(services: Container, uid: str, answer, citations, disclosure, generated):
    """Turn every change the model asked for into a preview to confirm.

    A request can be plural now: "push all my overdue work to Friday" is one
    proposal per task, each with its own before-and-after, so the student can
    accept some and reject others rather than being handed one bundle.
    """
    proposals: list[ActionProposal] = []
    refusals: list[str] = []
    pending_tags: dict[str, PlannerTag] = {}
    # A safety net for the model reaching for the wrong id. Records now carry
    # both, and the instructions say which is which, but an S-number in
    # record_id used to mean a duplicate got created instead of an edit -- and
    # the mapping to fix it is right here, so there is no reason to let that
    # happen rather than quietly doing what was obviously meant.
    by_citation = {citation.citation_id: citation.record_id for citation in citations}
    # Records the thread has been talking about. A create whose title matches
    # one of these is an edit that lost its id, not a new record.
    referenced = {citation.record_id for citation in citations}
    actions = coerce_creates_of_existing_records(
        services, uid, list(generated.all_actions()), referenced,
    )
    for action in actions:
        if action.record_id in by_citation:
            action = action.model_copy(update={"record_id": by_citation[action.record_id]})
        # The preview card carries a before-and-after of every field, so the
        # rationale only has to say what kind of change this is. It used to be
        # the whole answer, which is what forced the assistant to write prose
        # even when the card said it all.
        prepared = services.proposals.prepare(uid, action, _rationale(action), pending_tags=pending_tags)
        if prepared.proposal:
            proposals.append(prepared.proposal)
        else:
            # It described a change it could not express. Saying only that
            # something failed left the student guessing which change and what
            # was missing, so the reason travels with it.
            label = (action.title or action.record_id or action.entity_type.value).strip()
            refusals.append(f"{label} ({prepared.reason})" if prepared.reason else label)
    return ChatResponse(
        answer=answer, citations=citations, retrieval=disclosure,
        proposals=proposals, unavailable=refusals,
    )


def _legacy_field(raw: Any, name: str) -> Optional[Union[str, int]]:
    """What a rejected item called itself, if it was even a mapping."""
    value = raw.get(name) if isinstance(raw, dict) else None
    return value if isinstance(value, (str, int)) else None


def thread_history(services: Container, uid: str, body, privacy):
    """The turns to replay, from the thread when there is one.

    A named thread is the authority: the client no longer has to carry the
    transcript, and two devices looking at the same thread see the same one.
    Without a thread the client's own history still works, so an older build
    keeps functioning.
    """
    if body.conversation_id and privacy.retain_chat:
        try:
            detail = services.repository.get_conversation(uid, body.conversation_id)
        except NotFound:
            return list(body.history)
        return [
            ChatTurn(role=m.role, text=m.text, proposed=m.proposed) for m in detail.messages
        ][-20:]
    return list(body.history)


def proposed_changes(response: ChatResponse) -> List[ProposedChange]:
    """The records this reply put changes on, for the transcript.

    Carried on the assistant turn so a follow-up lands on the same record.
    The citation id is the handle the student sees in the chat, so it goes
    along when the reply cited the record.
    """
    by_record = {c.record_id: c.citation_id for c in response.citations}
    changes = []
    for proposal in response.proposals[:20]:
        content = proposal.after or proposal.before
        changes.append(ProposedChange(
            operation=proposal.operation, entity_type=proposal.entity_type,
            record_id=proposal.record_id, citation_id=by_record.get(proposal.record_id),
            title=getattr(content, "title", None),
        ))
    return changes


def thread_citations(services: Container, uid: str, body, privacy) -> list:
    """Every record the thread has already cited, with the number it was shown as.

    This is what lets a citation id keep working across turns. Each assistant
    turn is stored with its citations, record ids included, so the [S46] a
    student was shown last time can be looked up rather than re-minted as
    something else. All of the thread, not the twenty-turn replay slice: a
    number seen ten turns ago is still the number they will type.
    """
    if not (body.conversation_id and privacy.retain_chat):
        return []
    try:
        detail = services.repository.get_conversation(uid, body.conversation_id)
    except NotFound:
        return []
    seen = []
    for message in detail.messages:
        seen.extend(message.citations or [])
    return seen


def remember_turn(services: Container, uid: str, privacy, body, response) -> ChatResponse:
    """Store the exchange in its thread and tell the client which one.

    Opted out, nothing is written and the thread id the client sent is handed
    straight back, so a device-only conversation still threads locally.
    """
    if not privacy.retain_chat:
        return response.model_copy(update={"conversation_id": body.conversation_id})
    now = datetime.now(timezone.utc)
    detail = services.repository.append_turn(
        uid, body.conversation_id,
        ConversationMessage(role="user", text=body.message[:4000], created_at=now),
        ConversationMessage(
            role="assistant", text=response.answer[:4000],
            citations=response.citations[:40], proposed=proposed_changes(response),
            created_at=now,
        ),
        retention_days=privacy.chat_retention_days,
    )
    return response.model_copy(update={"conversation_id": detail.conversation_id})


# How long a reply stays replayable for its request id. This is not retention:
# the conversation is the history, and keeping a second full copy of every
# exchange for thirty days was storing the same words twice. All this has to
# outlive is a retry.
REPLAY_WINDOW = timedelta(hours=24)


def retain_chat_response(services: Container, uid: str, privacy, body, response) -> None:
    """Keep the answer replayable, so a retried request_id costs no generation."""
    if privacy.retain_chat:
        services.repository.save_chat_response(
            uid, body.request_id, body.message, response,
            datetime.now(timezone.utc) + REPLAY_WINDOW,
        )


def get_container(request: Request) -> Container:
    container = getattr(request.app.state, "container", None)
    if container is None:
        try:
            container = build_production_container(get_settings())
        except Exception as exc:
            raise HTTPException(
                status_code=503,
                detail="Planner cloud services are not configured or unavailable",
            ) from exc
        request.app.state.container = container
    return container


ContainerDep = Annotated[Container, Depends(get_container)]


logger = logging.getLogger(__name__)


class WidgetPushRegistration(BaseModel):
    model_config = ConfigDict(extra="forbid")
    token: str = Field(pattern=r"^[0-9A-Fa-f]{64,200}$")
    environment: Literal["production", "development"] = "production"


CLIENT_ID = re.compile(r"[A-Za-z0-9_-]{8,64}")


@asynccontextmanager
async def _prebuild_cloud_services(app: FastAPI):
    """Pay for the cloud clients while the platform is still starting the
    container, not on the first student's first request.

    The service scales to zero, so this work -- a Firestore client, a KMS
    client and two Secret Manager reads -- used to land on whoever asked
    first. Cloud Run grants a startup CPU boost until the container reports
    ready, which is exactly the window this now runs in.

    Failure is deliberately not fatal: the container is left unset, and
    get_container retries per request and answers 503 exactly as before.
    Refusing to start would turn a transient Secret Manager blip into a crash
    loop instead of a few failed requests.
    """
    if getattr(app.state, "container", None) is None:
        try:
            app.state.container = build_production_container(get_settings())
        except Exception:
            logger.warning("Could not pre-build cloud services at startup", exc_info=True)
    yield


def create_app(container: Container | None = None) -> FastAPI:
    app = FastAPI(
        title="Northwest Planner Bobby API",
        version="1.0.0",
        docs_url=None if os.getenv("PLANNER_ENVIRONMENT") == "production" else "/docs",
        redoc_url=None,
        lifespan=_prebuild_cloud_services,
    )
    app.state.container = container
    raw_origins = os.getenv("PLANNER_ALLOWED_ORIGINS", '["http://localhost:5173"]')
    try:
        origins = json.loads(raw_origins)
    except json.JSONDecodeError:
        origins = [origin.strip() for origin in raw_origins.split(",") if origin.strip()]
    app.add_middleware(
        CORSMiddleware,
        allow_origins=origins,
        allow_credentials=False,
        allow_methods=["GET", "POST", "PUT", "PATCH", "DELETE"],
        allow_headers=["Authorization", "Content-Type", "Mcp-Session-Id", "Idempotency-Key", "X-Planner-Client"],
        expose_headers=["Mcp-Session-Id", "Retry-After"],
    )

    @app.middleware("http")
    async def remember_client(request: Request, call_next):
        # Lets the change marker name the device that wrote, so that device
        # can skip the echo. Not trusted for anything else.
        client = request.headers.get("x-planner-client", "")
        token = current_client.set(client if CLIENT_ID.fullmatch(client) else "")
        changed: List[str] = []
        changes = changed_accounts.set(changed)
        try:
            response = await call_next(request)
        finally:
            current_client.reset(token)
            changed_accounts.reset(changes)
        # After the write committed, and inline rather than as a background
        # task: Cloud Run throttles CPU once a response is sent.
        services = getattr(request.app.state, "container", None)
        if changed and response.status_code < 400 and services and services.widget_push.enabled:
            for uid in changed:
                await run_in_threadpool(services.widget_push.notify, uid, services.repository)
        return response

    @app.exception_handler(RevisionConflict)
    async def revision_conflict(_request: Request, exc: RevisionConflict):
        return JSONResponse(status_code=409, content={"detail": str(exc), "code": "stale_revision"})

    @app.exception_handler(IdempotencyConflict)
    async def idempotency_conflict(_request: Request, exc: IdempotencyConflict):
        return JSONResponse(status_code=409, content={"detail": str(exc), "code": "idempotency_conflict"})

    @app.exception_handler(RateLimitExceeded)
    async def rate_limited(_request: Request, exc: RateLimitExceeded):
        return JSONResponse(
            status_code=429,
            content={"detail": str(exc), "code": "rate_limited"},
            headers={"Retry-After": str(exc.retry_after_seconds)},
        )

    @app.exception_handler(NotFound)
    async def not_found(_request: Request, exc: NotFound):
        return JSONResponse(status_code=404, content={"detail": str(exc), "code": "not_found"})

    @app.exception_handler(InvalidProposal)
    async def invalid_proposal(_request: Request, exc: InvalidProposal):
        return JSONResponse(status_code=409, content={"detail": str(exc), "code": "invalid_proposal"})

    @app.exception_handler(Forbidden)
    async def forbidden(_request: Request, exc: Forbidden):
        return JSONResponse(status_code=403, content={"detail": exc.detail, "code": exc.code})

    @app.exception_handler(ProposalStateError)
    async def proposal_state(_request: Request, exc: ProposalStateError):
        # Raised inside the confirm transaction when a reject or a second
        # confirm won the race. The same answer as the pre-check gives.
        return JSONResponse(status_code=409, content={"detail": str(exc), "code": "invalid_proposal"})

    @app.get("/v1/signup-policy")
    def signup_policy() -> Dict[str, Any]:
        # Public on purpose: the sign-up form needs it before anyone has a token,
        # and it discloses nothing beyond which domains may register. Advisory
        # only — the binding check runs on every authenticated request.
        policy = get_signup_policy()
        return {
            "enforce": policy.enforce,
            "allowed_domains": policy.allowed_domains,
            "message": policy.describe(),
        }

    @app.get("/healthz")
    def health(_services: ContainerDep) -> Dict[str, Any]:
        return {"status": "ok", "cloud_services_initialized": True}

    @app.get("/v1/tags", response_model=list[PlannerTag])
    def list_tags(user: CurrentUser, services: ContainerDep):
        return services.repository.list_tags(user.uid)

    @app.put("/v1/tags/{tag_id}", status_code=204)
    def save_tag(
        tag_id: RecordId, body: TagFields, user: CurrentUser, services: ContainerDep,
        import_only: bool = False,
    ):
        services.repository.save_tag(user.uid, PlannerTag(id=tag_id, **body.model_dump()), import_only)
        return Response(status_code=204)

    @app.delete("/v1/tags/{tag_id}", status_code=204)
    def delete_tag(tag_id: RecordId, user: CurrentUser, services: ContainerDep):
        services.repository.delete_tag(user.uid, tag_id)
        return Response(status_code=204)

    @app.get("/v1/records/{entity_type}", response_model=list[PlannerRecord])
    def list_records(entity_type: EntityType, user: CurrentUser, services: ContainerDep):
        return services.repository.list_records(user.uid, entity_type)

    @app.get("/v1/records/{entity_type}/{record_id}", response_model=PlannerRecord)
    def get_record(
        entity_type: EntityType, record_id: RecordId, user: CurrentUser, services: ContainerDep,
    ):
        return services.repository.get_record(user.uid, entity_type, record_id)

    @app.put("/v1/records/{entity_type}/{record_id}", response_model=PlannerRecord)
    def upsert_record(
        entity_type: EntityType, record_id: RecordId, body: RecordUpsertRequest,
        user: CurrentUser, services: ContainerDep,
    ):
        if body.content.entity_type != entity_type:
            raise HTTPException(
                status_code=422,
                detail=f"Path names a {entity_type.value} but the content is a "
                       f"{body.content.entity_type.value}",
            )
        return services.repository.upsert_record(user.uid, entity_type, record_id, body)

    @app.post("/v1/records/{entity_type}/{record_id}/complete", response_model=PlannerRecord)
    def complete_record(
        entity_type: EntityType, record_id: RecordId, body: RecordCompleteRequest,
        user: CurrentUser, services: ContainerDep,
    ):
        if entity_type not in (EntityType.task, EntityType.reminder):
            raise HTTPException(status_code=422, detail="Only tasks and reminders can be completed")
        current = services.repository.get_record(user.uid, entity_type, record_id)
        # Already done, from any device: the outcome asked for, and no write.
        if current.content.completed:
            return current
        if body.expected_revision is not None and body.expected_revision != current.revision:
            raise RevisionConflict("Record changed since it was read")
        saved = services.repository.upsert_record(user.uid, entity_type, record_id, RecordUpsertRequest(
            content=current.content.model_copy(update={"completed": True}),
            expected_revision=current.revision,
            idempotency_key=body.idempotency_key,
            approved_for_ai=current.approved_for_ai,
        ))
        # Apps re-index after their own writes; this caller cannot. Advisory:
        # privacy settings may refuse it, and the write already happened.
        if saved.approved_for_ai:
            try:
                services.indexing.index(user.uid, entity_type, record_id, saved.revision)
            except Exception:
                logger.info("complete: re-index skipped", exc_info=True)
        return saved

    @app.post("/v1/devices/widget-push", status_code=204)
    def register_widget_push(body: WidgetPushRegistration, user: CurrentUser, services: ContainerDep) -> Response:
        services.repository.save_widget_push_token(user.uid, body.token.lower(), body.environment)
        return Response(status_code=204)

    @app.delete("/v1/devices/widget-push/{token}", status_code=204)
    def remove_widget_push(token: str, user: CurrentUser, services: ContainerDep) -> Response:
        services.repository.delete_widget_push_token(user.uid, token.lower())
        return Response(status_code=204)

    @app.delete("/v1/records/{entity_type}/{record_id}", status_code=204)
    def delete_record(
        entity_type: EntityType, record_id: RecordId, body: RecordDeleteRequest,
        user: CurrentUser, services: ContainerDep,
    ) -> Response:
        services.repository.delete_record(
            user.uid, entity_type, record_id, body.expected_revision, body.idempotency_key
        )
        services.vector_store.delete_record(user.uid, entity_type, record_id)
        services.audit.record(user.uid, "deletion", metadata={"entity_type": entity_type.value})
        return Response(status_code=204)

    @app.post("/v1/migrations/local-storage", response_model=MigrationResult)
    def migrate_local_storage(body: MigrationRequest, user: CurrentUser, services: ContainerDep):
        imported = 0
        skipped = 0
        record_ids = []
        rejected = []
        seen: Dict[str, int] = {}
        # The key pattern caps at 128 characters and migration_id alone may be
        # that long, so the per-item suffix hangs off a digest of it instead.
        migration_prefix = hashlib.sha256(body.migration_id.encode()).hexdigest()[:32]
        for raw in body.items:
            try:
                item = MigrationItem.model_validate(raw)
            except ValidationError as exc:
                # One bad record is reported and the rest still move. The
                # first error is enough to say what was wrong with it.
                first = exc.errors()[0]
                where = ".".join(str(part) for part in first["loc"] if part != "content")
                rejected.append(RejectedMigrationItem(
                    legacy_key=_legacy_field(raw, "legacy_key"),
                    legacy_id=_legacy_field(raw, "legacy_id"),
                    reason=f"{where}: {first['msg']}" if where else first["msg"],
                ))
                continue
            # The old planner handed out ids from Date.now() and seeded demo
            # rows by hand, so two records could share one. The second
            # occurrence gets its own stable id rather than being dropped as
            # "already imported".
            legacy = f"{item.legacy_key}:{item.legacy_id}"
            occurrence = seen.get(legacy, 0)
            seen[legacy] = occurrence + 1
            if occurrence:
                legacy = f"{legacy}#{occurrence}"
            digest = hashlib.sha256(legacy.encode()).hexdigest()[:24]
            record_id = f"legacy_{digest}"
            idem_suffix = hashlib.sha256(record_id.encode()).hexdigest()[:16]
            try:
                services.repository.get_record(user.uid, item.content.entity_type, record_id)
                existed = True
            except NotFound:
                existed = False
            if existed:
                record_ids.append(record_id)
                skipped += 1
                continue
            services.repository.upsert_record(
                user.uid, item.content.entity_type, record_id,
                RecordUpsertRequest(
                    content=item.content,
                    expected_revision=None,
                    idempotency_key=f"migration:{migration_prefix}:{idem_suffix}",
                    approved_for_ai=item.approved_for_ai,
                ),
            )
            record_ids.append(record_id)
            imported += 1
        return MigrationResult(
            migration_id=body.migration_id, imported=imported, skipped=skipped,
            record_ids=record_ids, rejected=rejected,
        )

    @app.get("/v1/ai-info", response_model=AiProviderInfo)
    def ai_info(_user: CurrentUser, services: ContainerDep):
        generator = services.bobby.generator
        return AiProviderInfo(
            provider=getattr(generator, "provider", "unknown"),
            model=getattr(generator, "model", "unknown"),
            trains_on_prompts=bool(getattr(generator, "trains_on_prompts", False)),
        )

    @app.get("/v1/planner-settings", response_model=PlannerSettings)
    def get_planner_settings(user: CurrentUser, services: ContainerDep):
        return services.repository.get_planner_settings(user.uid)

    @app.put("/v1/planner-settings", response_model=PlannerSettings)
    def set_planner_settings(
        body: PlannerSettings, user: CurrentUser, services: ContainerDep
    ):
        return services.repository.set_planner_settings(user.uid, body)

    @app.get("/v1/privacy", response_model=PrivacySettings)
    def get_privacy(user: CurrentUser, services: ContainerDep):
        return services.repository.get_privacy(user.uid)

    @app.put("/v1/privacy", response_model=PrivacySettings)
    def set_privacy(body: PrivacySettings, user: CurrentUser, services: ContainerDep):
        previous = services.repository.get_privacy(user.uid)
        if not body.ai_enabled:
            body = body.model_copy(update={
                "indexed_entity_types": [], "index_attachments": False,
                "retain_chat": False, "chat_retention_days": 0,
            })
        elif not previous.ai_enabled and not body.indexed_entity_types:
            # Turning Bobby off clears the types, so a client that sends
            # only the switch on would leave nothing indexed, silently. Installed
            # app builds still do; restore the defaults here for them.
            body = body.model_copy(update={
                "indexed_entity_types": PrivacySettings().indexed_entity_types,
            })
        result = services.repository.set_privacy(user.uid, body)
        if not body.ai_enabled:
            services.indexing.delete_user_index(user.uid)
        else:
            was_indexed = set(previous.indexed_entity_types) if previous.ai_enabled else set()
            for entity_type in was_indexed - set(body.indexed_entity_types):
                services.vector_store.delete_entity_type(user.uid, entity_type)
            # Attachment text changes every vector of every indexed type.
            if body.index_attachments != previous.index_attachments:
                to_index = set(body.indexed_entity_types)
            else:
                to_index = set(body.indexed_entity_types) - was_indexed
            # The settings are saved and a failure is audited; records still
            # index one by one as they are saved.
            if to_index:
                with contextlib.suppress(Exception):
                    services.indexing.backfill(user.uid, sorted(to_index, key=lambda kind: kind.value))
        if not body.retain_chat:
            services.repository.delete_chats(user.uid)
        services.audit.record(user.uid, "privacy_changed", metadata={
            "ai_enabled": body.ai_enabled, "attachment_indexing": body.index_attachments,
            "chat_retention_days": body.chat_retention_days if body.retain_chat else 0,
        })
        return result

    @app.post("/v1/index/{entity_type}/{record_id}", status_code=202)
    def index_record(
        entity_type: EntityType, record_id: RecordId, body: IndexRequest,
        user: CurrentUser, services: ContainerDep,
    ):
        try:
            services.indexing.index(user.uid, entity_type, record_id, body.expected_revision)
        except PermissionError as exc:
            raise Forbidden(str(exc), "ai_disabled") from exc
        except ValueError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc
        return {"status": "indexed", "record_id": record_id, "revision": body.expected_revision}

    @app.delete("/v1/index", status_code=200)
    def delete_index(user: CurrentUser, services: ContainerDep):
        return {"deleted": services.indexing.delete_user_index(user.uid)}

    @app.delete("/v1/index/{entity_type}/{record_id}", status_code=204)
    def delete_index_record(
        entity_type: EntityType, record_id: RecordId, user: CurrentUser, services: ContainerDep,
    ) -> Response:
        services.vector_store.delete_record(user.uid, entity_type, record_id)
        services.audit.record(user.uid, "deletion", metadata={
            "entity_type": entity_type.value, "index_only": True,
        })
        return Response(status_code=204)

    # The assistant was called Copilot before it was Bobby. Installed mobile
    # builds and cached web bundles still post to the old paths, so they stay
    # as hidden aliases of the same handlers until those clients age out.
    @app.post("/v1/bobby/chat", response_model=ChatResponse)
    @app.post(
        "/v1/copilot/chat", response_model=ChatResponse,
        include_in_schema=False, deprecated=True,
    )
    def chat(body: ChatRequest, user: CurrentUser, services: ContainerDep):
        privacy = services.repository.get_privacy(user.uid)
        if privacy.retain_chat:
            retained = services.repository.get_chat_response(user.uid, body.request_id)
            if retained:
                return retained
        try:
            services.rate_limiter.check(user.uid)
        except RateLimitExceeded as exc:
            services.audit.record(
                user.uid, "rate_limited", outcome="denied",
                metadata={
                    "endpoint": "bobby_chat",
                    "retry_after_seconds": exc.retry_after_seconds,
                },
            )
            raise
        try:
            answer, citations, disclosure, generated = services.bobby.answer(
                user.uid, body.message, today=local_today(body.timezone),
                history=thread_history(services, user.uid, body, privacy),
                focus=body.focus,
                prior_citations=thread_citations(services, user.uid, body, privacy),
            )
        except PermissionError as exc:
            raise Forbidden(str(exc), "ai_disabled") from exc
        except GenerationTimeout as exc:
            # Expected under load rather than a fault: say so and let them retry,
            # instead of a bare 500.
            raise HTTPException(
                status_code=504,
                detail="The assistant took too long to answer. Please try again.",
            ) from exc
        except (RevisionConflict, IdempotencyConflict, NotFound, RateLimitExceeded):
            raise
        except Exception as exc:
            # A provider outage, a safety-blocked reply, or a document the
            # model produced that does not parse. The streaming route already
            # reports these in-band as generation_failed; the blocking one
            # answered with a bare 500 and a stack trace in the log. The
            # detail is withheld on purpose: it can quote the prompt, and the
            # prompt carries the student's planner records.
            services.audit.record(user.uid, "failure", "failed", {
                "stage": "bobby_chat", "error_type": type(exc).__name__,
            })
            raise HTTPException(
                status_code=502,
                detail="The assistant could not answer that. Please try again.",
            ) from exc
        note_usage(services, user.uid, "prompts", body.request_id, body.timezone)
        response = build_chat_response(
            services, user.uid, answer, citations, disclosure, generated
        )
        response = remember_turn(services, user.uid, privacy, body, response)
        retain_chat_response(services, user.uid, privacy, body, response)
        return response

    @app.post("/v1/bobby/chat/stream")
    @app.post("/v1/copilot/chat/stream", include_in_schema=False, deprecated=True)
    def chat_stream(body: ChatRequest, user: CurrentUser, services: ContainerDep):
        """The same answer as /v1/bobby/chat, delivered as it is written.

        Emits `delta` events carrying answer text, `step` events whenever the
        assistant looks something up for itself, and one `final` event with the
        complete ChatResponse. The final event is authoritative: the citation
        guard can replace the answer after generation, so a client must render
        `final.answer` rather than the text it accumulated. A `step` also means
        any text delivered so far belonged to a round the assistant has moved
        past, so the client must clear what it has when one arrives.
        """
        privacy = services.repository.get_privacy(user.uid)
        if privacy.retain_chat:
            retained = services.repository.get_chat_response(user.uid, body.request_id)
            if retained:
                # Already answered. There is nothing left to stream, so send the
                # stored reply as the final event and close.
                return StreamingResponse(
                    iter([sse_event("final", retained.model_dump(mode="json"))]),
                    media_type="text/event-stream", headers=SSE_HEADERS,
                )
        try:
            services.rate_limiter.check(user.uid)
        except RateLimitExceeded as exc:
            services.audit.record(
                user.uid, "rate_limited", outcome="denied",
                metadata={
                    "endpoint": "bobby_chat_stream",
                    "retry_after_seconds": exc.retry_after_seconds,
                },
            )
            raise
        stream = services.bobby.answer_stream(
            user.uid, body.message, today=local_today(body.timezone),
            history=thread_history(services, user.uid, body, privacy),
            focus=body.focus,
            prior_citations=thread_citations(services, user.uid, body, privacy),
        )
        # Pull the first item here rather than inside the response body. Once a
        # streaming body starts the status line is already 200, so retrieval
        # being denied or the model timing out could only be reported in-band;
        # priming keeps them as real status codes.
        try:
            first = next(stream)
        except StopIteration as exc:
            raise HTTPException(status_code=500, detail="The assistant produced no answer.") from exc
        except PermissionError as exc:
            raise Forbidden(str(exc), "ai_disabled") from exc
        except GenerationTimeout as exc:
            raise HTTPException(
                status_code=504,
                detail="The assistant took too long to answer. Please try again.",
            ) from exc

        note_usage(services, user.uid, "prompts", body.request_id, body.timezone)

        def events():
            item = first
            while True:
                if isinstance(item, tuple):
                    answer, citations, disclosure, generated = item
                    # Building the previews and storing the turn can fail the
                    # same way generation can, and once the body has started
                    # a raised exception just drops the connection. The client
                    # is promised a terminal event either way.
                    try:
                        response = build_chat_response(
                            services, user.uid, answer, citations, disclosure, generated
                        )
                        response = remember_turn(services, user.uid, privacy, body, response)
                        retain_chat_response(services, user.uid, privacy, body, response)
                    except Exception:
                        yield sse_event("error", {
                            "code": "generation_failed",
                            "detail": "The assistant could not finish that answer.",
                        })
                        return
                    yield sse_event("final", response.model_dump(mode="json"))
                    return
                if isinstance(item, AgentStep):
                    yield sse_event("step", {"tool": item.tool, "label": item.label})
                else:
                    yield sse_event("delta", {"text": item})
                try:
                    item = next(stream)
                except StopIteration:
                    return
                except GenerationTimeout:
                    yield sse_event("error", {
                        "code": "timeout",
                        "detail": "The assistant took too long to answer. Please try again.",
                    })
                    return
                except Exception:
                    # The detail is withheld on purpose: it can quote the prompt,
                    # and the prompt carries the student's planner records.
                    yield sse_event("error", {
                        "code": "generation_failed",
                        "detail": "The assistant could not finish that answer.",
                    })
                    return

        return StreamingResponse(
            events(), media_type="text/event-stream", headers=SSE_HEADERS,
        )

    @app.get("/v1/bobby/usage", response_model=BobbyUsage)
    def bobby_usage(
        user: CurrentUser, services: ContainerDep,
        days: Annotated[int, Query(ge=1, le=90)] = 30,
        tz: Annotated[Optional[str], Query(alias="timezone", max_length=100)] = None,
    ):
        """Prompts and proposal outcomes per day, oldest first, zeros included."""
        zone = known_zone(tz) or services.repository.usage_timezone(user.uid) or "UTC"
        end = local_today(zone)
        start = end - timedelta(days=days - 1)
        counts = services.repository.list_usage(user.uid, start, end)
        rows = [
            BobbyUsageDay(date=day, **{
                metric: counts.get(day, {}).get(metric, 0) for metric in USAGE_METRICS
            })
            for day in (start + timedelta(days=offset) for offset in range(days))
        ]
        totals = BobbyUsageTotals(**{
            metric: sum(getattr(row, metric) for row in rows) for metric in USAGE_METRICS
        })
        return BobbyUsage(timezone=zone, days=rows, totals=totals)

    @app.get("/v1/conversations", response_model=list[Conversation])
    def list_conversations(
        user: CurrentUser, services: ContainerDep,
        limit: Annotated[int, Query(ge=1, le=200)] = 50,
    ):
        return services.repository.list_conversations(user.uid, limit)

    @app.get("/v1/conversations/{conversation_id}", response_model=ConversationDetail)
    def get_conversation(conversation_id: str, user: CurrentUser, services: ContainerDep):
        return services.repository.get_conversation(user.uid, conversation_id)

    @app.patch("/v1/conversations/{conversation_id}", response_model=Conversation)
    def rename_conversation(
        conversation_id: str, body: RenameConversationRequest,
        user: CurrentUser, services: ContainerDep,
    ):
        return services.repository.rename_conversation(user.uid, conversation_id, body.title)

    @app.delete("/v1/conversations/{conversation_id}", status_code=204)
    def delete_conversation(
        conversation_id: str, user: CurrentUser, services: ContainerDep,
    ) -> Response:
        if not services.repository.delete_conversation(user.uid, conversation_id):
            raise NotFound("Conversation not found")
        services.audit.record(user.uid, "deletion", metadata={"conversations": 1})
        return Response(status_code=204)

    @app.delete("/v1/conversations", status_code=200)
    def delete_conversations(user: CurrentUser, services: ContainerDep):
        deleted = services.repository.delete_conversations(user.uid)
        services.audit.record(user.uid, "deletion", metadata={"conversations": deleted})
        return {"deleted": deleted}

    @app.delete("/v1/chats", status_code=200)
    def delete_chats(user: CurrentUser, services: ContainerDep):
        deleted = services.repository.delete_chats(user.uid)
        services.audit.record(user.uid, "deletion", metadata={"chat_exchanges": deleted})
        return {"deleted": deleted}

    @app.post("/v1/proposals/{proposal_id}/confirm", response_model=ActionProposal)
    def confirm_proposal(
        proposal_id: str, body: ConfirmProposalRequest,
        user: CurrentUser, services: ContainerDep,
    ):
        confirmed = services.proposals.confirm(
            user.uid, proposal_id, body.idempotency_key, body.expected_base_revision
        )
        # DELETE /v1/records clears the record's vector; a delete confirmed
        # through the assistant deletes the same record and has to do the same,
        # or the orphaned embedding keeps taking a retrieval slot.
        if confirmed.operation == ProposalOperation.delete and confirmed.record_id:
            services.vector_store.delete_record(
                user.uid, confirmed.entity_type, confirmed.record_id
            )
        note_usage(services, user.uid, "confirmed", proposal_id)
        return confirmed

    @app.post("/v1/proposals/{proposal_id}/reject", response_model=ActionProposal)
    def reject_proposal(
        proposal_id: str, _body: RejectProposalRequest,
        user: CurrentUser, services: ContainerDep,
    ):
        rejected = services.proposals.reject(user.uid, proposal_id)
        note_usage(services, user.uid, "rejected", proposal_id)
        return rejected

    @app.post("/v1/proposals/{proposal_id}/cancel", response_model=ActionProposal)
    def cancel_proposal(proposal_id: str, user: CurrentUser, services: ContainerDep):
        return services.proposals.cancel(user.uid, proposal_id)

    @app.post("/mcp")
    def mcp(
        body: McpRequest, user: CurrentUser, services: ContainerDep,
        mcp_session_id: Annotated[Optional[str], Header(alias="Mcp-Session-Id")] = None,
    ):
        try:
            if body.method == "initialize":
                session_id = services.mcp_sessions.issue(user.uid)
                return JSONResponse(
                    content={"jsonrpc": "2.0", "id": body.id, "result": {
                        "protocolVersion": "2025-06-18",
                        "capabilities": {"tools": {"listChanged": False}},
                        "serverInfo": {"name": "northwest-planner", "version": "1.0.0"},
                    }}, headers={"Mcp-Session-Id": session_id},
                )
            if not mcp_session_id:
                raise PermissionError("Mcp-Session-Id is required after initialization")
            services.mcp_sessions.verify(mcp_session_id, user.uid)
            if body.method == "notifications/initialized":
                return Response(status_code=202)
            if body.method == "tools/list":
                result = {"tools": services.mcp_tools.TOOL_SCHEMAS}
            elif body.method == "tools/call":
                name = str(body.params.get("name", ""))
                arguments = body.params.get("arguments") or {}
                if not isinstance(arguments, dict):
                    raise ValueError("arguments must be an object")
                output = services.mcp_tools.call(user.uid, name, arguments)
                result = {"content": [{"type": "text", "text": json.dumps(output, default=str)}],
                          "isError": False}
            else:
                return JSONResponse(status_code=404, content={
                    "jsonrpc": "2.0", "id": body.id,
                    "error": {"code": -32601, "message": "Method not found"},
                })
            return {"jsonrpc": "2.0", "id": body.id, "result": result}
        except (PermissionError, KeyError, ValueError) as exc:
            services.audit.record(user.uid, "failure", "denied", {
                "stage": "mcp", "error_type": type(exc).__name__,
            })
            return JSONResponse(status_code=403, content={
                "jsonrpc": "2.0", "id": body.id,
                "error": {"code": -32001, "message": str(exc)},
            })

    return app


app = create_app()
