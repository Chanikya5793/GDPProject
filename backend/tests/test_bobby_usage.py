from __future__ import annotations

from datetime import date, datetime, timedelta, timezone
from zoneinfo import ZoneInfo

from conftest import task_request

from app.ai import GeneratedAction, GeneratedAnswer
from app.models import EntityType, ProposalOperation


def enable_ai(client, auth, retain_chat=False):
    client.put("/v1/privacy", json={
        "ai_enabled": True, "indexed_entity_types": ["task"], "index_attachments": False,
        "retain_chat": retain_chat, "chat_retention_days": 7 if retain_chat else 0,
    }, headers=auth)


def ask(client, auth, request_id, message="What is due?", zone="UTC", stream=False):
    path = "/v1/bobby/chat/stream" if stream else "/v1/bobby/chat"
    return client.post(path, json={
        "message": message, "request_id": request_id, "timezone": zone,
    }, headers=auth)


def usage(client, auth, **params):
    response = client.get("/v1/bobby/usage", params=params, headers=auth)
    assert response.status_code == 200
    return response.json()


def test_counts_prompts_with_chat_retention_off(client, auth):
    enable_ai(client, auth, retain_chat=False)
    assert ask(client, auth, "usage-req-0001").status_code == 200
    assert ask(client, auth, "usage-req-0002", stream=True).status_code == 200

    body = usage(client, auth, days=7)
    assert body["totals"] == {"prompts": 2, "confirmed": 0, "rejected": 0}
    assert len(body["days"]) == 7
    assert body["days"][-1]["prompts"] == 2
    assert [row["prompts"] for row in body["days"][:-1]] == [0] * 6


def test_a_retried_request_counts_once(client, auth, services):
    enable_ai(client, auth, retain_chat=False)
    for _ in range(3):
        assert ask(client, auth, "usage-retry-0001").status_code == 200
    # Without retention nothing is replayed, so the model really was asked
    # three times, but it is one prompt from the student.
    assert len(services.test_generator.prompts) == 3
    assert usage(client, auth)["totals"]["prompts"] == 1


def test_confirmed_and_rejected_proposals_count_once(client, auth, services):
    enable_ai(client, auth)
    client.put("/v1/records/task/t1", json=task_request(approved=True), headers=auth)
    client.put("/v1/records/task/t2", json=task_request("Second", key="request-0002", approved=True),
               headers=auth)

    def propose(record_id, request_id):
        services.test_generator.response = GeneratedAnswer(
            answer="You can complete it.", citation_ids=[],
            action=GeneratedAction(
                operation=ProposalOperation.complete, entity_type=EntityType.task,
                record_id=record_id,
            ),
        )
        return ask(client, auth, request_id).json()["proposals"][0]["proposal_id"]

    first = propose("t1", "usage-prop-0001")
    body = {"idempotency_key": "confirm-0001", "expected_base_revision": 1}
    assert client.post(f"/v1/proposals/{first}/confirm", json=body, headers=auth).status_code == 200
    # A replayed confirmation returns the same result and is not a new change.
    assert client.post(f"/v1/proposals/{first}/confirm", json=body, headers=auth).status_code == 200

    second = propose("t2", "usage-prop-0002")
    assert client.post(f"/v1/proposals/{second}/reject", json={}, headers=auth).status_code == 200

    assert usage(client, auth)["totals"] == {"prompts": 2, "confirmed": 1, "rejected": 1}


def test_only_counts_are_stored(client, auth, services):
    enable_ai(client, auth)
    secret = "my private exam worry"
    assert ask(client, auth, "usage-private-0001", message=secret).status_code == 200
    stored = repr(services.repository.usage) + repr(services.repository.usage_keys)
    assert secret not in stored
    assert "usage-private-0001" not in stored


def test_usage_is_per_account(client, auth):
    enable_ai(client, auth)
    assert ask(client, auth, "usage-alice-0001").status_code == 200
    bob = {"Authorization": "Bearer uid:bob"}
    assert usage(client, bob)["totals"]["prompts"] == 0
    assert usage(client, auth)["totals"]["prompts"] == 1


def test_days_follow_the_students_zone(client, auth, services):
    enable_ai(client, auth)
    zone = "Pacific/Kiritimati"  # UTC+14: its date is usually ahead of UTC.
    assert ask(client, auth, "usage-zone-0001", zone=zone).status_code == 200
    local = datetime.now(ZoneInfo(zone)).date()
    # The zone is remembered, so a request without one still reads that day.
    body = usage(client, auth, days=2)
    assert body["timezone"] == zone
    assert body["days"][-1] == {"date": local.isoformat(), "prompts": 1, "confirmed": 0, "rejected": 0}


def test_unknown_zone_falls_back_and_days_are_bounded(client, auth):
    body = usage(client, auth, timezone="Not/AZone", days=1)
    assert body["timezone"] == "UTC"
    assert body["days"][0]["date"] == datetime.now(timezone.utc).date().isoformat()
    assert client.get("/v1/bobby/usage", params={"days": 91}, headers=auth).status_code == 422


def test_memory_repository_ignores_other_ranges(services):
    repo = services.repository
    today = date(2026, 11, 30)
    repo.record_usage("alice", today - timedelta(days=40), "prompts", "old")
    repo.record_usage("alice", today, "prompts", "new")
    assert list(repo.list_usage("alice", today - timedelta(days=29), today)) == [today]
