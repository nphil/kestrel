"""kestrel/review: the optional alert-review scope reaches the plugin as query parameters, media in the answer is signed, and a review
asked for without a scope is exactly the old request. Runs the real websocket_api.py with Home Assistant faked (see ha_stubs.py):

    python3 -m unittest discover -s tests -v
"""

from __future__ import annotations

import types
import unittest

from ha_stubs import SESSION, FakeSession, HomeAssistant, const_module, websocket_module

DOMAIN = const_module.DOMAIN


class FakeConnection:
    refresh_token_id = "token-1"

    def __init__(self) -> None:
        self.results: list[tuple[int, object]] = []
        self.errors: list[tuple[int, str, str]] = []

    def send_result(self, msg_id: int, result: object) -> None:
        self.results.append((msg_id, result))

    def send_error(self, msg_id: int, code: str, message: str) -> None:
        self.errors.append((msg_id, code, message))


class ReviewScopeTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self) -> None:
        SESSION["session"] = FakeSession()
        self.requests: list[tuple[str, str, object]] = []

        async def async_request(method: str, path: str, **kwargs: object) -> object:
            self.requests.append((method, path, kwargs.get("params")))
            return {"items": [{"id": "v1", "kind": "seen", "species": "Raccoon", "crop": "media/crop/v1.jpg", "snapshot": "media/snap/v1.jpg"}]}

        self.hass = HomeAssistant()
        self.hass.data[DOMAIN] = {"coordinator": types.SimpleNamespace(client=types.SimpleNamespace(async_request=async_request))}

    async def review(self, **msg: object) -> FakeConnection:
        connection = FakeConnection()
        await websocket_module.ws_review(self.hass, connection, {"id": 5, "type": "kestrel/review", **msg})
        return connection

    async def test_without_a_scope_the_request_is_the_old_one(self) -> None:
        connection = await self.review()
        self.assertEqual(self.requests, [("GET", "review", None)])
        self.assertEqual(connection.errors, [])

    async def test_scope_and_camera_are_relayed_as_query_params(self) -> None:
        await self.review(scope="camera_alerts", camera_id="88")
        await self.review(scope="camera_alerts")
        self.assertEqual(self.requests, [("GET", "review", {"scope": "camera_alerts", "camera_id": "88"}), ("GET", "review", {"scope": "camera_alerts"})])

    async def test_media_in_the_scoped_answer_is_signed_and_never_a_raw_path(self) -> None:
        connection = await self.review(scope="camera_alerts")
        item = connection.results[0][1]["items"][0]  # type: ignore[index]
        for key in ("crop", "snapshot"):
            self.assertTrue(item[key].startswith("/api/kestrel/media/"), item[key])
            self.assertIn("authSig=", item[key])


if __name__ == "__main__":
    unittest.main()
