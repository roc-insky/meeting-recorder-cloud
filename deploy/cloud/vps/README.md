# Meeting recorder on a VPS (proxy-authenticated, no Docker)

This is the deployment actually used for `meeting.rocinsky.top`: the existing
host nginx terminates TLS, static files come straight from `web/cloud`, and a
loopback-only systemd service serves the API.

## Shape

```
browser --https--> nginx (443, Basic auth only on /api/cloud/auth/proxy/authorize)
                      |-- /            --> /opt/meeting-recorder/web/cloud
                      |-- /api/      --> 127.0.0.1:8300 (systemd, ubuntu)
                      |-- authorize  --> injects X-Auth-Request-Email/Secret
postgresql 16 (127.0.0.1:5432), local object store under /var/lib/meeting-recorder
```

The provider is `proxy`: nginx validates one HTTP Basic credential and then
overwrites both identity headers. The API cannot be reached from outside
loopback, and every other `/api/` location clears those headers, so a client
cannot choose an identity.

## Files

- `meeting-cloud.service` -> `/etc/systemd/system/meeting-cloud.service`
- `cloud.env.example` -> `/etc/meeting-cloud/cloud.env` (root 0600)
- `meeting.rocinsky.top.conf.template` -> `/etc/nginx/sites-available/meeting.rocinsky.top`
  (replace `__AUTH_EMAIL__` / `__AUTH_SECRET__`, then symlink into sites-enabled)
- htpasswd -> `/etc/nginx/meeting.htpasswd` (root 0640, group www-data)

## VPS gotchas

- nginx 1.18 has no `.mjs` MIME mapping; the vhost sets
  `default_type application/javascript` for module scripts. Without it the
  browser refuses the ES modules and the page stays blank.
- Files under `web/cloud` must be readable by the nginx worker
  (`chmod -R a+rX /opt/meeting-recorder/web/cloud`). Files unpacked from a
  local tar can otherwise be mode 0600 and nginx returns 403.
- This host already defines `$connection_upgrade` in
  `conf.d/upgrade-map.conf`; do not add a second `map` block to the vhost.

## First install

1. Create the role/database and apply migrations:
   ```sh
   sudo -u postgres createuser --pwprompt meeting_cloud
   sudo -u postgres createdb --owner meeting_cloud meeting_cloud
   cd /opt/meeting-recorder
   sudo -u ubuntu env CLOUD_DATABASE_URL=... .venv/bin/alembic upgrade head
   ```
2. Create `/var/lib/meeting-recorder/{objects,ephemeral,models}` owned by ubuntu.
3. Put the pinned Python set in `/opt/meeting-recorder/.venv`:
   ```sh
   sudo -u ubuntu python3 -m venv .venv
   sudo -u ubuntu .venv/bin/pip install --requirement requirements-cloud.lock
   ```
4. Issue the certificate, install the vhost, `nginx -t`, then reload.
5. `systemctl enable --now meeting-cloud` and check
   `curl -fsS http://127.0.0.1:8300/api/cloud/health`.

## What is intentionally not running

The worker is not enabled: no approved ASR engine exists for Linux yet, so
`cloud.worker` would exit with `worker_processor_not_configured`. Recording,
upload, playback, transcript display, annotations, positions, voiceprints and
privacy endpoints work; new transcription jobs stay queued. `model` in
`/api/cloud/health` is `false` while the manifest is empty, and that is a
200 response by design.
