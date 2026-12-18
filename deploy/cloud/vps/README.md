# Meeting recorder on a VPS (application login, no Docker)

This is the deployment actually used for `meeting.rocinsky.top`: the existing
host nginx terminates TLS, static files come straight from `web/cloud`, and a
loopback-only systemd service serves the API.

## Shape

```
browser --https--> nginx (443)
                      |-- /            --> /opt/meeting-recorder/web/cloud
                      |-- /api/      --> 127.0.0.1:8300 (systemd, ubuntu)
postgresql 16 (127.0.0.1:5432), local object store under /var/lib/meeting-recorder
```

The provider is `password`. Accounts are created by an administrator inside
`/admin.html`; there is no public registration and no nginx Basic dialog. The
API cannot be reached from outside loopback. Password login is throttled in the
application database, so no extra nginx auth module or htpasswd file is needed.

The first administrator is seeded at application startup from
`CLOUD_ADMIN_USERNAME` and `CLOUD_ADMIN_PASSWORD_HASH`. The hash is a scrypt
string, not a plaintext password. If the account already exists, startup leaves
it (and its password) untouched.

## Files

- `meeting-cloud.service` -> `/etc/systemd/system/meeting-cloud.service`
- `cloud.env.example` -> `/etc/meeting-cloud/cloud.env` (root 0600)
- `meeting.rocinsky.top.conf.template` -> `/etc/nginx/sites-available/meeting.rocinsky.top`
  (no placeholder replacement needed; symlink into sites-enabled)

## VPS gotchas

- nginx 1.18 has no `.mjs` MIME mapping; the vhost sets
  `default_type application/javascript` for module scripts. Without it the
  browser refuses the ES modules and the page stays blank.
- Files under `web/cloud` must be readable by the nginx worker
  (`chmod -R a+rX /opt/meeting-recorder/web/cloud`). Files unpacked from a
  local tar can otherwise be mode 0600 and nginx returns 403.
- This host already defines `$connection_upgrade` in
  `conf.d/upgrade-map.conf`; do not add a second `map` block to the vhost.
- The application process must run as the `ubuntu` account (it owns the object
  store); the service already does this.

## First install

1. Create the role/database and apply migrations:
   ```sh
   sudo -u postgres createuser --pwprompt meeting_cloud
   sudo -u postgres createdb --owner meeting_cloud meeting_cloud
   cd /opt/meeting-recorder
   sudo -u ubuntu env CLOUD_DATABASE_URL=... .venv/bin/python -m alembic upgrade head
   ```
   Use `python -m alembic`; the console script in some virtualenvs has a stale
   shebang.
2. Create `/var/lib/meeting-recorder/{objects,ephemeral,models}` owned by ubuntu.
3. Put the pinned Python set in `/opt/meeting-recorder/.venv`:
   ```sh
   sudo -u ubuntu python3 -m venv .venv
   sudo -u ubuntu .venv/bin/pip install --requirement requirements-cloud.lock
   ```
4. Generate the first administrator's scrypt hash and put it in
   `cloud.env` together with a username:
   ```sh
   sudo -u ubuntu /opt/meeting-recorder/.venv/bin/python -c \
     "from cloud import passwords; print(passwords.hash_password('REPLACE_ME'))"
   ```
   Keep the plaintext only in the root-only credentials note; never in git or
   the environment file.
5. Issue the certificate, install the vhost, `nginx -t`, then reload.
6. `systemctl enable --now meeting-cloud` and check
   `curl -fsS http://127.0.0.1:8300/api/cloud/health`.
7. Sign in at `https://meeting.rocinsky.top/` as the administrator, open
   `用户管理`, and create member accounts with initial passwords.

## Optional live transcription

The browser can show text while recording through `/api/cloud/live`. This is a
separate, CPU-only stack: Silero VAD plus faster-whisper (CTranslate2 int8). The
server never stores live audio. When a recording ends, the browser posts the
finalized sentences to `POST /api/cloud/meetings/{id}/transcripts/live`; they are
kept as one transcript version marked `live_transcript` (shown as "实时稿"), so
the history view still has text without a worker. It is saved once per recording
and never over an existing transcript; a later worker transcript supersedes it.

Install the optional wheels in the same virtualenv after the base lock:

```sh
sudo -u ubuntu /opt/meeting-recorder/.venv/bin/pip install \
  --requirement /opt/meeting-recorder/requirements-live.txt
```

Then set these in `cloud.env` and restart the service:

```sh
CLOUD_LIVE_TRANSCRIPTION=1
CLOUD_LIVE_MODEL=small
CLOUD_LIVE_PARTIAL_MODEL=base
CLOUD_LIVE_CPU_THREADS=4
CLOUD_MODEL_CACHE=/var/lib/meeting-recorder/models
HF_HOME=/var/lib/meeting-recorder/models/hf
```

The systemd unit uses `ProtectHome=true`, so Hugging Face cannot write to
`/home/ubuntu/.cache`; `HF_HOME` must point inside the writable model cache
(create it and `chown ubuntu:ubuntu`).

The first start downloads the VAD files and both faster-whisper models into
`CLOUD_MODEL_CACHE`; the directory must be writable by `ubuntu` and outbound
HTTPS to GitHub and Hugging Face must work. If a wheel or model is missing, the
API still starts and `/api/cloud/capabilities` reports
`live_transcription: false` (or `live_state: failed` after a failed warm-up),
so the page keeps recording and saving normally. Test the first warm-up on the
VPS and watch `journalctl -u meeting-cloud`.

`small` finalizes each utterance and `base` produces the in-progress draft:
on a 4-core CPU a 3-5 s Chinese utterance takes roughly 5-9 s with `small` but
about 2 s with `base`, so `small` alone cannot keep up with live speech. Each
draft is replaced by the finalized `small` text. Set
`CLOUD_LIVE_PARTIAL_MODEL=` (empty) to use `CLOUD_LIVE_MODEL` for drafts too.
`medium`/`large-v3` need more RAM and CPU and are not practical for live drafts
on this class of VPS.

### Who is speaking

With the live wheels installed, every finalized sentence also gets a voiceprint
(3D-Speaker ERes2Net, about 116 MB, downloaded into `CLOUD_MODEL_CACHE` on the
first warm-up, one extra CPU thread per sentence). Sentences are clustered per
recording into `发言人A`, `发言人B`, ...; a voice that matches one of the
caller's registered voiceprints (`CLOUD_VOICEPRINT_HIGH_THRESHOLD` /
`CLOUD_VOICEPRINT_LOW_THRESHOLD`, defaults 0.5 / 0.35) shows that name instead,
and a match between the two thresholds is marked "疑似". Registered voiceprints
are only compared when they were enrolled with the same model identity, so
profiles enrolled by another model are ignored and the letter labels are used.
If the voiceprint model cannot be loaded the live text still works, just
without speaker labels. Set `CLOUD_LIVE_SPEAKERS=0` to turn the labels off.
Registering a voiceprint also works without the background worker: while live
speakers are on and `CLOUD_VOICEPRINT_KEY` is set, the API process itself
enrols waiting voiceprint tasks (and only those; it never touches transcript
tasks) using the same voiceprint model, so the stored profile is directly
comparable with live sentences. It needs `ffmpeg` on the host (already required
for playback) and at least 10 s of speech in the sample. If the model cannot be
loaded the enrolment fails with a fixed error code instead of hanging.
The service needs the repository's root modules (`live.py`, `diarize.py`,
`live_speakers.py`) next to `cloud/`, as it already does for `live.py`.

The health endpoint keeps `model: false` because the background worker remains
disabled; live transcription is independent of it.

## What is intentionally not running

The worker is not enabled: no approved ASR engine exists for Linux yet, so
`cloud.worker` would exit with `worker_processor_not_configured`. Recording,
upload, playback (the browser-playable mix is decoded from the saved chunks on
first play and cached), transcript display, annotations, positions, voiceprints and
privacy endpoints work; new transcription jobs stay queued. `model` in
`/api/cloud/health` is `false` while the manifest is empty, and that is a
200 response by design.
