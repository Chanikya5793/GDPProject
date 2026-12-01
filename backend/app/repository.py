import hashlib
import secrets
from contextvars import ContextVar
from copy import deepcopy
from datetime import date, datetime, timedelta, timezone
from threading import RLock
from typing import Dict, List, Optional, Protocol, Set, Tuple

from google.cloud import firestore
from pydantic import TypeAdapter

from .crypto import EncryptedPayload, EnvelopeCipher
from .models import (
    ActionProposal,
    ChatResponse,
    Conversation,
    ConversationDetail,
    ConversationMessage,
    EntityType,
    PlannerContent,
    PlannerRecord,
    PlannerSettings,
    PlannerTag,
    PrivacySettings,
    ProposedRecord,
    RecordUpsertRequest,
    TaggedContent,
)

CONTENT_ADAPTER = TypeAdapter(PlannerContent)

# A thread is one encrypted document, and Firestore caps a document at a
# megabyte, so the oldest turns fall off rather than the write eventually
# failing. Well past what the prompt replays.
MAX_THREAD_MESSAGES = 60

# Bobby usage is counted per day and per kind, nothing more. A prompt is
# counted once per request_id and a proposal outcome once per proposal, so a
# retried request or a replayed confirmation does not inflate the numbers.
USAGE_METRICS = ("prompts", "confirmed", "rejected")
# How long a request id is remembered for de-duplication. Clients retry
# within seconds; a few days is far past any replay window.
USAGE_DEDUPE_DAYS = 3


def usage_key(metric: str, dedupe_key: str) -> str:
    """The stored stand-in for a request or proposal id: a hash, never the id."""
    return hashlib.sha256(f"{metric}:{dedupe_key}".encode()).hexdigest()[:40]


def thread_title(text: str) -> str:
    """A thread's name, taken from the first thing asked in it."""
    cleaned = " ".join(text.split())
    if len(cleaned) <= 60:
        return cleaned or "New conversation"
    return cleaned[:57].rstrip() + "…"


def _created_records(proposal: ActionProposal) -> List[ProposedRecord]:
    """Every record a confirmed create writes, one for all but a repeat.

    Proposals stored before repeats existed carry no series, so they fall back
    to the single record the preview was built around.
    """
    if proposal.series:
        return list(proposal.series)
    if not proposal.record_id or proposal.after is None:
        raise ValueError("Proposal has no record to create")
    return [ProposedRecord(record_id=proposal.record_id, content=proposal.after)]


def preserve_omitted_tags(content: PlannerContent, current: PlannerContent) -> PlannerContent:
    if (
        isinstance(content, TaggedContent)
        and isinstance(current, TaggedContent)
        and "tag_ids" not in content.model_fields_set
    ):
        return content.model_copy(update={"tag_ids": current.tag_ids})
    return content


def _upsert_hash(entity_type: EntityType, record_id: str, request: RecordUpsertRequest) -> str:
    """What an idempotency key stands for: the body *and* where it was sent.

    Hashing the body alone let a key be replayed against a different record
    with the same content and answer as if the second write had happened.
    """
    # Keeps cached retries from task and reminder clients predating tags on
    # the same digest while distinguishing a new request to clear all tags.
    old_format = entity_type in (EntityType.task, EntityType.reminder) and (
        "tag_ids" not in request.content.model_fields_set
    )
    body = request.model_dump_json(exclude={"content": {"tag_ids"}} if old_format else None)
    return hashlib.sha256(f"upsert:{entity_type.value}:{record_id}:{body}".encode()).hexdigest()


class RevisionConflict(RuntimeError):
    pass


class IdempotencyConflict(RuntimeError):
    pass


class NotFound(RuntimeError):
    pass


class ProposalStateError(RuntimeError):
    """The proposal is no longer pending: a reject or another confirm got there first."""


# Which device made the current request (the X-Planner-Client header). The
# change marker records it so a device can ignore the echo of its own write.
# Advisory only: it is not authenticated and never used for authorization.
current_client: ContextVar[str] = ContextVar("current_client", default="")
# Accounts whose records this request changed, filled in by _bump_sync so the
# API can send widget pushes once the write has committed. A list, not a
# value: endpoints run in a worker thread, and only a shared object's
# mutation is visible back in the middleware.
changed_accounts: ContextVar[Optional[List[str]]] = ContextVar("changed_accounts", default=None)
MAX_PUSH_TOKENS = 10


def _note_change(uid: str) -> None:
    changed = changed_accounts.get()
    if changed is not None and uid not in changed:
        changed.append(uid)


def _marker_fields(kinds: List[str], now: datetime) -> Dict[str, object]:
    return {
        "version": firestore.Increment(1), "updated_at": now, "by": current_client.get(),
        **{kind: firestore.Increment(1) for kind in kinds},
    }


class PlannerRepository(Protocol):
    def list_tags(self, uid: str) -> List[PlannerTag]: ...
    def save_tag(self, uid: str, tag: PlannerTag, import_only: bool = False) -> None: ...
    def delete_tag(self, uid: str, tag_id: str) -> None: ...
    def list_records(self, uid: str, entity_type: EntityType) -> List[PlannerRecord]: ...
    def get_record(self, uid: str, entity_type: EntityType, record_id: str) -> PlannerRecord: ...
    def upsert_record(
        self, uid: str, entity_type: EntityType, record_id: str, request: RecordUpsertRequest
    ) -> PlannerRecord: ...
    def delete_record(
        self, uid: str, entity_type: EntityType, record_id: str, expected_revision: int,
        idempotency_key: str,
    ) -> None: ...
    def get_sync_marker(self, uid: str) -> Dict[str, object]: ...
    def list_widget_push_tokens(self, uid: str) -> List[Tuple[str, str]]: ...
    def save_widget_push_token(self, uid: str, token: str, environment: str) -> None: ...
    def delete_widget_push_token(self, uid: str, token: str) -> None: ...
    def get_planner_settings(self, uid: str) -> PlannerSettings: ...
    def set_planner_settings(self, uid: str, settings: PlannerSettings) -> PlannerSettings: ...
    def get_privacy(self, uid: str) -> PrivacySettings: ...
    def set_privacy(self, uid: str, settings: PrivacySettings) -> PrivacySettings: ...
    def save_proposal(self, uid: str, proposal: ActionProposal) -> ActionProposal: ...
    def get_proposal(self, uid: str, proposal_id: str) -> ActionProposal: ...
    def update_proposal_status(self, uid: str, proposal_id: str, status: str) -> ActionProposal: ...
    def apply_proposal(
        self, uid: str, proposal: ActionProposal, idempotency_key: str
    ) -> ActionProposal: ...
    def get_chat_response(self, uid: str, request_id: str) -> Optional[ChatResponse]: ...
    def save_chat_response(
        self, uid: str, request_id: str, question: str, response: ChatResponse, expires_at: datetime
    ) -> None: ...
    def list_conversations(self, uid: str, limit: int = 50) -> List[Conversation]: ...
    def get_conversation(self, uid: str, conversation_id: str) -> ConversationDetail: ...
    def append_turn(
        self, uid: str, conversation_id: Optional[str],
        question: ConversationMessage, answer: ConversationMessage,
        retention_days: int = 30,
    ) -> ConversationDetail: ...
    def rename_conversation(self, uid: str, conversation_id: str, title: str) -> Conversation: ...
    def delete_conversation(self, uid: str, conversation_id: str) -> bool: ...
    def delete_conversations(self, uid: str) -> int: ...
    def delete_chats(self, uid: str) -> int: ...
    def record_usage(
        self, uid: str, day: date, metric: str, dedupe_key: str,
        timezone_name: Optional[str] = None,
    ) -> bool: ...
    def usage_timezone(self, uid: str) -> Optional[str]: ...
    def list_usage(self, uid: str, start: date, end: date) -> Dict[date, Dict[str, int]]: ...


class MemoryPlannerRepository:
    """Thread-safe contract adapter used by tests; never selected by production startup."""

    def __init__(self) -> None:
        self.tags: Dict[Tuple[str, str], Optional[PlannerTag]] = {}
        self.records: Dict[Tuple[str, EntityType, str], PlannerRecord] = {}
        self.idempotency: Dict[Tuple[str, str], Tuple[str, Optional[PlannerRecord]]] = {}
        self.privacy: Dict[str, PrivacySettings] = {}
        self.planner_settings: Dict[str, PlannerSettings] = {}
        self.proposals: Dict[Tuple[str, str], ActionProposal] = {}
        # question, response, created_at, expires_at
        self.chats: Dict[Tuple[str, str], Tuple[str, ChatResponse, datetime, datetime]] = {}
        self.conversations: Dict[Tuple[str, str], ConversationDetail] = {}
        self.sync_markers: Dict[str, Dict[str, object]] = {}
        self.push_tokens: Dict[str, Dict[str, str]] = {}
        self.usage: Dict[Tuple[str, date], Dict[str, int]] = {}
        self.usage_keys: Set[Tuple[str, str]] = set()
        self.usage_timezones: Dict[str, str] = {}
        self._lock = RLock()

    def record_usage(
        self, uid: str, day: date, metric: str, dedupe_key: str,
        timezone_name: Optional[str] = None,
    ) -> bool:
        if metric not in USAGE_METRICS:
            raise ValueError(f"Unknown usage metric: {metric}")
        with self._lock:
            if timezone_name:
                self.usage_timezones[uid] = timezone_name
            key = (uid, usage_key(metric, dedupe_key))
            if key in self.usage_keys:
                return False
            self.usage_keys.add(key)
            counts = self.usage.setdefault((uid, day), {})
            counts[metric] = counts.get(metric, 0) + 1
            return True

    def usage_timezone(self, uid: str) -> Optional[str]:
        return self.usage_timezones.get(uid)

    def list_usage(self, uid: str, start: date, end: date) -> Dict[date, Dict[str, int]]:
        with self._lock:
            return {
                day: dict(counts) for (owner, day), counts in self.usage.items()
                if owner == uid and start <= day <= end
            }

    def get_sync_marker(self, uid: str) -> Dict[str, object]:
        return deepcopy(self.sync_markers.get(uid, {"version": 0}))

    def list_widget_push_tokens(self, uid: str) -> List[Tuple[str, str]]:
        return sorted(self.push_tokens.get(uid, {}).items())

    def save_widget_push_token(self, uid: str, token: str, environment: str) -> None:
        with self._lock:
            tokens = self.push_tokens.setdefault(uid, {})
            tokens[token] = environment
            # Bounded, oldest first: a reinstall mints a new token every time.
            while len(tokens) > MAX_PUSH_TOKENS:
                tokens.pop(next(iter(tokens)))

    def delete_widget_push_token(self, uid: str, token: str) -> None:
        with self._lock:
            self.push_tokens.get(uid, {}).pop(token, None)

    def _bump_sync(self, uid: str, kind: EntityType) -> None:
        marker = self.sync_markers.setdefault(uid, {"version": 0})
        marker["version"] = int(marker["version"]) + 1
        marker[kind.value] = int(marker.get(kind.value, 0)) + 1
        marker["by"] = current_client.get()
        _note_change(uid)

    def list_tags(self, uid: str) -> List[PlannerTag]:
        with self._lock:
            return [deepcopy(tag) for (owner, _), tag in self.tags.items() if owner == uid and tag is not None]

    def save_tag(self, uid: str, tag: PlannerTag, import_only: bool = False) -> None:
        with self._lock:
            key = (uid, tag.id)
            if not import_only or key not in self.tags:
                self.tags[key] = deepcopy(tag)

    def delete_tag(self, uid: str, tag_id: str) -> None:
        with self._lock:
            self.tags[(uid, tag_id)] = None

    def list_records(self, uid: str, entity_type: EntityType) -> List[PlannerRecord]:
        return [
            deepcopy(value)
            for (record_uid, kind, _), value in self.records.items()
            if record_uid == uid and kind == entity_type
        ]

    def get_record(self, uid: str, entity_type: EntityType, record_id: str) -> PlannerRecord:
        value = self.records.get((uid, entity_type, record_id))
        if not value:
            raise NotFound(f"{entity_type.value} record not found")
        return deepcopy(value)

    def upsert_record(
        self, uid: str, entity_type: EntityType, record_id: str, request: RecordUpsertRequest
    ) -> PlannerRecord:
        with self._lock:
            if request.content.entity_type != entity_type:
                raise ValueError("Path entity type does not match content entity type")
            request_hash = _upsert_hash(entity_type, record_id, request)
            idem_key = (uid, request.idempotency_key)
            if idem_key in self.idempotency:
                prior_hash, prior_record = self.idempotency[idem_key]
                if prior_hash != request_hash:
                    raise IdempotencyConflict("Idempotency key was already used for another request")
                if prior_record is None:
                    raise IdempotencyConflict("Idempotency key belongs to a delete operation")
                return deepcopy(prior_record)
            key = (uid, entity_type, record_id)
            current = self.records.get(key)
            if current:
                if request.expected_revision != current.revision:
                    raise RevisionConflict("Record changed since it was read")
                revision = current.revision + 1
                created_at = current.created_at
            else:
                if request.expected_revision not in (None, 0):
                    raise RevisionConflict("Cannot create a record with a nonzero revision")
                revision = 1
                created_at = datetime.now(timezone.utc)
            now = datetime.now(timezone.utc)
            result = PlannerRecord(
                record_id=record_id,
                revision=revision,
                content=preserve_omitted_tags(request.content, current.content) if current else request.content,
                approved_for_ai=request.approved_for_ai,
                created_at=created_at,
                updated_at=now,
            )
            self.records[key] = result
            self.idempotency[idem_key] = (request_hash, result)
            self._bump_sync(uid, entity_type)
            return deepcopy(result)

    def delete_record(
        self, uid: str, entity_type: EntityType, record_id: str, expected_revision: int,
        idempotency_key: str,
    ) -> None:
        with self._lock:
            idem_key = (uid, idempotency_key)
            request_hash = hashlib.sha256(
                f"delete:{entity_type}:{record_id}:{expected_revision}".encode()
            ).hexdigest()
            if idem_key in self.idempotency:
                prior_hash, prior = self.idempotency[idem_key]
                if prior_hash != request_hash or prior is not None:
                    raise IdempotencyConflict("Idempotency key was already used for another request")
                return
            key = (uid, entity_type, record_id)
            current = self.records.get(key)
            if not current:
                raise NotFound("Record not found")
            if current.revision != expected_revision:
                raise RevisionConflict("Record changed since it was read")
            del self.records[key]
            self.idempotency[idem_key] = (request_hash, None)
            self._bump_sync(uid, entity_type)

    def get_planner_settings(self, uid: str) -> PlannerSettings:
        return deepcopy(self.planner_settings.get(uid, PlannerSettings()))

    def set_planner_settings(self, uid: str, settings: PlannerSettings) -> PlannerSettings:
        self.planner_settings[uid] = settings
        return deepcopy(settings)

    def get_privacy(self, uid: str) -> PrivacySettings:
        return deepcopy(self.privacy.get(uid, PrivacySettings()))

    def set_privacy(self, uid: str, settings: PrivacySettings) -> PrivacySettings:
        self.privacy[uid] = settings
        return deepcopy(settings)

    def save_proposal(self, uid: str, proposal: ActionProposal) -> ActionProposal:
        self.proposals[(uid, proposal.proposal_id)] = proposal
        return deepcopy(proposal)

    def get_proposal(self, uid: str, proposal_id: str) -> ActionProposal:
        proposal = self.proposals.get((uid, proposal_id))
        if not proposal:
            raise NotFound("Proposal not found")
        return deepcopy(proposal)

    def update_proposal_status(self, uid: str, proposal_id: str, status: str) -> ActionProposal:
        proposal = self.get_proposal(uid, proposal_id).model_copy(update={"status": status})
        self.proposals[(uid, proposal_id)] = proposal
        return deepcopy(proposal)

    def apply_proposal(
        self, uid: str, proposal: ActionProposal, idempotency_key: str
    ) -> ActionProposal:
        with self._lock:
            stored = self.proposals.get((uid, proposal.proposal_id))
            if not stored:
                raise NotFound("Proposal not found")
            if stored.status == "confirmed":
                return deepcopy(stored)
            if stored.status != "pending":
                raise ProposalStateError(f"Proposal is {stored.status}")
            if not proposal.record_id:
                raise ProposalStateError("Proposal has no target record")
            key = (uid, proposal.entity_type, proposal.record_id)
            current = self.records.get(key)
            tag = proposal.assigned_tag
            if (
                tag and (not proposal.create_tag or (uid, tag.id) in self.tags)
                and self.tags.get((uid, tag.id)) != tag
            ):
                raise RevisionConflict("Tag changed after the preview was created")
            if proposal.operation.value == "create":
                if current:
                    raise RevisionConflict("Target record already exists")
                for index, item in enumerate(_created_records(proposal)):
                    self.upsert_record(
                        uid, proposal.entity_type, item.record_id,
                        RecordUpsertRequest(
                            content=item.content, expected_revision=None,
                            # Visible to the assistant, like any other new record:
                            # the user asked it to create this one, so hiding it
                            # would leave the assistant blind to its own work a
                            # moment later.
                            idempotency_key=f"{idempotency_key}:{index}",
                            approved_for_ai=True,
                        ),
                    )
            elif proposal.operation.value == "delete":
                if not current or current.revision != proposal.base_revision:
                    raise RevisionConflict("Record changed after the preview was created")
                self.delete_record(
                    uid, proposal.entity_type, proposal.record_id,
                    proposal.base_revision or 0, idempotency_key,
                )
            else:
                if not current or current.revision != proposal.base_revision:
                    raise RevisionConflict("Record changed after the preview was created")
                assert proposal.after is not None
                self.upsert_record(
                    uid, proposal.entity_type, proposal.record_id,
                    RecordUpsertRequest(
                        content=proposal.after, expected_revision=proposal.base_revision,
                        idempotency_key=idempotency_key,
                        approved_for_ai=current.approved_for_ai,
                    ),
                )
            if tag and proposal.create_tag:
                self.tags[(uid, tag.id)] = deepcopy(tag)
            confirmed = stored.model_copy(update={"status": "confirmed"})
            self.proposals[(uid, proposal.proposal_id)] = confirmed
            return deepcopy(confirmed)

    def get_chat_response(self, uid: str, request_id: str) -> Optional[ChatResponse]:
        value = self.chats.get((uid, request_id))
        if not value:
            return None
        if value[3] <= datetime.now(timezone.utc):
            del self.chats[(uid, request_id)]
            return None
        return deepcopy(value[1])

    def list_conversations(self, uid: str, limit: int = 50) -> List[Conversation]:
        now = datetime.now(timezone.utc)
        for key in [
            key for key, detail in self.conversations.items()
            if key[0] == uid and detail.expires_at <= now
        ]:
            del self.conversations[key]
        threads = [
            Conversation(**detail.model_dump(exclude={"messages"}))
            for (owner, _), detail in self.conversations.items() if owner == uid
        ]
        threads.sort(key=lambda thread: thread.updated_at, reverse=True)
        return threads[:limit]

    def get_conversation(self, uid: str, conversation_id: str) -> ConversationDetail:
        detail = self.conversations.get((uid, conversation_id))
        if not detail:
            raise NotFound("Conversation not found")
        return deepcopy(detail)

    def append_turn(
        self, uid: str, conversation_id: Optional[str],
        question: ConversationMessage, answer: ConversationMessage,
        retention_days: int = 30,
    ) -> ConversationDetail:
        now = datetime.now(timezone.utc)
        expires_at = now + timedelta(days=retention_days or 3650)
        existing = self.conversations.get((uid, conversation_id)) if conversation_id else None
        if existing is None:
            conversation_id = conversation_id or generated_record_id()
            existing = ConversationDetail(
                conversation_id=conversation_id, title=thread_title(question.text),
                created_at=now, updated_at=now, expires_at=expires_at,
                message_count=0, messages=[],
            )
        messages = [*existing.messages, question, answer][-MAX_THREAD_MESSAGES:]
        updated = existing.model_copy(update={
            "messages": messages, "message_count": len(messages),
            "updated_at": now, "expires_at": expires_at,
        })
        self.conversations[(uid, updated.conversation_id)] = updated
        return deepcopy(updated)

    def rename_conversation(self, uid: str, conversation_id: str, title: str) -> Conversation:
        detail = self.get_conversation(uid, conversation_id)
        renamed = detail.model_copy(update={"title": title})
        self.conversations[(uid, conversation_id)] = renamed
        return Conversation(**renamed.model_dump(exclude={"messages"}))

    def delete_conversation(self, uid: str, conversation_id: str) -> bool:
        return self.conversations.pop((uid, conversation_id), None) is not None

    def delete_conversations(self, uid: str) -> int:
        keys = [key for key in self.conversations if key[0] == uid]
        for key in keys:
            del self.conversations[key]
        return len(keys)

    def save_chat_response(
        self, uid: str, request_id: str, question: str, response: ChatResponse, expires_at: datetime
    ) -> None:
        self.chats[(uid, request_id)] = (
            question, deepcopy(response), datetime.now(timezone.utc), expires_at
        )

    def delete_chats(self, uid: str) -> int:
        keys = [key for key in self.chats if key[0] == uid]
        for key in keys:
            del self.chats[key]
        return len(keys)


class FirestorePlannerRepository:
    def __init__(self, client: firestore.Client, cipher: EnvelopeCipher):
        self.client = client
        self.cipher = cipher

    def _sync_ref(self, uid: str):
        return self.client.collection("users").document(uid).collection("meta").document("sync")

    def _bump_sync(self, txn, uid: str, kind: EntityType, now: datetime) -> None:
        # Content-free change marker: counters per kind and the writing device.
        # Clients may read this one document (firestore.rules), listen to it,
        # and refetch only the kinds that moved through the API. A blind
        # transform, so it adds no read to the transaction.
        txn.set(self._sync_ref(uid), _marker_fields([kind.value], now), merge=True)
        # Transactions may retry; noting the same account twice is harmless.
        _note_change(uid)

    def _devices(self, uid: str):
        return self.client.collection("users").document(uid).collection("widget_push")

    def list_widget_push_tokens(self, uid: str) -> List[Tuple[str, str]]:
        return [
            (data["token"], data.get("environment", "production"))
            for data in (snapshot.to_dict() for snapshot in self._devices(uid).stream())
            if data and data.get("token")
        ]

    def save_widget_push_token(self, uid: str, token: str, environment: str) -> None:
        devices = self._devices(uid)
        devices.document(hashlib.sha256(token.encode()).hexdigest()[:40]).set({
            "token": token, "environment": environment, "updated_at": datetime.now(timezone.utc),
        })
        stale = list(devices.order_by("updated_at", direction=firestore.Query.DESCENDING)
                     .offset(MAX_PUSH_TOKENS).stream())
        for snapshot in stale:
            snapshot.reference.delete()

    def delete_widget_push_token(self, uid: str, token: str) -> None:
        self._devices(uid).document(hashlib.sha256(token.encode()).hexdigest()[:40]).delete()

    def get_sync_marker(self, uid: str) -> Dict[str, object]:
        snapshot = self._sync_ref(uid).get()
        return (snapshot.to_dict() or {"version": 0}) if snapshot.exists else {"version": 0}

    def _tags(self, uid: str):
        return self.client.collection("users").document(uid).collection("tags")

    def list_tags(self, uid: str) -> List[PlannerTag]:
        tags = []
        for snapshot in self._tags(uid).stream():
            payload = snapshot.to_dict().get("encrypted_payload")
            if payload:
                content = self.cipher.decrypt(uid, "tag", snapshot.id, 1, EncryptedPayload.from_dict(payload))
                tags.append(PlannerTag.model_validate(content))
        return tags

    def save_tag(self, uid: str, tag: PlannerTag, import_only: bool = False) -> None:
        ref = self._tags(uid).document(tag.id)
        payload = self.cipher.encrypt(uid, "tag", tag.id, 1, tag.model_dump(mode="json"))

        @firestore.transactional
        def apply(txn):
            if not import_only or not ref.get(transaction=txn).exists:
                txn.set(ref, {"encrypted_payload": payload.to_dict()})

        apply(self.client.transaction())

    def delete_tag(self, uid: str, tag_id: str) -> None:
        # An older installation may still have this tag in its legacy cache.
        self._tags(uid).document(tag_id).set({"deleted": True})

    def _record_ref(self, uid: str, entity_type: EntityType, record_id: str):
        return self.client.collection("users").document(uid).collection("records").document(
            f"{entity_type.value}:{record_id}"
        )

    def _deserialize(self, uid: str, snapshot) -> PlannerRecord:
        data = snapshot.to_dict()
        content = self.cipher.decrypt(
            uid,
            data["entity_type"],
            data["record_id"],
            data["revision"],
            EncryptedPayload.from_dict(data["encrypted_payload"]),
        )
        return PlannerRecord(
            record_id=data["record_id"],
            revision=data["revision"],
            content=CONTENT_ADAPTER.validate_python(content),
            approved_for_ai=data.get("approved_for_ai", False),
            created_at=data["created_at"],
            updated_at=data["updated_at"],
        )

    def list_records(self, uid: str, entity_type: EntityType) -> List[PlannerRecord]:
        query = (
            self.client.collection("users").document(uid).collection("records")
            .where("entity_type", "==", entity_type.value)
        )
        return [self._deserialize(uid, snapshot) for snapshot in query.stream()]

    def get_record(self, uid: str, entity_type: EntityType, record_id: str) -> PlannerRecord:
        snapshot = self._record_ref(uid, entity_type, record_id).get()
        if not snapshot.exists:
            raise NotFound("Record not found")
        return self._deserialize(uid, snapshot)

    def upsert_record(
        self, uid: str, entity_type: EntityType, record_id: str, request: RecordUpsertRequest
    ) -> PlannerRecord:
        if request.content.entity_type != entity_type:
            raise ValueError("Path entity type does not match content entity type")
        transaction = self.client.transaction()
        ref = self._record_ref(uid, entity_type, record_id)
        idem_ref = self.client.collection("users").document(uid).collection("idempotency").document(
            request.idempotency_key
        )
        request_hash = _upsert_hash(entity_type, record_id, request)

        @firestore.transactional
        def apply(txn):
            idem = idem_ref.get(transaction=txn)
            if idem.exists:
                prior = idem.to_dict()
                if prior["request_hash"] != request_hash:
                    raise IdempotencyConflict("Idempotency key was already used")
                return None
            current = ref.get(transaction=txn)
            now = datetime.now(timezone.utc)
            if current.exists:
                data = current.to_dict()
                if request.expected_revision != data["revision"]:
                    raise RevisionConflict("Record changed since it was read")
                revision = data["revision"] + 1
                created_at = data["created_at"]
            else:
                if request.expected_revision not in (None, 0):
                    raise RevisionConflict("Cannot create with a nonzero revision")
                revision = 1
                created_at = now
            content = request.content
            if current.exists and isinstance(content, TaggedContent) and "tag_ids" not in content.model_fields_set:
                content = preserve_omitted_tags(content, self._deserialize(uid, current).content)
            encrypted = self.cipher.encrypt(
                uid, entity_type.value, record_id, revision, content.model_dump(mode="json")
            )
            txn.set(ref, {
                "uid": uid,
                "record_id": record_id,
                "entity_type": entity_type.value,
                "revision": revision,
                "approved_for_ai": request.approved_for_ai,
                "encrypted_payload": encrypted.to_dict(),
                "created_at": created_at,
                "updated_at": now,
            })
            txn.create(idem_ref, {
                "request_hash": request_hash,
                "operation": "upsert",
                "record_path": ref.path,
                "created_at": now,
            })
            self._bump_sync(txn, uid, entity_type, now)
            return None

        apply(transaction)
        snapshot = ref.get()
        if not snapshot.exists:
            # A replayed key whose record has since been deleted: the write it
            # stands for did happen, but there is nothing to hand back.
            raise NotFound("Record not found")
        return self._deserialize(uid, snapshot)

    def delete_record(
        self, uid: str, entity_type: EntityType, record_id: str, expected_revision: int,
        idempotency_key: str,
    ) -> None:
        transaction = self.client.transaction()
        ref = self._record_ref(uid, entity_type, record_id)
        idem_ref = self.client.collection("users").document(uid).collection("idempotency").document(
            idempotency_key
        )
        request_hash = hashlib.sha256(
            f"delete:{entity_type.value}:{record_id}:{expected_revision}".encode()
        ).hexdigest()

        @firestore.transactional
        def apply(txn):
            idem = idem_ref.get(transaction=txn)
            if idem.exists:
                if idem.to_dict()["request_hash"] != request_hash:
                    raise IdempotencyConflict("Idempotency key was already used")
                return
            current = ref.get(transaction=txn)
            if not current.exists:
                raise NotFound("Record not found")
            if current.to_dict()["revision"] != expected_revision:
                raise RevisionConflict("Record changed since it was read")
            txn.delete(ref)
            now = datetime.now(timezone.utc)
            txn.create(idem_ref, {
                "request_hash": request_hash,
                "operation": "delete",
                "created_at": now,
            })
            self._bump_sync(txn, uid, entity_type, now)

        apply(transaction)

    def get_planner_settings(self, uid: str) -> PlannerSettings:
        snapshot = self.client.collection("users").document(uid).collection("settings").document(
            "planner"
        ).get()
        return PlannerSettings.model_validate(snapshot.to_dict()) if snapshot.exists else PlannerSettings()

    def set_planner_settings(self, uid: str, settings: PlannerSettings) -> PlannerSettings:
        self.client.collection("users").document(uid).collection("settings").document(
            "planner"
        ).set(settings.model_dump(mode="json"))
        return settings

    def get_privacy(self, uid: str) -> PrivacySettings:
        snapshot = self.client.collection("users").document(uid).collection("settings").document(
            "ai_privacy"
        ).get()
        return PrivacySettings.model_validate(snapshot.to_dict()) if snapshot.exists else PrivacySettings()

    def set_privacy(self, uid: str, settings: PrivacySettings) -> PrivacySettings:
        self.client.collection("users").document(uid).collection("settings").document(
            "ai_privacy"
        ).set(settings.model_dump(mode="json"))
        return settings

    def save_proposal(self, uid: str, proposal: ActionProposal) -> ActionProposal:
        ref = self.client.collection("users").document(uid).collection("proposals").document(
            proposal.proposal_id
        )
        payload = self.cipher.encrypt(
            uid, "proposal", proposal.proposal_id, 1, proposal.model_dump(mode="json")
        )
        ref.create({
            "uid": uid,
            "proposal_id": proposal.proposal_id,
            "status": proposal.status,
            "encrypted_payload": payload.to_dict(),
            "created_at": proposal.created_at,
            "expires_at": proposal.expires_at,
        })
        return proposal

    def get_proposal(self, uid: str, proposal_id: str) -> ActionProposal:
        snapshot = self.client.collection("users").document(uid).collection("proposals").document(
            proposal_id
        ).get()
        if not snapshot.exists:
            raise NotFound("Proposal not found")
        data = snapshot.to_dict()
        payload = self.cipher.decrypt(
            uid, "proposal", proposal_id, 1, EncryptedPayload.from_dict(data["encrypted_payload"])
        )
        payload["status"] = data["status"]
        return ActionProposal.model_validate(payload)

    def update_proposal_status(self, uid: str, proposal_id: str, status: str) -> ActionProposal:
        ref = self.client.collection("users").document(uid).collection("proposals").document(
            proposal_id
        )
        snapshot = ref.get()
        if not snapshot.exists:
            raise NotFound("Proposal not found")
        ref.update({"status": status, "updated_at": firestore.SERVER_TIMESTAMP})
        return self.get_proposal(uid, proposal_id)

    def apply_proposal(
        self, uid: str, proposal: ActionProposal, idempotency_key: str
    ) -> ActionProposal:
        if not proposal.record_id:
            raise ProposalStateError("Proposal has no target record")
        proposal_ref = self.client.collection("users").document(uid).collection(
            "proposals"
        ).document(proposal.proposal_id)
        record_ref = self._record_ref(uid, proposal.entity_type, proposal.record_id)
        idem_ref = self.client.collection("users").document(uid).collection(
            "idempotency"
        ).document(idempotency_key)
        request_hash = hashlib.sha256(
            f"proposal:{proposal.proposal_id}:{proposal.base_revision}".encode()
        ).hexdigest()
        transaction = self.client.transaction()

        @firestore.transactional
        def apply(txn):
            stored_proposal = proposal_ref.get(transaction=txn)
            idem = idem_ref.get(transaction=txn)
            current = record_ref.get(transaction=txn)
            if not stored_proposal.exists:
                raise NotFound("Proposal not found")
            status = stored_proposal.to_dict()["status"]
            if idem.exists:
                if idem.to_dict()["request_hash"] != request_hash:
                    raise IdempotencyConflict("Idempotency key was already used")
                if status != "confirmed":
                    raise IdempotencyConflict("Proposal idempotency state is inconsistent")
                return
            if status != "pending":
                raise ProposalStateError(f"Proposal is {status}")

            tag = proposal.assigned_tag
            tag_ref = self._tags(uid).document(tag.id) if tag else None
            new_tag = False
            if tag and tag_ref:
                tag_snapshot = tag_ref.get(transaction=txn)
                new_tag = proposal.create_tag and not tag_snapshot.exists
                if not new_tag:
                    tag_data = (tag_snapshot.to_dict() or {}).get("encrypted_payload")
                    if not tag_data:
                        raise RevisionConflict("Tag changed after the preview was created")
                    existing_tag = self.cipher.decrypt(uid, "tag", tag.id, 1, EncryptedPayload.from_dict(tag_data))
                    if PlannerTag.model_validate(existing_tag) != tag:
                        raise RevisionConflict("Tag changed after the preview was created")

            now = datetime.now(timezone.utc)
            if proposal.operation.value == "create":
                if current.exists:
                    raise RevisionConflict("Target record already exists")
                assert proposal.after is not None
                revision = 1
                created_at = now
                # Visible to the assistant, like any other new record: the user
                # asked it to create this one, so hiding it would leave the
                # assistant blind to its own work a moment later.
                approved_for_ai = True
            elif proposal.operation.value == "delete":
                if not current.exists or current.to_dict()["revision"] != proposal.base_revision:
                    raise RevisionConflict("Record changed after the preview was created")
                txn.delete(record_ref)
                revision = 0
                created_at = now
                approved_for_ai = False
            else:
                if not current.exists or current.to_dict()["revision"] != proposal.base_revision:
                    raise RevisionConflict("Record changed after the preview was created")
                assert proposal.after is not None
                data = current.to_dict()
                revision = data["revision"] + 1
                created_at = data["created_at"]
                approved_for_ai = data.get("approved_for_ai", False)

            if proposal.operation.value == "create":
                # A repeat is one confirmation and many records, written in the
                # same transaction so a half-created series cannot survive.
                for item in _created_records(proposal):
                    encrypted = self.cipher.encrypt(
                        uid, proposal.entity_type.value, item.record_id, revision,
                        item.content.model_dump(mode="json"),
                    )
                    txn.set(self._record_ref(uid, proposal.entity_type, item.record_id), {
                        "uid": uid,
                        "record_id": item.record_id,
                        "entity_type": proposal.entity_type.value,
                        "revision": revision,
                        "approved_for_ai": approved_for_ai,
                        "encrypted_payload": encrypted.to_dict(),
                        "created_at": created_at,
                        "updated_at": now,
                    })
            elif proposal.operation.value != "delete":
                assert proposal.after is not None
                encrypted = self.cipher.encrypt(
                    uid, proposal.entity_type.value, proposal.record_id, revision,
                    proposal.after.model_dump(mode="json"),
                )
                txn.set(record_ref, {
                    "uid": uid,
                    "record_id": proposal.record_id,
                    "entity_type": proposal.entity_type.value,
                    "revision": revision,
                    "approved_for_ai": approved_for_ai,
                    "encrypted_payload": encrypted.to_dict(),
                    "created_at": created_at,
                    "updated_at": now,
                })
            if tag and tag_ref and new_tag:
                tag_payload = self.cipher.encrypt(uid, "tag", tag.id, 1, tag.model_dump(mode="json"))
                txn.create(tag_ref, {"encrypted_payload": tag_payload.to_dict()})
            txn.create(idem_ref, {
                "request_hash": request_hash,
                "operation": "proposal",
                "proposal_id": proposal.proposal_id,
                "created_at": now,
            })
            txn.update(proposal_ref, {"status": "confirmed", "updated_at": now})
            self._bump_sync(txn, uid, proposal.entity_type, now)

        apply(transaction)
        return self.get_proposal(uid, proposal.proposal_id)

    def _usage_days(self, uid: str):
        return self.client.collection("users").document(uid).collection("usage")

    def _usage_meta(self, uid: str):
        return self.client.collection("users").document(uid).collection("meta").document("usage")

    def record_usage(
        self, uid: str, day: date, metric: str, dedupe_key: str,
        timezone_name: Optional[str] = None,
    ) -> bool:
        if metric not in USAGE_METRICS:
            raise ValueError(f"Unknown usage metric: {metric}")
        now = datetime.now(timezone.utc)
        marker = self.client.collection("users").document(uid).collection(
            "usage_keys"
        ).document(usage_key(metric, dedupe_key))
        day_ref = self._usage_days(uid).document(day.isoformat())

        @firestore.transactional
        def apply(txn) -> bool:
            if marker.get(transaction=txn).exists:
                return False
            # expires_at lets a Firestore TTL policy prune old markers.
            txn.create(marker, {"expires_at": now + timedelta(days=USAGE_DEDUPE_DAYS)})
            txn.set(day_ref, {
                "date": day.isoformat(), metric: firestore.Increment(1), "updated_at": now,
            }, merge=True)
            return True

        counted = apply(self.client.transaction())
        if timezone_name:
            self._usage_meta(uid).set({"timezone": timezone_name, "updated_at": now}, merge=True)
        return counted

    def usage_timezone(self, uid: str) -> Optional[str]:
        snapshot = self._usage_meta(uid).get()
        return (snapshot.to_dict() or {}).get("timezone") if snapshot.exists else None

    def list_usage(self, uid: str, start: date, end: date) -> Dict[date, Dict[str, int]]:
        # One document per day, fetched by id: at most `days` reads and no index.
        refs = [
            self._usage_days(uid).document((start + timedelta(days=offset)).isoformat())
            for offset in range((end - start).days + 1)
        ]
        usage: Dict[date, Dict[str, int]] = {}
        for snapshot in self.client.get_all(refs):
            if snapshot.exists:
                data = snapshot.to_dict() or {}
                usage[date.fromisoformat(snapshot.id)] = {
                    metric: int(data.get(metric, 0)) for metric in USAGE_METRICS
                }
        return usage

    def get_chat_response(self, uid: str, request_id: str) -> Optional[ChatResponse]:
        ref = self.client.collection("users").document(uid).collection("chats").document(request_id)
        snapshot = ref.get()
        if not snapshot.exists:
            return None
        data = snapshot.to_dict()
        if data["expires_at"] <= datetime.now(timezone.utc):
            ref.delete()
            return None
        payload = self.cipher.decrypt(
            uid, "chat", request_id, 1, EncryptedPayload.from_dict(data["encrypted_payload"])
        )
        return ChatResponse.model_validate(payload["response"])

    def save_chat_response(
        self, uid: str, request_id: str, question: str, response: ChatResponse, expires_at: datetime
    ) -> None:
        payload = self.cipher.encrypt(
            uid, "chat", request_id, 1,
            {"question": question, "response": response.model_dump(mode="json")},
        )
        self.client.collection("users").document(uid).collection("chats").document(request_id).set({
            "uid": uid,
            "request_id": request_id,
            "encrypted_payload": payload.to_dict(),
            "created_at": firestore.SERVER_TIMESTAMP,
            "expires_at": expires_at,
        })

    def _chats(self, uid: str):
        return self.client.collection("users").document(uid).collection("chats")

    def _threads(self, uid: str):
        return self.client.collection("users").document(uid).collection("conversations")

    def _read_thread(self, uid: str, snapshot) -> ConversationDetail:
        data = snapshot.to_dict()
        payload = self.cipher.decrypt(
            uid, "conversation", data["conversation_id"], 1,
            EncryptedPayload.from_dict(data["encrypted_payload"]),
        )
        return ConversationDetail(
            conversation_id=data["conversation_id"], title=payload["title"],
            created_at=data["created_at"], updated_at=data["updated_at"],
            expires_at=data["expires_at"],
            message_count=len(payload["messages"]),
            messages=[ConversationMessage.model_validate(m) for m in payload["messages"]],
        )

    def list_conversations(self, uid: str, limit: int = 50) -> List[Conversation]:
        # Only the metadata is needed for a sidebar, but the title lives inside
        # the encrypted payload, so each row is decrypted. Bounded by `limit`.
        now = datetime.now(timezone.utc)
        snapshots = list(
            self._threads(uid)
            .order_by("updated_at", direction=firestore.Query.DESCENDING)
            .limit(limit).stream()
        )
        threads = []
        for snapshot in snapshots:
            # The TTL policy reclaims these within about a day of their date, so
            # the listing sweeps anything already past it rather than showing a
            # thread that is meant to be gone.
            if snapshot.to_dict()["expires_at"] <= now:
                snapshot.reference.delete()
                continue
            detail = self._read_thread(uid, snapshot)
            threads.append(Conversation(**detail.model_dump(exclude={"messages"})))
        return threads

    def get_conversation(self, uid: str, conversation_id: str) -> ConversationDetail:
        snapshot = self._threads(uid).document(conversation_id).get()
        if not snapshot.exists:
            raise NotFound("Conversation not found")
        return self._read_thread(uid, snapshot)

    def _thread_document(self, uid: str, detail: ConversationDetail) -> dict:
        payload = self.cipher.encrypt(
            uid, "conversation", detail.conversation_id, 1,
            {
                "title": detail.title,
                "messages": [m.model_dump(mode="json") for m in detail.messages],
            },
        )
        return {
            "uid": uid,
            "conversation_id": detail.conversation_id,
            "encrypted_payload": payload.to_dict(),
            "created_at": detail.created_at,
            "updated_at": detail.updated_at,
            # A real Firestore TTL field, so the retention period in Settings is
            # performed rather than merely displayed.
            "expires_at": detail.expires_at,
        }

    def append_turn(
        self, uid: str, conversation_id: Optional[str],
        question: ConversationMessage, answer: ConversationMessage,
        retention_days: int = 30,
    ) -> ConversationDetail:
        # A thread is one document, so two turns landing at once -- the same
        # question sent from a phone and a laptop, or a retry racing the
        # original -- each read N messages and each wrote N+2, and one
        # exchange was lost. Read and write inside one transaction so the
        # second writer sees the first.
        now = datetime.now(timezone.utc)
        expires_at = now + timedelta(days=retention_days or 3650)
        thread_id = conversation_id or generated_record_id()
        ref = self._threads(uid).document(thread_id)
        transaction = self.client.transaction()

        @firestore.transactional
        def apply(txn) -> ConversationDetail:
            snapshot = ref.get(transaction=txn)
            if snapshot.exists:
                existing = self._read_thread(uid, snapshot)
            else:
                existing = ConversationDetail(
                    conversation_id=thread_id, title=thread_title(question.text),
                    created_at=now, updated_at=now, expires_at=expires_at,
                    message_count=0, messages=[],
                )
            messages = [*existing.messages, question, answer][-MAX_THREAD_MESSAGES:]
            updated = existing.model_copy(update={
                "messages": messages, "message_count": len(messages),
                "updated_at": now, "expires_at": expires_at,
            })
            txn.set(ref, self._thread_document(uid, updated))
            return updated

        return apply(transaction)

    def rename_conversation(self, uid: str, conversation_id: str, title: str) -> Conversation:
        ref = self._threads(uid).document(conversation_id)
        transaction = self.client.transaction()

        @firestore.transactional
        def apply(txn) -> ConversationDetail:
            snapshot = ref.get(transaction=txn)
            if not snapshot.exists:
                raise NotFound("Conversation not found")
            renamed = self._read_thread(uid, snapshot).model_copy(update={"title": title})
            txn.set(ref, self._thread_document(uid, renamed))
            return renamed

        renamed = apply(transaction)
        return Conversation(**renamed.model_dump(exclude={"messages"}))

    def delete_conversation(self, uid: str, conversation_id: str) -> bool:
        reference = self._threads(uid).document(conversation_id)
        if not reference.get().exists:
            return False
        reference.delete()
        return True

    def delete_conversations(self, uid: str) -> int:
        documents = list(self._threads(uid).stream())
        batch = self.client.batch()
        for document in documents:
            batch.delete(document.reference)
        if documents:
            batch.commit()
        return len(documents)

    def delete_chats(self, uid: str) -> int:
        documents = list(
            self.client.collection("users").document(uid).collection("chats").stream()
        )
        batch = self.client.batch()
        for document in documents:
            batch.delete(document.reference)
        if documents:
            batch.commit()
        return len(documents)


def generated_record_id() -> str:
    return f"ai_{secrets.token_urlsafe(18).replace('-', '_')}"
