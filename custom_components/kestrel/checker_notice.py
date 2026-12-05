"""What Home Assistant tells you when a camera's alert checker changes what it does.

Kestrel's alert checker learns from your answers which alerts on a camera are false alarms, proves it on new alerts, and only then starts to hold them
back. The plugin announces each change as a `checker` event. The only thing Home Assistant does with it is a notification in its own list, one per camera
(the next one for a camera replaces the last, and clearing dismisses it): never a wildlife event, so no automation of yours can be triggered by it.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any

EVENT_TYPE = "checker"
SETTINGS_PATH = "Kestrel, then Settings, then the camera, then Alert checker"

# What a checker event id is stored under in the announced-ids memory (see announced.py), apart from visit ids.
CLAIM_PREFIX = "checker:"


@dataclass(frozen=True)
class CheckerNotice:
    """One notification to create, or (message None) to dismiss."""

    event_id: str
    notification_id: str
    title: str | None
    message: str | None


def _notice_data(event: Any) -> dict[str, Any] | None:
    if not isinstance(event, dict) or event.get("type") != EVENT_TYPE:
        return None
    data = event.get("data")
    return data if isinstance(data, dict) else None


def checker_event_id(event: Any) -> str | None:
    """The unique id the plugin gave the event: what makes announcing it once possible. None when it is not a usable checker event."""
    data = _notice_data(event)
    identifier = data.get("eventId") if data else None
    return identifier if isinstance(identifier, str) and identifier else None


def _whole(value: Any) -> int | None:
    return value if isinstance(value, int) and not isinstance(value, bool) and value >= 0 else None


def _activated(camera: str, data: dict[str, Any]) -> tuple[str, str]:
    passed = data.get("passed") if isinstance(data.get("passed"), dict) else {}
    real, false_alarms, dates, held = (_whole(passed.get(key)) for key in ("real", "notAnimal", "dates", "held"))
    proof = (
        f"It was tested on {dates} days of new alerts first: it let through all {real} real animals and held back {held} of {false_alarms} false alarms. "
        if None not in (real, false_alarms, dates, held)
        else "It was tested on new alerts first and let through every real animal. "
    )
    opening = (
        f"Kestrel learned more from your newer answers about {camera}, passed a fresh test, and replaced its earlier check. "
        if data.get("replaced") is True
        else f"Kestrel has learned from your answers which {camera} alerts are false alarms, and is now holding them back. "
    )
    return (
        f"Kestrel: alert checker is on for {camera}",
        f"{opening}{proof}Held alerts are not lost: they stay in Kestrel's check-up, where you can answer them. "
        f"If it ever holds back a real animal, it switches itself off. To turn it off yourself, open {SETTINGS_PATH}.",
    )


def _dropped_back(camera: str) -> tuple[str, str]:
    return (
        f"Kestrel: alert checker paused for {camera}",
        f"An alert the checker held back turned out to be a real animal, so it switched itself off and {camera}'s alerts are back to how they were. "
        "It keeps learning from your answers and only switches on again after passing a new test.",
    )


def checker_notice_from_event(event: Any) -> CheckerNotice | None:
    """The notification a plugin `checker` event calls for. None for anything else, or an event too incomplete to announce safely."""
    data = _notice_data(event)
    identifier = checker_event_id(event)
    camera = data.get("camera") if data else None
    camera_id = camera.get("id") if isinstance(camera, dict) else None
    if not data or identifier is None or not isinstance(camera_id, str) or not camera_id:
        return None
    name = camera.get("name") if isinstance(camera.get("name"), str) and camera.get("name") else camera_id
    notification_id = f"kestrel_checker_{camera_id}"
    kind = data.get("kind")
    if kind == "activated":
        title, message = _activated(name, data)
    elif kind == "dropped_back":
        title, message = _dropped_back(name)
    elif kind == "cleared":
        return CheckerNotice(identifier, notification_id, None, None)
    else:
        return None
    return CheckerNotice(identifier, notification_id, title, message)
