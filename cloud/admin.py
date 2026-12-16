"""Administrator-only account management for built-in password accounts.

Every route requires an authenticated administrator. Responses never contain a
password hash. New accounts are created with an initial password chosen by the
administrator; there is no public registration endpoint.
"""

from __future__ import annotations

from datetime import datetime
from uuid import uuid4

from fastapi import APIRouter, Depends
from sqlalchemy import select, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from cloud import passwords
from cloud.auth import require_admin, require_admin_csrf
from cloud.contracts import (
    AuthContext,
    ConflictError,
    CreateUserRequest,
    InvalidRequestError,
    NotFoundError,
    ResetPasswordRequest,
    UpdateUserRequest,
    iso_utc,
)
from cloud.db import get_db
from cloud.schema import AuthSession, User

router = APIRouter(prefix="/api/cloud/admin", tags=["admin"])


def _user_view(user: User) -> dict[str, object]:
    return {
        "id": user.id,
        "username": user.username,
        "email": user.email,
        "display_name": user.display_name,
        "role": user.role,
        "disabled": user.disabled_at is not None,
        "created_at": iso_utc(user.created_at),
    }


def _target_user(db: Session, user_id: str) -> User:
    user = db.get(User, user_id)
    if user is None or user.deleted_at is not None:
        raise NotFoundError()
    return user


def _revoke_sessions(db: Session, user_id: str, now: datetime, keep: str | None = None) -> None:
    statement = (
        update(AuthSession)
        .where(AuthSession.user_id == user_id, AuthSession.revoked_at.is_(None))
        .values(revoked_at=now)
    )
    if keep is not None:
        statement = statement.where(AuthSession.id != keep)
    db.execute(statement)


@router.get("/users")
def list_users(
    ctx: AuthContext = Depends(require_admin),
    db: Session = Depends(get_db),
) -> dict[str, object]:
    rows = db.scalars(
        select(User)
        .where(User.deleted_at.is_(None))
        .order_by(User.created_at.asc(), User.id.asc())
        .limit(500)
    ).all()
    return {"items": [_user_view(user) for user in rows]}


@router.post("/users", status_code=201)
def create_user(
    payload: CreateUserRequest,
    ctx: AuthContext = Depends(require_admin_csrf),
    db: Session = Depends(get_db),
) -> dict[str, object]:
    try:
        username = passwords.normalize_username(payload.username)
        display_name = passwords.normalize_display_name(payload.display_name)
        password_hash = passwords.hash_password(payload.password)
    except ValueError as exc:
        raise InvalidRequestError(str(exc)) from exc

    if db.scalar(select(User).where(User.username == username)) is not None:
        raise ConflictError("username_taken")

    user = User(
        id=str(uuid4()),
        email=None,
        username=username,
        password_hash=password_hash,
        role=payload.role,
        display_name=display_name,
        created_at=ctx.clock.now(),
    )
    db.add(user)
    try:
        db.commit()
    except IntegrityError as exc:
        db.rollback()
        raise ConflictError("username_taken") from exc
    return _user_view(user)


@router.post("/users/{user_id}/password")
def reset_password(
    user_id: str,
    payload: ResetPasswordRequest,
    ctx: AuthContext = Depends(require_admin_csrf),
    db: Session = Depends(get_db),
) -> dict[str, object]:
    target = _target_user(db, user_id)
    try:
        password_hash = passwords.hash_password(payload.password)
    except ValueError as exc:
        raise InvalidRequestError(str(exc)) from exc
    target.password_hash = password_hash
    now = ctx.clock.now()
    # A reset signs the account out everywhere except, when an administrator
    # resets their own password, the session performing the reset.
    _revoke_sessions(
        db,
        target.id,
        now,
        keep=ctx.session_id if target.id == ctx.user_id else None,
    )
    db.commit()
    return _user_view(target)


@router.patch("/users/{user_id}")
def update_user(
    user_id: str,
    payload: UpdateUserRequest,
    ctx: AuthContext = Depends(require_admin_csrf),
    db: Session = Depends(get_db),
) -> dict[str, object]:
    target = _target_user(db, user_id)
    now = ctx.clock.now()
    if payload.disabled:
        if target.id == ctx.user_id:
            raise InvalidRequestError("cannot_disable_self")
        if target.disabled_at is None:
            target.disabled_at = now
            _revoke_sessions(db, target.id, now)
    else:
        target.disabled_at = None
    db.commit()
    return _user_view(target)
