"""Password hashing and username rules for the built-in login provider.

Only the Python standard library is used: hashlib.scrypt is a memory-hard KDF
available in CPython's OpenSSL build. The stored format is self-describing so
parameters can be upgraded later without invalidating existing accounts:

    scrypt$<n>$<r>$<p>$<base64url salt>$<base64url hash>

Passwords are never logged, echoed back, or stored in plaintext. Verification
uses hmac.compare_digest and rejects malformed or absurd parameter values
before doing any expensive work.
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import re
import secrets

PASSWORD_MIN_LENGTH = 10
PASSWORD_MAX_LENGTH = 256
USERNAME_MIN_LENGTH = 3
USERNAME_MAX_LENGTH = 64
DISPLAY_NAME_MAX_LENGTH = 100

_USERNAME = re.compile(r"^[a-z0-9][a-z0-9._-]{2,63}$")
_SCRYPT_N = 2**14
_SCRYPT_R = 8
_SCRYPT_P = 1
_SCRYPT_DKLEN = 32
_SCRYPT_MAXMEM = 128 * 1024 * 1024


def normalize_username(value: object) -> str:
    """Return a canonical lowercase username or raise ValueError."""
    if not isinstance(value, str):
        raise ValueError("username is required")
    normalized = value.strip().lower()
    if not _USERNAME.match(normalized):
        raise ValueError(
            "username must be 3-64 characters of a-z, 0-9, dot, underscore or dash"
        )
    return normalized


def normalize_display_name(value: object) -> str | None:
    if value is None:
        return None
    if not isinstance(value, str):
        raise ValueError("display_name must be text")
    normalized = value.strip()
    if not normalized:
        return None
    if len(normalized) > DISPLAY_NAME_MAX_LENGTH:
        raise ValueError("display_name is too long")
    return normalized


def validate_password(value: object) -> str:
    if not isinstance(value, str):
        raise ValueError("password is required")
    if len(value) < PASSWORD_MIN_LENGTH:
        raise ValueError(f"password must be at least {PASSWORD_MIN_LENGTH} characters")
    if len(value) > PASSWORD_MAX_LENGTH:
        raise ValueError(f"password must be at most {PASSWORD_MAX_LENGTH} characters")
    return value


def _b64encode(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).decode("ascii").rstrip("=")


def _b64decode(value: str) -> bytes:
    if not value or len(value) > 512:
        raise ValueError("invalid base64 value")
    return base64.urlsafe_b64decode(value + "=" * (-len(value) % 4))


def hash_password(password: object) -> str:
    value = validate_password(password)
    salt = secrets.token_bytes(16)
    digest = hashlib.scrypt(
        value.encode("utf-8"),
        salt=salt,
        n=_SCRYPT_N,
        r=_SCRYPT_R,
        p=_SCRYPT_P,
        dklen=_SCRYPT_DKLEN,
        maxmem=_SCRYPT_MAXMEM,
    )
    return "scrypt$%d$%d$%d$%s$%s" % (
        _SCRYPT_N,
        _SCRYPT_R,
        _SCRYPT_P,
        _b64encode(salt),
        _b64encode(digest),
    )


def parse_hash(value: object) -> tuple[int, int, int, bytes, bytes]:
    if not isinstance(value, str) or len(value) > 512:
        raise ValueError("invalid password hash")
    parts = value.split("$")
    if len(parts) != 6 or parts[0] != "scrypt":
        raise ValueError("invalid password hash")
    try:
        n = int(parts[1])
        r = int(parts[2])
        p = int(parts[3])
    except ValueError as exc:
        raise ValueError("invalid password hash parameters") from exc
    # Accept only parameters in a narrow, modern range. A corrupted row must
    # never turn one login request into unbounded CPU or memory use.
    if n < 2**12 or n > 2**18 or n & (n - 1):
        raise ValueError("invalid scrypt n")
    if r < 1 or r > 16 or p < 1 or p > 4:
        raise ValueError("invalid scrypt r/p")
    salt = _b64decode(parts[4])
    digest = _b64decode(parts[5])
    if len(salt) < 8 or len(salt) > 64 or len(digest) != 32:
        raise ValueError("invalid password hash payload")
    return n, r, p, salt, digest


def is_valid_hash(value: object) -> bool:
    try:
        parse_hash(value)
    except (ValueError, TypeError):
        return False
    return True


def verify_password(password: object, stored: object) -> bool:
    if not isinstance(password, str) or len(password) > PASSWORD_MAX_LENGTH:
        return False
    try:
        n, r, p, salt, expected = parse_hash(stored)
    except (ValueError, TypeError):
        return False
    try:
        actual = hashlib.scrypt(
            password.encode("utf-8"),
            salt=salt,
            n=n,
            r=r,
            p=p,
            dklen=len(expected),
            maxmem=_SCRYPT_MAXMEM,
        )
    except (ValueError, MemoryError):
        return False
    return hmac.compare_digest(actual, expected)


# A real scrypt hash of an unguessable value. Unknown usernames still pay the
# same KDF cost, so response timing does not reveal whether an account exists.
_DUMMY_HASH = hash_password(secrets.token_urlsafe(32))


def verify_unknown_user(password: object) -> None:
    verify_password(password, _DUMMY_HASH)
