"""Built-in password login, administrator account management and throttling."""

from __future__ import annotations

import base64
import os
import shutil
import tempfile
import unittest
from pathlib import Path

from fastapi.testclient import TestClient
from sqlalchemy import create_engine, text
from sqlalchemy.engine import Engine

from cloud import auth, passwords
from cloud.app import create_app
from cloud.db import Base, make_session_factory, reset_schema
from cloud.objects import LocalObjectStore
from cloud.settings import Settings
from tests.cloud.support import (
    BASE_TIME,
    TEST_SECRET,
    TRUNCATE_SQL,
    FakeClock,
)

ADMIN_USERNAME = "root.admin"
ADMIN_PASSWORD = "admin-password-123"


class PasswordCase(unittest.TestCase):
    """Real PostgreSQL, built-in password provider, one seeded administrator."""

    maxDiff = None

    @classmethod
    def setUpClass(cls) -> None:
        url = os.environ.get("TEST_DATABASE_URL")
        if not url:
            raise RuntimeError("TEST_DATABASE_URL must point at cloud_test")
        cls.engine: Engine = create_engine(url, pool_pre_ping=True)
        reset_schema(cls.engine)
        Base.metadata.create_all(cls.engine)
        cls.settings = Settings(
            database_url=url,
            secret_key=TEST_SECRET,
            environment="test",
            auth_provider="password",
            admin_username=ADMIN_USERNAME,
            admin_password_hash=passwords.hash_password(ADMIN_PASSWORD),
            cookie_secure=False,
            session_ttl_s=43200,
        )
        cls.clock = FakeClock()
        cls.object_store_root = Path(tempfile.mkdtemp(prefix="password-objects-"))
        cls.object_store = LocalObjectStore(cls.object_store_root, min_free_bytes=0)
        cls.app = create_app(
            cls.settings,
            {
                "engine": cls.engine,
                "clock": cls.clock,
                "object_store": cls.object_store,
            },
        )
        cls.session_factory = cls.app.state.session_factory

    @classmethod
    def tearDownClass(cls) -> None:
        cls.engine.dispose()
        shutil.rmtree(cls.object_store_root, ignore_errors=True)

    def setUp(self) -> None:
        with self.engine.begin() as connection:
            connection.execute(text(TRUNCATE_SQL))
        self.clock.set(BASE_TIME)
        auth.ensure_seeded_admin(self.settings, self.session_factory, self.clock)
        self._csrf: dict[int, str] = {}
        self.anon = TestClient(self.app)
        self.admin = self.login(ADMIN_USERNAME, ADMIN_PASSWORD)

    def tearDown(self) -> None:
        for name in ("anon", "admin"):
            client = getattr(self, name, None)
            if client is not None:
                client.close()

    def login(
        self,
        username: str,
        password: str,
        *,
        client: TestClient | None = None,
        next_path: str | None = None,
    ) -> TestClient:
        if client is None:
            client = TestClient(self.app)
        body: dict[str, object] = {"username": username, "password": password}
        if next_path is not None:
            body["next"] = next_path
        response = client.post("/api/cloud/auth/password", json=body)
        if response.status_code != 200:
            raise AssertionError(f"password login failed: {response.status_code} {response.text}")
        self._csrf[id(client)] = response.json()["csrf_token"]
        return client

    def csrf(self, client: TestClient) -> dict[str, str]:
        return {"X-CSRF-Token": self._csrf[id(client)]}

    def create_member(self, username: str = "member.one") -> tuple[str, TestClient]:
        response = self.admin.post(
            "/api/cloud/admin/users",
            json={
                "username": username,
                "password": "member-password-123",
                "display_name": "Member One",
            },
            headers=self.csrf(self.admin),
        )
        self.assertEqual(response.status_code, 201, response.text)
        user_id = response.json()["id"]
        client = self.login(username, "member-password-123")
        return user_id, client

    # -- login ------------------------------------------------------------

    def test_password_login_returns_profile_and_session(self) -> None:
        response = self.anon.post(
            "/api/cloud/auth/password",
            json={"username": ADMIN_USERNAME.upper(), "password": ADMIN_PASSWORD},
        )
        self.assertEqual(response.status_code, 200, response.text)
        body = response.json()
        self.assertEqual(body["username"], ADMIN_USERNAME)
        self.assertEqual(body["role"], "admin")
        self.assertEqual(body["display_name"], "管理员")
        self.assertIn("csrf_token", body)

        session = self.anon.get("/api/cloud/auth/session")
        self.assertEqual(session.status_code, 200)
        self.assertEqual(session.json()["username"], ADMIN_USERNAME)
        self.assertEqual(session.json()["role"], "admin")

    def test_wrong_password_and_unknown_user_are_indistinguishable(self) -> None:
        wrong = self.anon.post(
            "/api/cloud/auth/password",
            json={"username": ADMIN_USERNAME, "password": "wrong-password-123"},
        )
        unknown = self.anon.post(
            "/api/cloud/auth/password",
            json={"username": "nobody.here", "password": "wrong-password-123"},
        )
        self.assertEqual(wrong.status_code, 401)
        self.assertEqual(unknown.status_code, 401)
        self.assertEqual(wrong.json()["error"], "login_failed")
        self.assertEqual(unknown.json()["error"], "login_failed")

    def test_login_next_path_must_stay_on_origin(self) -> None:
        response = self.anon.post(
            "/api/cloud/auth/password",
            json={
                "username": ADMIN_USERNAME,
                "password": ADMIN_PASSWORD,
                "next": "//evil.example/steal",
            },
        )
        self.assertEqual(response.status_code, 200)
        self.assertIsNone(response.json()["next"])

    def test_login_throttle_locks_after_repeated_failures(self) -> None:
        for _ in range(10):
            response = self.anon.post(
                "/api/cloud/auth/password",
                json={"username": ADMIN_USERNAME, "password": "wrong-password-123"},
            )
            self.assertEqual(response.status_code, 401)
        locked = self.anon.post(
            "/api/cloud/auth/password",
            json={"username": ADMIN_USERNAME, "password": ADMIN_PASSWORD},
        )
        self.assertEqual(locked.status_code, 429)
        self.assertEqual(locked.json()["error"], "rate_limited")
        self.assertGreaterEqual(int(locked.headers["Retry-After"]), 1)

    # -- administration ---------------------------------------------------

    def test_method_advertises_password_form(self) -> None:
        body = self.anon.get("/api/cloud/auth/method").json()
        self.assertEqual(body["provider"], "password")
        self.assertFalse(body["email_required"])
        self.assertTrue(body["password_required"])

    def test_admin_creates_member_and_member_cannot_manage_users(self) -> None:
        user_id, member = self.create_member()
        self.assertTrue(user_id)
        admin_list = self.admin.get("/api/cloud/admin/users")
        self.assertEqual(admin_list.status_code, 200)
        usernames = {item["username"] for item in admin_list.json()["items"]}
        self.assertEqual(usernames, {ADMIN_USERNAME, "member.one"})
        self.assertTrue(all("password_hash" not in item for item in admin_list.json()["items"]))

        forbidden = member.get("/api/cloud/admin/users")
        self.assertEqual(forbidden.status_code, 403)
        self.assertEqual(forbidden.json()["error"], "admin_required")

        duplicate = self.admin.post(
            "/api/cloud/admin/users",
            json={"username": "member.one", "password": "another-password-1"},
            headers=self.csrf(self.admin),
        )
        self.assertEqual(duplicate.status_code, 409)
        self.assertEqual(duplicate.json()["error"], "username_taken")

    def test_reset_password_revokes_old_sessions_and_password(self) -> None:
        user_id, member = self.create_member()
        reset = self.admin.post(
            f"/api/cloud/admin/users/{user_id}/password",
            json={"password": "new-member-password-2"},
            headers=self.csrf(self.admin),
        )
        self.assertEqual(reset.status_code, 200, reset.text)
        self.assertEqual(member.get("/api/cloud/auth/session").status_code, 401)

        old = TestClient(self.app)
        stale = old.post(
            "/api/cloud/auth/password",
            json={"username": "member.one", "password": "member-password-123"},
        )
        self.assertEqual(stale.status_code, 401)
        fresh = self.login("member.one", "new-member-password-2")
        self.assertEqual(fresh.get("/api/cloud/auth/session").status_code, 200)

    def test_disable_revokes_sessions_and_reenable_restores_login(self) -> None:
        user_id, member = self.create_member()
        disabled = self.admin.patch(
            f"/api/cloud/admin/users/{user_id}",
            json={"disabled": True},
            headers=self.csrf(self.admin),
        )
        self.assertEqual(disabled.status_code, 200, disabled.text)
        self.assertTrue(disabled.json()["disabled"])
        self.assertEqual(member.get("/api/cloud/auth/session").status_code, 401)

        blocked = self.anon.post(
            "/api/cloud/auth/password",
            json={"username": "member.one", "password": "member-password-123"},
        )
        self.assertEqual(blocked.status_code, 401)

        enabled = self.admin.patch(
            f"/api/cloud/admin/users/{user_id}",
            json={"disabled": False},
            headers=self.csrf(self.admin),
        )
        self.assertEqual(enabled.status_code, 200)
        self.login("member.one", "member-password-123")

    def test_admin_cannot_disable_self(self) -> None:
        session = self.admin.get("/api/cloud/auth/session").json()
        response = self.admin.patch(
            f"/api/cloud/admin/users/{session['user_id']}",
            json={"disabled": True},
            headers=self.csrf(self.admin),
        )
        self.assertEqual(response.status_code, 400)
        self.assertEqual(response.json()["error"], "cannot_disable_self")


class PasswordProductionSettingsCase(unittest.TestCase):
    def test_password_production_requires_admin_and_voiceprint_key(self) -> None:
        base = {
            "database_url": "postgresql+psycopg:///cloud_test",
            "secret_key": "s" * 40,
            "environment": "production",
            "auth_provider": "password",
            "public_base_url": "https://meeting.example",
            "voiceprint_key": base64.urlsafe_b64encode(b"v" * 32).decode(),
        }
        with self.assertRaises(RuntimeError):
            Settings(**base).validate_for_startup()
        Settings(
            **base,
            admin_username="root.admin",
            admin_password_hash=passwords.hash_password(ADMIN_PASSWORD),
        ).validate_for_startup()


if __name__ == "__main__":
    unittest.main()
