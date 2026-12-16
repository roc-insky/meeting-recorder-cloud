"""Deployment capabilities are explicit and safe to read anonymously."""

from __future__ import annotations

import unittest

from fastapi import APIRouter

from tests.cloud.support import CloudCase


class CapabilitiesCase(CloudCase):
    def test_default_deployment_advertises_no_live_transcription(self) -> None:
        response = self.anon.get("/api/cloud/capabilities")

        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json(), {"live_transcription": False})
        self.assertEqual(response.headers["cache-control"], "no-store")

    def test_development_deployment_can_advertise_live_transcription(self) -> None:
        client = self.app_client(extra_deps={"live_transcription": True})
        response = client.get("/api/cloud/capabilities")

        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json(), {"live_transcription": True})
        self.assertEqual(response.headers["cache-control"], "no-store")

    def test_mounted_live_service_advertises_its_path_and_state(self) -> None:
        class FakeLiveService:
            path = "/api/cloud/live"

            def status(self):
                return {"state": "ready", "error": None}

            def warm_up_async(self) -> None:
                return None

            @property
            def router(self) -> APIRouter:
                return APIRouter()

        client = self.app_client(extra_deps={"live_service": FakeLiveService()})
        response = client.get("/api/cloud/capabilities")

        self.assertEqual(response.status_code, 200)
        self.assertEqual(
            response.json(),
            {
                "live_transcription": True,
                "live_path": "/api/cloud/live",
                "live_state": "ready",
            },
        )
        self.assertEqual(response.headers["cache-control"], "no-store")


if __name__ == "__main__":
    unittest.main()
