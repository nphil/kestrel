"""Long-poll coordinator for Kestrel events."""

from __future__ import annotations

import aiohttp
import asyncio
import logging
from collections.abc import Callable
from typing import Any

from homeassistant.components import persistent_notification
from homeassistant.config_entries import ConfigEntry
from homeassistant.core import HomeAssistant, callback
from homeassistant.helpers.aiohttp_client import async_get_clientsession
from homeassistant.helpers.dispatcher import async_dispatcher_send
from homeassistant.helpers.update_coordinator import DataUpdateCoordinator, UpdateFailed

from .announced import AnnouncedVisits, new_visit_from_event, visit_id
from .checker_notice import CLAIM_PREFIX, checker_event_id, checker_notice_from_event
from .client import KestrelApiError, KestrelClient
from .const import (
    BIRDNET_GO_INTERNAL_URL,
    CONF_POLL_TIMEOUT,
    DEFAULT_POLL_TIMEOUT,
    DOMAIN,
    KNOWN_CAMERA_SLUGS,
    SIGNAL_EVENTS,
)

_LOGGER = logging.getLogger(__name__)
CameraCallback = Callable[[list[dict[str, Any]]], None]


class KestrelCoordinator(DataUpdateCoordinator[dict[str, Any]]):
    """Keep camera status current and relay plugin event batches."""

    def __init__(
        self, hass: HomeAssistant, entry: ConfigEntry, client: KestrelClient
    ) -> None:
        super().__init__(
            hass,
            _LOGGER,
            name=DOMAIN,
            update_method=self._async_update_data,
            update_interval=None,
        )
        self.entry = entry
        self.client = client
        self.connected = False
        self._seq = 0
        self._generation = 0
        self.announced = AnnouncedVisits(hass, entry.entry_id)
        self._announcements_ready = False
        # True from the first failed attempt of an outage until the next good answer: the connection problem is
        # logged once (a warning) when it starts, and once more (info) when it is over, not on every retry.
        self._outage_logged = False
        self._camera_data: dict[str, dict[str, Any]] = {}
        self._camera_callbacks: set[CameraCallback] = set()
        self._poll_task: asyncio.Task[None] | None = None
        self._species_map_task: asyncio.Task[None] | None = None
        self._poll_timeout = int(entry.options.get(CONF_POLL_TIMEOUT, DEFAULT_POLL_TIMEOUT))

    async def _async_update_data(self) -> dict[str, Any]:
        """Verify the plugin at setup and seed known cameras."""
        try:
            cameras = await self.client.async_get_cameras()
        except KestrelApiError as err:
            self.connected = False
            raise UpdateFailed(str(err)) from err
        self.connected = True
        self._replace_cameras(cameras)
        return {"cameras": self._camera_list(), "events": [], "event_generation": 0}

    def async_start(self) -> None:
        """Start the long-poll task after entities and websocket handlers are ready.

        Both are BACKGROUND tasks: Home Assistant's startup waits for every ordinary task created while it
        sets integrations up, and the long poll never ends, so as an ordinary task it kept every start
        waiting for the whole 300 s bootstrap timeout ("Setup timed out for bootstrap"). `async_stop`
        cancels them on unload and on shutdown.
        """
        if self._poll_task is None:
            self._poll_task = self.hass.async_create_background_task(
                self._async_poll_events(), "kestrel event long poll"
            )
        if self._species_map_task is None:
            self._species_map_task = self.hass.async_create_background_task(
                self._async_load_species_map(), "kestrel birdnet species map"
            )

    async def _async_load_species_map(self) -> None:
        """Fetch BirdNET-Go's common<->scientific name map once, best-effort.

        Powers referenceImage/referenceImageInfoUrl signing for species with no
        own photo (see websocket_api._sign_media_paths). BirdNET-Go being
        unreachable, or not yet up, just means those fields stay absent until
        the next entry reload -- never load-bearing for anything else.
        """
        session = async_get_clientsession(self.hass)
        try:
            async with session.get(
                f"{BIRDNET_GO_INTERNAL_URL}/api/v2/species/all",
                timeout=aiohttp.ClientTimeout(total=30),
            ) as response:
                if response.status != 200:
                    return
                payload = await response.json(content_type=None)
        except (aiohttp.ClientError, TimeoutError, OSError, ValueError):
            return
        species = payload.get("species") if isinstance(payload, dict) else None
        if not isinstance(species, list):
            return
        mapping = {
            str(item["commonName"]).strip().lower(): str(item["scientificName"])
            for item in species
            if isinstance(item, dict) and item.get("commonName") and item.get("scientificName")
        }
        if mapping:
            self.hass.data.setdefault(DOMAIN, {})["birdnet_species_map"] = mapping

    async def async_stop(self) -> None:
        """Stop polling cleanly on unload and Home Assistant shutdown."""
        for attr in ("_poll_task", "_species_map_task"):
            task = getattr(self, attr)
            if task is None:
                continue
            task.cancel()
            try:
                await task
            except asyncio.CancelledError:
                pass
            setattr(self, attr, None)
        await self.announced.async_flush()

    @callback
    def async_register_camera_callback(self, add_cameras: CameraCallback) -> Callable[[], None]:
        """Register one platform's callback for current and newly watched cameras."""
        self._camera_callbacks.add(add_cameras)
        add_cameras(self._wildlife_cameras())

        @callback
        def _remove() -> None:
            self._camera_callbacks.discard(add_cameras)

        return _remove

    def _replace_cameras(self, cameras: list[dict[str, Any]]) -> None:
        self._camera_data = {
            str(camera["id"]): camera for camera in cameras if camera.get("id") is not None
        }

    def _camera_list(self) -> list[dict[str, Any]]:
        return list(self._camera_data.values())

    def _wildlife_cameras(self) -> list[dict[str, Any]]:
        return [
            camera
            for camera in self._camera_data.values()
            if camera.get("wildlife") is True or str(camera.get("id")) in KNOWN_CAMERA_SLUGS
        ]

    @callback
    def _async_notify_camera_callbacks(self) -> None:
        cameras = self._wildlife_cameras()
        for add_cameras in tuple(self._camera_callbacks):
            add_cameras(cameras)

    async def _async_prepare_announcements(self) -> None:
        """Load the announced-visit memory before any event can reach an entity.

        On the very first run there is no memory, yet the plugin still holds up to 500
        past events and hands them all over on the first request. Those visits were never
        announced by this code and must not be announced now: remember them as seen and
        carry on from the plugin's current position.
        """
        if not await self.announced.async_load():
            response = await self.client.async_request(
                "GET", "events", params={"after": 0, "timeout": 0}
            )
            if not isinstance(response, dict):
                raise KestrelApiError("Kestrel returned an invalid event response")
            try:
                self._seq = max(self._seq, int(response.get("seq", self._seq)))
            except (TypeError, ValueError) as err:
                raise KestrelApiError("Kestrel returned an invalid event sequence") from err
            events = response.get("events", [])
            if isinstance(events, list):
                self.announced.record(
                    [*_new_visit_ids(events), *(f"{CLAIM_PREFIX}{identifier}" for identifier in map(checker_event_id, events) if identifier)]
                )
            await self.announced.async_save()
        self._announcements_ready = True

    async def _async_poll_events(self) -> None:
        """Long-poll until HA unloads the integration; reconnect without losing events."""
        retry_delay = 1
        while True:
            try:
                if not self._announcements_ready:
                    await self._async_prepare_announcements()
                response = await self.client.async_request(
                    "GET",
                    "events",
                    params={"after": self._seq, "timeout": self._poll_timeout},
                    timeout=self._poll_timeout + 10,
                )
                if not isinstance(response, dict):
                    raise KestrelApiError("Kestrel returned an invalid event response")
                sequence = response.get("seq", self._seq)
                try:
                    next_seq = max(self._seq, int(sequence))
                except (TypeError, ValueError) as err:
                    raise KestrelApiError("Kestrel returned an invalid event sequence") from err
                was_connected = self.connected
                self._note_connection_restored()

                if response.get("resync"):
                    cameras = await self.client.async_get_cameras()
                    self._replace_cameras(cameras)
                    self._seq = next_seq
                    self.connected = True
                    retry_delay = 1
                    self._publish([], resync=True)
                    self._async_notify_camera_callbacks()
                    continue

                events = response.get("events", [])
                if not isinstance(events, list):
                    raise KestrelApiError("Kestrel returned an invalid event list")
                camera_changed = any(
                    isinstance(event, dict) and event.get("type") == "camera" for event in events
                )
                if camera_changed:
                    cameras = await self.client.async_get_cameras()
                    self._replace_cameras(cameras)
                    self._async_notify_camera_callbacks()

                self._seq = next_seq
                self.connected = True
                retry_delay = 1
                if events:
                    self._publish([event for event in events if isinstance(event, dict)])
                elif not was_connected:
                    self._publish([])
            except asyncio.CancelledError:
                raise
            except (KestrelApiError, asyncio.TimeoutError) as err:
                if self.connected:
                    self.connected = False
                    self._publish([])
                self._note_connection_failed(err)
                await asyncio.sleep(retry_delay)
                retry_delay = min(retry_delay * 2, 30)
            except Exception as err:  # Keep the diagnostic entity usable for unexpected plugin shapes.
                if self.connected:
                    self.connected = False
                    self._publish([])
                self._note_connection_failed(err, unexpected=True)
                await asyncio.sleep(retry_delay)
                retry_delay = min(retry_delay * 2, 30)

    def _note_connection_failed(self, err: Exception, *, unexpected: bool = False) -> None:
        """Log a failed attempt: loudly the first time in an outage, quietly while the retries go on."""
        if self._outage_logged:
            _LOGGER.debug("Kestrel event connection still down: %s", err, exc_info=unexpected)
            return
        self._outage_logged = True
        if unexpected:
            _LOGGER.error(
                "Unexpected Kestrel event polling error (retrying quietly until it is back)", exc_info=err
            )
        else:
            _LOGGER.warning("Kestrel event connection lost: %s (retrying quietly until it is back)", err)

    def _note_connection_restored(self) -> None:
        if self._outage_logged:
            self._outage_logged = False
            _LOGGER.info("Kestrel event connection restored")

    @callback
    def _publish(self, events: list[dict[str, Any]], *, resync: bool = False) -> None:
        self._generation += 1
        current = dict(self.data or {})
        current.update(
            cameras=self._camera_list(),
            events=events,
            event_generation=self._generation,
            resync=resync,
        )
        self.async_set_updated_data(current)
        if events:
            async_dispatcher_send(self.hass, SIGNAL_EVENTS, events)
            self._announce_checker_notices(events)

    def _announce_checker_notices(self, events: list[dict[str, Any]]) -> None:
        """Put each alert-checker change in Home Assistant's notification list once: the plugin replays events and an id can only be claimed once."""
        for event in events:
            notice = checker_notice_from_event(event)
            if notice is None or not self.announced.claim(f"{CLAIM_PREFIX}{notice.event_id}"):
                continue
            if notice.message is None:
                persistent_notification.async_dismiss(self.hass, notice.notification_id)
            else:
                persistent_notification.async_create(self.hass, notice.message, title=notice.title, notification_id=notice.notification_id)


def _new_visit_ids(events: list[Any]) -> list[str]:
    """Ids of the visits that `visit_new` events in this batch announce."""
    ids: list[str] = []
    for event in events:
        visit = new_visit_from_event(event) if isinstance(event, dict) else None
        identifier = visit_id(visit) if visit is not None else None
        if identifier is not None:
            ids.append(identifier)
    return ids
