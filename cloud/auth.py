"""Server-side sessions and the test-only identity provider (gate G1).

Security properties implemented here:

* the browser only ever sees an opaque random session token; the database key
  is its SHA-256, so a database leak alone cannot be replayed as a cookie;
* login is a two-step flow with a ``state`` value bound to the pending session
  row, an expiry, and single use (``consumed_at``), so callback replay fails;
* the session token is rotated on successful login;
* mutations require a CSRF token that is present as a non-HttpOnly cookie AND
  an ``X-CSRF-Token`` header AND stored on the session row; cross-origin
  requests are refused;
* login failures are generic (``login_failed``), never revealing whether an
  account exists.

The fake provider exists only so the stack is testable while G1 is unanswered.
``Settings.validate_for_startup()`` refuses it in production.
"""

from __future__ import annotations

import hashlib
import hmac
import json
import math
import secrets
from collections.abc import Mapping
from datetime import datetime, timedelta
from typing import Protocol
from uuid import uuid4
from urllib.parse import urlencode

from fastapi import APIRouter, Depends, Request
from fastapi.responses import JSONResponse, RedirectResponse, Response
from sqlalchemy import delete, select
from sqlalchemy.orm import Session

from cloud import limits, observability, passwords
from cloud.contracts import (
    AuthContext,
    ForbiddenError,
    InvalidRequestError,
    NotFoundError,
    PasswordLoginRequest,
    SessionView,
    UnauthorizedError,
    b64url_decode,
    b64url_encode,
    iso_utc,
)
from cloud.db import get_db
from cloud.schema import AuthSession, LoginThrottle, User
from cloud.settings import Settings

router = APIRouter(prefix="/api/cloud/auth", tags=["auth"])

_MAX_COOKIE_TOKEN_LENGTH = 512
_MAX_NEXT_PATH_LENGTH = 512
_LOGIN_NEXT_COOKIE_NAME = "cloud_login_next"
#: Password-login throttling: ten failures inside five minutes lock the IP
#: and username keys for five minutes. Counters live in PostgreSQL so a
#: process restart cannot reset them.
_LOGIN_WINDOW_S = 300
_LOGIN_MAX_FAILURES = 10
_LOGIN_LOCK_S = 300


# -- identity provider seam ------------------------------------------------


class IdentityError(Exception):
    """Raised when a provider callback cannot be trusted."""


class Identity:
    __slots__ = ("subject", "email")

    def __init__(self, subject: str, email: str) -> None:
        self.subject = subject
        self.email = email


class IdentityProvider(Protocol):
    def authorize_url(
        self, *, state: str, redirect_uri: str, login_hint: str | None
    ) -> str: ...

    def identity_from_callback(
        self, *, code: str, state: str, now: datetime
    ) -> Identity: ...


def _issue_identity_code(key: bytes, *, email: str, now: datetime) -> str:
    payload = json.dumps(
        {"email": email.strip().lower(), "issued_at": int(now.timestamp()), "nonce": secrets.token_urlsafe(12)},
        separators=(",", ":"),
        sort_keys=True,
    ).encode("utf-8")
    body = b64url_encode(payload)
    signature = b64url_encode(hmac.new(key, body.encode("ascii"), hashlib.sha256).digest())
    return f"{body}.{signature}"


def _read_identity_code(key: bytes, *, code: str, now: datetime) -> Identity:
    try:
        body, signature = code.split(".", 1)
        expected = b64url_encode(
            hmac.new(key, body.encode("ascii"), hashlib.sha256).digest()
        )
        if not secrets.compare_digest(signature, expected):
            raise IdentityError("bad signature")
        payload = json.loads(b64url_decode(body))
        email = str(payload["email"]).strip().lower()
        issued_at = int(payload["issued_at"])
    except (ValueError, KeyError, TypeError, json.JSONDecodeError) as exc:
        raise IdentityError("malformed code") from exc
    if not email or "@" not in email or len(email) > 320:
        raise IdentityError("invalid identity")
    if issued_at > int(now.timestamp()) + 60:
        raise IdentityError("code issued in the future")
    return Identity(subject=f"email:{email}", email=email)


class FakeIdentityProvider:
    """Test-only provider: self-issued HMAC-signed codes, no network, no OAuth.

    It deliberately has no password and no registration UI: the login hint is
    the identity. This is why production startup must refuse it.
    """

    def __init__(self, secret_key: str, authorize_path: str = "/api/cloud/auth/fake/authorize") -> None:
        self._key = secret_key.encode("utf-8")
        self._authorize_path = authorize_path

    def authorize_url(
        self, *, state: str, redirect_uri: str, login_hint: str | None
    ) -> str:
        query = {"state": state, "redirect_uri": redirect_uri}
        if login_hint:
            query["email"] = login_hint
        return f"{self._authorize_path}?{urlencode(query)}"

    def issue_code(self, *, email: str, now: datetime) -> str:
        return _issue_identity_code(self._key, email=email, now=now)

    def identity_from_callback(self, *, code: str, state: str, now: datetime) -> Identity:
        return _read_identity_code(self._key, code=code, now=now)


class ProxyIdentityProvider:
    """Single-identity provider for an authenticating reverse proxy.

    The proxy (nginx) validates an HTTP Basic credential and then overwrites
    two request headers on the authorize endpoint: the configured email and a
    shared secret. The provider only accepts the secret it was built with and
    always issues a code for the configured email, never for a caller-supplied
    one. Because the API listens on loopback and nginx overwrites both headers,
    a client cannot choose an identity by forging headers.
    """

    EMAIL_HEADER = "x-auth-request-email"
    SECRET_HEADER = "x-auth-request-secret"

    def __init__(
        self,
        secret: str,
        email: str,
        authorize_path: str = "/api/cloud/auth/proxy/authorize",
    ) -> None:
        self._key = secret.encode("utf-8")
        self._secret = secret
        self.email = email.strip().lower()
        self._authorize_path = authorize_path

    def authorize_url(
        self, *, state: str, redirect_uri: str, login_hint: str | None
    ) -> str:
        # No identity hint is forwarded: the proxy owns the identity.
        return f"{self._authorize_path}?{urlencode({'state': state, 'redirect_uri': redirect_uri})}"

    def trusted_email(self, headers: Mapping[str, str]) -> str | None:
        secret = headers.get(self.SECRET_HEADER)
        email = headers.get(self.EMAIL_HEADER)
        if not isinstance(secret, str) or not isinstance(email, str):
            return None
        if not secrets.compare_digest(secret, self._secret):
            return None
        if not secrets.compare_digest(email.strip().lower(), self.email):
            return None
        return self.email

    def issue_code(self, *, email: str, now: datetime) -> str:
        return _issue_identity_code(self._key, email=email, now=now)

    def identity_from_callback(self, *, code: str, state: str, now: datetime) -> Identity:
        return _read_identity_code(self._key, code=code, now=now)


class PasswordIdentityProvider:
    """Marker provider for the built-in username/password flow.

    Login does not use the OAuth pending-session round trip; POST
    /api/cloud/auth/password authenticates directly. This provider exists so
    startup still has one identity seam and the authorize endpoints can
    refuse to run in password mode.
    """

    def authorize_url(
        self, *, state: str, redirect_uri: str, login_hint: str | None
    ) -> str:
        return "/"

    def identity_from_callback(
        self, *, code: str, state: str, now: datetime
    ) -> Identity:
        raise IdentityError("password provider has no callback")


def build_identity_provider(settings: Settings) -> IdentityProvider:
    if settings.auth_provider == "fake_test":
        return FakeIdentityProvider(settings.secret_key)
    if settings.auth_provider == "proxy":
        if not settings.proxy_auth_secret or not settings.proxy_auth_email:
            raise RuntimeError(
                "proxy identity provider requires proxy_auth_secret and proxy_auth_email"
            )
        return ProxyIdentityProvider(
            settings.proxy_auth_secret, settings.proxy_auth_email
        )
    if settings.auth_provider == "password":
        return PasswordIdentityProvider()
    raise RuntimeError(
        f"identity provider {settings.auth_provider!r} is not implemented "
        "(gate G1: real provider not selected)"
    )


def ensure_seeded_admin(settings: Settings, session_factory, clock) -> None:
    """Create the configured first administrator once, never overwriting it.

    The password hash comes from the environment, so no plaintext password is
    ever stored in the repository, the database, or application logs. An
    existing account with the configured username is left untouched; if it is
    not an administrator, startup fails loudly instead of silently upgrading it.
    """
    username = settings.admin_username
    password_hash = settings.admin_password_hash
    if not username or not password_hash:
        return
    with session_factory() as db:
        existing = db.scalar(select(User).where(User.username == username))
        if existing is not None:
            if existing.role != "admin":
                raise RuntimeError(
                    "configured admin_username belongs to a non-admin account"
                )
            return
        db.add(
            User(
                id=str(uuid4()),
                email=None,
                username=username,
                password_hash=password_hash,
                role="admin",
                display_name="管理员",
                created_at=clock.now(),
            )
        )
        db.commit()


# -- helpers ---------------------------------------------------------------


def hash_session_token(raw_token: str) -> str:
    return hashlib.sha256(raw_token.encode("utf-8")).hexdigest()


def _now(request: Request) -> datetime:
    return request.app.state.clock.now()


def _settings(request: Request) -> Settings:
    return request.app.state.settings


def _provider(request: Request) -> IdentityProvider:
    return request.app.state.identity_provider


def callback_url(request: Request) -> str:
    settings = _settings(request)
    base = settings.public_base_url or f"{request.url.scheme}://{request.url.netloc}"
    return f"{base.rstrip('/')}/api/cloud/auth/callback"


def _set_session_cookie(response: Response, settings: Settings, token: str, max_age: int) -> None:
    response.set_cookie(
        settings.session_cookie_name,
        token,
        max_age=max_age,
        httponly=True,
        samesite="lax",
        secure=settings.cookie_secure,
        path="/",
    )


def _set_csrf_cookie(response: Response, settings: Settings, token: str, max_age: int) -> None:
    # Readable by same-origin JavaScript on purpose: the double-submit value.
    response.set_cookie(
        settings.csrf_cookie_name,
        token,
        max_age=max_age,
        httponly=False,
        samesite="lax",
        secure=settings.cookie_secure,
        path="/",
    )


def _safe_next_path(value: object) -> str | None:
    """Return a same-origin path safe to redirect to, otherwise None.

    Only absolute paths on this origin are allowed: a leading double slash or
    a scheme would send the browser to another site, and a backslash or control
    character can be normalized into one by some clients.
    """
    if not isinstance(value, str):
        return None
    candidate = value.strip()
    if not candidate or len(candidate) > _MAX_NEXT_PATH_LENGTH:
        return None
    if not candidate.startswith("/") or candidate.startswith("//"):
        return None
    if "\\" in candidate:
        return None
    if any(ord(char) < 0x20 or ord(char) == 0x7F for char in candidate):
        return None
    return candidate


def _set_login_next_cookie(response: Response, settings: Settings, next_path: str) -> None:
    response.set_cookie(
        _LOGIN_NEXT_COOKIE_NAME,
        next_path,
        max_age=settings.login_state_ttl_s,
        httponly=True,
        samesite="lax",
        secure=settings.cookie_secure,
        path="/",
    )


def _clear_auth_cookies(response: Response, settings: Settings) -> None:
    response.delete_cookie(
        settings.session_cookie_name,
        path="/",
        httponly=True,
        samesite="lax",
        secure=settings.cookie_secure,
    )
    response.delete_cookie(
        settings.csrf_cookie_name,
        path="/",
        httponly=False,
        samesite="lax",
        secure=settings.cookie_secure,
    )


def _active_session(request: Request, db: Session) -> tuple[AuthSession, User]:
    settings = _settings(request)
    token = request.cookies.get(settings.session_cookie_name)
    if not token or len(token) > _MAX_COOKIE_TOKEN_LENGTH:
        raise UnauthorizedError()
    row = db.get(AuthSession, hash_session_token(token))
    now = _now(request)
    if row is None or row.user_id is None:
        raise UnauthorizedError()
    user = db.get(User, row.user_id)
    if user is None or user.deleted_at is not None or user.disabled_at is not None:
        # A revoked or disabled account must never keep a usable session alive.
        raise UnauthorizedError()
    if row.consumed_at is not None or row.revoked_at is not None:
        raise UnauthorizedError()
    if row.expires_at <= now:
        raise UnauthorizedError("session_expired")
    return row, user


# -- dependencies ----------------------------------------------------------


def require_user(request: Request, db: Session = Depends(get_db)) -> AuthContext:
    """Resolve the caller from the server-side session, or raise 401."""
    row, user = _active_session(request, db)
    ctx = AuthContext(
        user_id=row.user_id,
        session_id=row.id,
        db=db,
        clock=request.app.state.clock,
        settings=request.app.state.settings,
        objects=getattr(request.app.state, "object_store", None),
        audit=getattr(request.app.state, "audit_store", None),
        role=user.role,
    )
    # Budgets are enforced centrally before the handler can enqueue a task,
    # call a provider or write another chunk. Nothing here is read-modify-write
    # in Python: the counter increment is one PostgreSQL UPSERT.
    limits.enforce_request_budget(request, ctx)
    return ctx


def require_csrf(
    request: Request, ctx: AuthContext = Depends(require_user)
) -> AuthContext:
    """Require session + double-submit CSRF token + same-origin mutation."""
    settings = ctx.settings
    header = request.headers.get(settings.csrf_header_name)
    cookie = request.cookies.get(settings.csrf_cookie_name)
    if not header or not cookie or not secrets.compare_digest(header, cookie):
        _reject_csrf(request)
    row = ctx.require_db().get(AuthSession, ctx.session_id)
    if row is None or not secrets.compare_digest(row.csrf_token, header):
        _reject_csrf(request)
    _require_same_origin(request, settings)
    return ctx


def require_admin(ctx: AuthContext = Depends(require_user)) -> AuthContext:
    """Require an administrator account; members receive a generic 403."""
    if ctx.role != "admin":
        raise ForbiddenError("admin_required")
    return ctx


def require_admin_csrf(ctx: AuthContext = Depends(require_csrf)) -> AuthContext:
    if ctx.role != "admin":
        raise ForbiddenError("admin_required")
    return ctx


def _reject_csrf(request: Request) -> None:
    observability.log_event(
        "csrf_rejected",
        request_id=observability.get_request_id(request),
        code="csrf_failed",
    )
    observability.emit_metric("access_rejection", 1, {"reason": "csrf"})
    raise ForbiddenError("csrf_failed")


def _require_same_origin(request: Request, settings: Settings) -> None:
    origin = request.headers.get("origin")
    if origin is None:
        # Non-browser clients are still covered by the header/cookie/DB check.
        return
    expected = settings.public_base_url or f"{request.url.scheme}://{request.url.netloc}"
    if origin == "null" or origin.rstrip("/") != expected.rstrip("/"):
        raise ForbiddenError("csrf_failed")


# -- password login throttling --------------------------------------------


def _client_host(request: Request) -> str:
    client = request.client
    return client.host if client is not None and client.host else "unknown"


def _throttle_key(prefix: str, value: str) -> str:
    digest = hashlib.sha256(value.encode("utf-8")).hexdigest()
    return f"{prefix}:{digest}"


def _login_throttle_keys(request: Request, username: str) -> list[str]:
    candidate = username.strip().lower()[:64]
    return [
        _throttle_key("ip", _client_host(request)),
        _throttle_key("user", candidate),
    ]


def _check_login_throttle(db: Session, keys: list[str], now: datetime) -> None:
    rows = db.scalars(
        select(LoginThrottle).where(LoginThrottle.key.in_(keys))
    ).all()
    retry_after = 0
    for row in rows:
        if row.locked_until is not None and row.locked_until > now:
            retry_after = max(
                retry_after, math.ceil((row.locked_until - now).total_seconds())
            )
    if retry_after:
        raise limits.RateLimitError(retry_after)


def _record_login_failure(db: Session, keys: list[str], now: datetime) -> None:
    rows = {
        row.key: row
        for row in db.scalars(
            select(LoginThrottle)
            .where(LoginThrottle.key.in_(keys))
            .with_for_update()
        ).all()
    }
    for key in keys:
        row = rows.get(key)
        if row is None:
            row = LoginThrottle(
                key=key, window_start=now, failures=0, locked_until=None
            )
            db.add(row)
        if row.window_start + timedelta(seconds=_LOGIN_WINDOW_S) <= now:
            row.window_start = now
            row.failures = 0
            row.locked_until = None
        row.failures += 1
        if row.failures >= _LOGIN_MAX_FAILURES:
            row.locked_until = now + timedelta(seconds=_LOGIN_LOCK_S)
    db.commit()


def _clear_login_failures(db: Session, keys: list[str]) -> None:
    db.execute(delete(LoginThrottle).where(LoginThrottle.key.in_(keys)))


# -- routes ----------------------------------------------------------------


@router.get("/login")
def start_login(
    request: Request,
    email: str | None = None,
    next: str | None = None,
    db: Session = Depends(get_db),
) -> Response:
    settings = _settings(request)
    if settings.auth_provider == "password":
        # Password accounts sign in with the form; there is no provider
        # consent screen to visit.
        return RedirectResponse("/", status_code=303)
    now = _now(request)
    raw_token = secrets.token_urlsafe(32)
    state = secrets.token_urlsafe(32)
    pending = AuthSession(
        id=hash_session_token(raw_token),
        user_id=None,
        csrf_token=secrets.token_urlsafe(32),
        state=state,
        state_expires_at=now + timedelta(seconds=settings.login_state_ttl_s),
        expires_at=now + timedelta(seconds=settings.login_state_ttl_s),
        created_at=now,
    )
    db.add(pending)
    db.commit()

    url = _provider(request).authorize_url(
        state=state, redirect_uri=callback_url(request), login_hint=email
    )
    response = RedirectResponse(url, status_code=303)
    _set_session_cookie(response, settings, raw_token, settings.login_state_ttl_s)
    next_path = _safe_next_path(next)
    if next_path is not None:
        _set_login_next_cookie(response, settings, next_path)
    return response


@router.post("/password")
def password_login(
    payload: PasswordLoginRequest,
    request: Request,
    db: Session = Depends(get_db),
) -> Response:
    """Authenticate a built-in username/password account directly.

    The response is deliberately uniform for every failure: unknown user,
    disabled account, legacy account without a password and a wrong password
    all return the same 401. Repeated failures lock both the client address and
    the attempted username for a short window.
    """
    settings = _settings(request)
    _require_same_origin(request, settings)
    now = _now(request)
    try:
        username = passwords.normalize_username(payload.username)
    except ValueError:
        username = None
    keys = _login_throttle_keys(request, payload.username)
    _check_login_throttle(db, keys, now)

    user = (
        db.scalar(select(User).where(User.username == username))
        if username is not None
        else None
    )
    if (
        user is None
        or user.deleted_at is not None
        or user.disabled_at is not None
        or not user.password_hash
    ):
        passwords.verify_unknown_user(payload.password)
        authenticated = False
    else:
        authenticated = passwords.verify_password(payload.password, user.password_hash)

    if not authenticated or user is None:
        _record_login_failure(db, keys, now)
        raise UnauthorizedError("login_failed")

    _clear_login_failures(db, keys)
    raw_token = secrets.token_urlsafe(32)
    csrf_token = secrets.token_urlsafe(32)
    session = AuthSession(
        id=hash_session_token(raw_token),
        user_id=user.id,
        csrf_token=csrf_token,
        state=None,
        state_expires_at=None,
        expires_at=now + timedelta(seconds=settings.session_ttl_s),
        created_at=now,
        authenticated_at=now,
    )
    db.add(session)
    db.commit()

    next_path = _safe_next_path(payload.next)
    body = SessionView(
        user_id=user.id,
        csrf_token=csrf_token,
        expires_at=iso_utc(session.expires_at),
        username=user.username,
        display_name=user.display_name,
        role=user.role,
    ).model_dump(mode="json")
    body["next"] = next_path
    response = JSONResponse(body)
    _set_session_cookie(response, settings, raw_token, settings.session_ttl_s)
    _set_csrf_cookie(response, settings, csrf_token, settings.session_ttl_s)
    return response


@router.get("/method")
def login_method(request: Request) -> Response:
    """Public description of the login screen this deployment needs.

    Proxy deployments have no email field: the reverse proxy already proved
    the single identity, so the gate offers one button.
    """
    provider = _settings(request).auth_provider
    body: dict[str, object] = {
        "provider": provider,
        "email_required": provider not in ("proxy", "password"),
    }
    if provider == "password":
        # The extra key is only present for password deployments so the
        # existing email/proxy response shape stays unchanged.
        body["password_required"] = True
    return JSONResponse(body)


@router.get("/proxy/authorize")
def proxy_authorize(
    request: Request,
    state: str,
    redirect_uri: str | None = None,
    db: Session = Depends(get_db),
) -> Response:
    """Proxy-owned consent step: trust only the headers nginx overwrites."""
    provider = _provider(request)
    if not isinstance(provider, ProxyIdentityProvider):
        raise NotFoundError()

    email = provider.trusted_email(request.headers)
    if email is None:
        raise UnauthorizedError("login_failed")

    settings = _settings(request)
    token = request.cookies.get(settings.session_cookie_name)
    row = db.get(AuthSession, hash_session_token(token)) if token else None
    now = _now(request)
    if (
        row is None
        or row.user_id is not None
        or row.consumed_at is not None
        or row.state is None
        or row.expires_at <= now
        or not secrets.compare_digest(row.state, state)
    ):
        raise InvalidRequestError("invalid_login_state")

    expected_redirect = callback_url(request)
    if redirect_uri is not None and redirect_uri != expected_redirect:
        raise InvalidRequestError("invalid_redirect_uri")

    code = provider.issue_code(email=email, now=now)
    location = f"{expected_redirect}?{urlencode({'code': code, 'state': state})}"
    return RedirectResponse(location, status_code=303)


@router.get("/fake/authorize")
def fake_authorize(
    request: Request,
    state: str,
    redirect_uri: str | None = None,
    email: str | None = None,
    db: Session = Depends(get_db),
) -> Response:
    """The test-only stand-in for the provider's consent screen.

    It refuses to issue a code unless the caller holds a live pending session
    whose state matches, which keeps login CSRF and state fixation testable
    without a real provider.
    """
    provider = _provider(request)
    if not isinstance(provider, FakeIdentityProvider):
        raise NotFoundError()

    settings = _settings(request)
    token = request.cookies.get(settings.session_cookie_name)
    row = db.get(AuthSession, hash_session_token(token)) if token else None
    now = _now(request)
    if (
        row is None
        or row.user_id is not None
        or row.consumed_at is not None
        or row.state is None
        or row.expires_at <= now
        or not secrets.compare_digest(row.state, state)
    ):
        raise InvalidRequestError("invalid_login_state")
    if not email:
        raise InvalidRequestError("email_required")

    expected_redirect = callback_url(request)
    if redirect_uri is not None and redirect_uri != expected_redirect:
        raise InvalidRequestError("invalid_redirect_uri")

    code = provider.issue_code(email=email, now=now)
    location = f"{expected_redirect}?{urlencode({'code': code, 'state': state})}"
    return RedirectResponse(location, status_code=303)


@router.get("/callback")
def login_callback(
    request: Request,
    code: str,
    state: str,
    db: Session = Depends(get_db),
) -> Response:
    settings = _settings(request)
    now = _now(request)
    token = request.cookies.get(settings.session_cookie_name)
    if not token or len(token) > _MAX_COOKIE_TOKEN_LENGTH:
        raise InvalidRequestError("invalid_login_state")
    pending = db.get(AuthSession, hash_session_token(token))
    if pending is None or pending.user_id is not None or pending.state is None:
        raise InvalidRequestError("invalid_login_state")
    if pending.consumed_at is not None:
        raise InvalidRequestError("login_state_used")
    if pending.expires_at <= now or (
        pending.state_expires_at is not None and pending.state_expires_at <= now
    ):
        raise InvalidRequestError("login_state_expired")
    if not secrets.compare_digest(pending.state, state):
        raise InvalidRequestError("invalid_login_state")

    try:
        identity = _provider(request).identity_from_callback(code=code, state=state, now=now)
    except IdentityError:
        # Generic on purpose: no account-existence signal.
        raise UnauthorizedError("login_failed")

    email = identity.email.strip().lower()
    user = db.scalar(select(User).where(User.email == email))
    if user is None:
        user = User(id=str(uuid4()), email=email, created_at=now)
        db.add(user)
        db.flush()
    elif user.deleted_at is not None or user.disabled_at is not None:
        # Never resurrect or authenticate a revoked or disabled account; the
        # failure stays generic so it reveals nothing about account existence.
        db.rollback()
        raise UnauthorizedError("login_failed")

    pending.consumed_at = now

    raw_token = secrets.token_urlsafe(32)
    csrf_token = secrets.token_urlsafe(32)
    session = AuthSession(
        id=hash_session_token(raw_token),
        user_id=user.id,
        csrf_token=csrf_token,
        state=None,
        state_expires_at=None,
        expires_at=now + timedelta(seconds=settings.session_ttl_s),
        created_at=now,
        authenticated_at=now,
    )
    db.add(session)
    db.commit()

    next_path = _safe_next_path(request.cookies.get(_LOGIN_NEXT_COOKIE_NAME))
    if next_path is None:
        body = SessionView(
            user_id=user.id,
            csrf_token=csrf_token,
            expires_at=iso_utc(session.expires_at),
            username=user.username,
            display_name=user.display_name,
            role=user.role,
        )
        response: Response = JSONResponse(body.model_dump(mode="json"))
    else:
        # The browser should land back on the page that started the login
        # instead of a JSON body; the cookies are planted on the redirect.
        response = RedirectResponse(next_path, status_code=303)
    _set_session_cookie(response, settings, raw_token, settings.session_ttl_s)
    _set_csrf_cookie(response, settings, csrf_token, settings.session_ttl_s)
    if next_path is not None:
        response.delete_cookie(_LOGIN_NEXT_COOKIE_NAME, path="/")
    return response


@router.get("/session")
def read_session(ctx: AuthContext = Depends(require_user)) -> Response:
    db = ctx.require_db()
    row = db.get(AuthSession, ctx.session_id)
    user = db.get(User, ctx.user_id)
    if row is None or user is None:
        raise UnauthorizedError()
    body = SessionView(
        user_id=ctx.user_id,
        csrf_token=row.csrf_token,
        expires_at=iso_utc(row.expires_at),
        username=user.username,
        display_name=user.display_name,
        role=user.role,
    )
    return JSONResponse(body.model_dump(mode="json"))


@router.post("/logout", status_code=204)
def logout(request: Request, ctx: AuthContext = Depends(require_csrf)) -> Response:
    row = ctx.require_db().get(AuthSession, ctx.session_id)
    if row is not None:
        row.revoked_at = ctx.clock.now()
        ctx.require_db().commit()
    response = Response(status_code=204)
    _clear_auth_cookies(response, _settings(request))
    return response
