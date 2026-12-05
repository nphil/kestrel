"""What Home Assistant does with the plugin's alert-checker events: one notification per camera, said once, never a wildlife event.

Runs the real checker_notice.py, coordinator.py, event.py and websocket_api.py with Home Assistant stubbed out (see ha_stubs.py):

    python3 -m unittest discover -s tests -v
"""

from __future__ import annotations

import importlib
import types
import unittest

from ha_stubs import (
    BACK,
    DISK,
    DISMISSED,
    FRONT,
    NOTIFICATIONS,
    STORAGE_KEY,
    HomeAssistant,
    KestrelApiError,
    attach,
    const_module,
    event,
    event_module,
    new_coordinator,
    run_poll_loop,
    seen,
    websocket_module,
)

checker_notice = importlib.import_module("kestrel_pkg.checker_notice")
client_module = importlib.import_module("kestrel_pkg.client")
AT = 1_800_000_000_000
PASSED = {"real": 34, "notAnimal": 41, "dates": 12, "held": 19}


def checker_event(kind: str, camera: dict = FRONT, *, at: int = AT, **extra: object) -> dict:
    return {"type": "checker", "data": {"kind": kind, "eventId": f"{kind}:{camera['id']}:{at}", "camera": dict(camera), "at": at, **extra}}


class NoticeTextTests(unittest.TestCase):
    def test_turning_on_says_what_it_was_tested_on_where_the_held_alerts_are_and_how_to_turn_it_off(self) -> None:
        notice = checker_notice.checker_notice_from_event(checker_event("activated", passed=PASSED))
        self.assertEqual(notice.notification_id, "kestrel_checker_55")
        self.assertEqual(notice.title, "Kestrel: alert checker is on for Front Door Camera")
        for part in ("12 days", "all 34 real animals", "19 of 41 false alarms", "check-up", "switches itself off", "Settings, then the camera, then Alert checker"):
            self.assertIn(part, notice.message)

    def test_a_replacement_check_says_so_and_a_missing_tally_still_reads_properly(self) -> None:
        replaced = checker_notice.checker_notice_from_event(checker_event("activated", passed=PASSED, replaced=True))
        self.assertIn("replaced its earlier check", replaced.message)
        bare = checker_notice.checker_notice_from_event(checker_event("activated"))
        self.assertIn("let through every real animal", bare.message)
        self.assertNotIn("None", bare.message)
        odd = checker_notice.checker_notice_from_event(checker_event("activated", passed={"real": "x", "notAnimal": True, "dates": -1, "held": None}))
        self.assertNotIn("None", odd.message)
        self.assertIn("let through every real animal", odd.message)

    def test_dropping_back_says_a_real_animal_was_held_and_that_it_must_pass_a_new_test(self) -> None:
        notice = checker_notice.checker_notice_from_event(checker_event("dropped_back", BACK, reason="real_miss", visitId="v9"))
        self.assertEqual(notice.notification_id, "kestrel_checker_88")
        self.assertEqual(notice.title, "Kestrel: alert checker paused for Backyard Camera")
        for part in ("real animal", "switched itself off", "back to how they were", "new test"):
            self.assertIn(part, notice.message)

    def test_clearing_takes_the_notification_away_and_names_none(self) -> None:
        notice = checker_notice.checker_notice_from_event(checker_event("cleared"))
        self.assertEqual((notice.notification_id, notice.title, notice.message), ("kestrel_checker_55", None, None))

    def test_a_camera_without_a_name_is_called_by_its_id_and_anything_unusable_is_ignored(self) -> None:
        nameless = checker_event("activated", passed=PASSED)
        nameless["data"]["camera"] = {"id": "55"}
        self.assertIn("for 55", checker_notice.checker_notice_from_event(nameless).title)
        broken = [
            None, "x", {}, {"type": "visit_new", "data": {}}, {"type": "checker"}, {"type": "checker", "data": []},
            {"type": "checker", "data": {"kind": "activated", "camera": {"id": "55"}}},  # no event id: it could be announced twice
            {"type": "checker", "data": {"kind": "activated", "eventId": "e", "camera": {"name": "x"}}},
            {"type": "checker", "data": {"kind": "activated", "eventId": "e", "camera": "55"}},
            {"type": "checker", "data": {"kind": "something_new", "eventId": "e", "camera": {"id": "55"}}},
        ]
        for item in broken:
            self.assertIsNone(checker_notice.checker_notice_from_event(item), item)
        self.assertEqual(checker_notice.checker_event_id(checker_event("cleared")), "cleared:55:1800000000000")
        self.assertIsNone(checker_notice.checker_event_id({"type": "checker", "data": {"eventId": 5}}))


class AnnouncementTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self) -> None:
        DISK.clear()
        NOTIFICATIONS.clear()
        DISMISSED.clear()
        DISK[STORAGE_KEY] = {"ids": []}  # not a first run

    async def run_script(self, script: list) -> tuple[object, object, object]:
        coordinator = new_coordinator(script)
        front = event_module.KestrelAnimalEvent(coordinator, FRONT)
        heard = event_module.KestrelHeardAnimalEvent(coordinator)
        attach(coordinator, front, heard)
        await run_poll_loop(coordinator)
        return coordinator, front, heard

    async def test_each_camera_gets_one_notification_and_no_wildlife_event_fires(self) -> None:
        coordinator, front, heard = await self.run_script([
            {"seq": 1, "events": [checker_event("activated", FRONT, passed=PASSED), checker_event("activated", BACK, passed=PASSED), event("visit_new", seen("r1", "Raccoon"))]},
        ])
        self.assertEqual([entry["notification_id"] for entry in NOTIFICATIONS], ["kestrel_checker_55", "kestrel_checker_88"])
        self.assertIn("Front Door Camera", NOTIFICATIONS[0]["message"])
        self.assertEqual([attributes["visit_id"] for _, attributes in front.fired], ["r1"], "only the real sighting is an event")
        self.assertEqual(heard.fired, [])
        self.assertEqual(coordinator.data["events"][0]["type"], "checker", "dashboards still receive the event itself")

    async def test_the_same_event_replayed_is_not_announced_again_even_after_a_restart(self) -> None:
        batch = {"seq": 3, "events": [checker_event("activated", FRONT, passed=PASSED), checker_event("activated", FRONT, passed=PASSED)]}
        coordinator, _, _ = await self.run_script([batch])
        self.assertEqual(len(NOTIFICATIONS), 1, "twice in one batch, once announced")
        await coordinator.async_stop()
        await self.run_script([batch])  # Home Assistant restarted: new objects, same storage, the plugin replays its log
        self.assertEqual(len(NOTIFICATIONS), 1)
        self.assertEqual(DISMISSED, [])

    async def test_a_later_change_replaces_the_notification_and_clearing_dismisses_it(self) -> None:
        await self.run_script([
            {"seq": 1, "events": [checker_event("activated", FRONT, at=AT, passed=PASSED)]},
            {"seq": 2, "events": [checker_event("dropped_back", FRONT, at=AT + 1000, reason="real_miss")]},
            {"seq": 3, "events": [checker_event("cleared", FRONT, at=AT + 2000)]},
            {"seq": 4, "events": [checker_event("cleared", FRONT, at=AT + 2000)]},  # a replay of the same clearing
        ])
        self.assertEqual([(entry["notification_id"], entry["title"].split(" for ")[0]) for entry in NOTIFICATIONS], [
            ("kestrel_checker_55", "Kestrel: alert checker is on"), ("kestrel_checker_55", "Kestrel: alert checker paused")])
        self.assertEqual(DISMISSED, ["kestrel_checker_55"])

    async def test_what_the_plugin_already_held_on_the_first_run_is_adopted_not_announced(self) -> None:
        DISK.clear()
        backlog = [checker_event("activated", FRONT, at=AT, passed=PASSED), event("visit_new", seen("r1", "Raccoon"))]
        coordinator, front, _ = await self.run_script([
            {"seq": 40, "events": backlog},  # the one-off request for the plugin's current log
            {"seq": 41, "events": [checker_event("dropped_back", FRONT, at=AT + 5000, reason="real_miss"), checker_event("activated", FRONT, at=AT, passed=PASSED)]},
        ])
        self.assertEqual([entry["title"] for entry in NOTIFICATIONS], ["Kestrel: alert checker paused for Front Door Camera"])
        self.assertEqual(front.fired, [])
        self.assertIn(f"checker:activated:55:{AT}", DISK[STORAGE_KEY]["ids"])
        await coordinator.async_stop()


class RelayTests(unittest.IsolatedAsyncioTestCase):
    """The picture revision the dashboard looked at travels with the answer, and a refusal because the picture changed is told apart."""

    def setUp(self) -> None:
        self.hass = HomeAssistant()
        self.requests: list[tuple[str, str, object]] = []
        self.refuse: Exception | None = None

        async def async_request(method: str, path: str, **kwargs: object) -> object:
            self.requests.append((method, path, kwargs.get("json")))
            if self.refuse:
                raise self.refuse
            return {"id": "s1", "kind": "seen", "species": "Raccoon", "cropRevision": 2}

        self.hass.data[const_module.DOMAIN] = {"coordinator": types.SimpleNamespace(client=types.SimpleNamespace(async_request=async_request))}

    async def call(self, handler: object, msg: dict) -> types.SimpleNamespace:
        connection = types.SimpleNamespace(refresh_token_id="token-1", user=types.SimpleNamespace(is_admin=True), results=[], errors=[])
        connection.send_result = lambda msg_id, result=None: connection.results.append((msg_id, result))
        connection.send_error = lambda msg_id, code, message: connection.errors.append((msg_id, code, message))
        await handler(self.hass, connection, {"id": 7, **msg})
        return connection

    async def test_correct_and_confirm_carry_the_revision_and_say_nothing_extra_without_one(self) -> None:
        await self.call(websocket_module.ws_visit_correct, {"type": "kestrel/visit/correct", "visit_id": "s1", "species": "Raccoon", "crop_revision": 2})
        await self.call(websocket_module.ws_visit_correct, {"type": "kestrel/visit/correct", "visit_id": "s1", "species": "Raccoon"})
        await self.call(websocket_module.ws_visit_confirm, {"type": "kestrel/visit/confirm", "visit_id": "s1", "also_heard": True, "crop_revision": 0})
        await self.call(websocket_module.ws_visit_confirm, {"type": "kestrel/visit/confirm", "visit_id": "s1"})
        self.assertEqual(self.requests, [
            ("POST", "visits/s1/correct", {"species": "Raccoon", "cropRevision": 2}),
            ("POST", "visits/s1/correct", {"species": "Raccoon"}),
            ("POST", "visits/s1/confirm", {"also_heard": True, "cropRevision": 0}),
            ("POST", "visits/s1/confirm", None),
        ])

    async def test_a_refusal_because_the_picture_changed_arrives_as_a_conflict_and_other_failures_keep_their_codes(self) -> None:
        self.refuse = KestrelApiError("Kestrel returned HTTP 409", status=409)
        connection = await self.call(websocket_module.ws_visit_correct, {"type": "kestrel/visit/correct", "visit_id": "s1", "species": "Raccoon", "crop_revision": 1})
        self.assertEqual([code for _, code, _ in connection.errors], ["conflict"])
        for status, code in ((404, "not_found"), (401, "invalid_auth"), (500, "api_error"), (None, "api_error")):
            self.assertEqual(client_module.KestrelApiError("x", status=status).code, code)


if __name__ == "__main__":
    unittest.main()
