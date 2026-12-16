"""Short-lived STEP working copies. The project store owns the originals."""
import shutil
import time
import uuid
from pathlib import Path

SESSIONS_DIR = Path("/tmp/project-it-sessions")
SESSION_TTL_SECONDS = 86400


def session_dir(session_id: str) -> Path:
    # Only directories created by create_session may be opened or removed.
    if str(uuid.UUID(session_id)) != session_id:
        raise ValueError("Invalid session id")
    return SESSIONS_DIR / session_id


def create_session(owner: str) -> str:
    sid = str(uuid.uuid4())
    directory = session_dir(sid)
    directory.mkdir(parents=True, mode=0o700)
    (directory / "owner").write_text(owner)
    return sid


def session_step_path(session_id: str) -> Path:
    return session_dir(session_id) / "upload.step"


def available(session_id: str, owner: str) -> bool:
    try:
        directory = session_dir(session_id)
        return (
            (directory / "owner").read_text() == owner
            and time.time() - directory.stat().st_mtime < SESSION_TTL_SECONDS
            and (directory / "upload.step").is_file()
        )
    except (ValueError, OSError):
        return False


def cleanup_old_sessions() -> list[str]:
    if not SESSIONS_DIR.exists():
        return []
    expired = []
    now = time.time()
    for entry in SESSIONS_DIR.iterdir():
        try:
            if entry.is_dir() and now - entry.stat().st_mtime >= SESSION_TTL_SECONDS:
                shutil.rmtree(session_dir(entry.name))
                expired.append(entry.name)
        except (ValueError, OSError):
            continue
    return expired
