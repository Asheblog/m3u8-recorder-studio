# Deploying StreamForge

Two supported paths. Both end up serving the web UI, the REST API and the
WebSocket on **one port**.

The Compose files do not restrict the recorder's outbound connections. Use
them only with trusted recording users and sources until the deployment
enforces an outbound network policy for the recorder.

| File | Use it when |
| --- | --- |
| [`1panel.docker-compose.yml`](./1panel.docker-compose.yml) | You run 1Panel (or just want the published image). **Recommended.** |
| [`../docker-compose.yml`](../docker-compose.yml) | You want to build the image from source on the host. |

---

## 1Panel — 30 seconds

1. Generate a secret and copy it:

   ```bash
   openssl rand -hex 32
   ```

2. 1Panel → Containers → Orchestration → Create.

3. Paste all of [`1panel.docker-compose.yml`](./1panel.docker-compose.yml).

4. Replace the `JWT_SECRET` value with your secret. **That is the only edit.**

5. Confirm. Pull + start takes roughly 20–40 s (~200 MB image).

6. Open `http://<server-ip>:3000`.

7. Log in as `admin`. If you left `INITIAL_ADMIN_PASSWORD` empty, the password
   was printed on first boot:

   ```bash
   docker logs streamforge 2>&1 | grep -i "admin\|password"
   ```

Then change it under Admin → Users.

### Port

The container always listens on 3000. To publish a different host port set
`APP_PORT` in the 1Panel environment list (or a `.env` next to the compose file):

```yaml
APP_PORT: "8080"
```

### Upgrading from bind mounts

New installs use named volumes so the non-root container can write without
changing ownership on the host. If you already use host directories, back up
the data and keep your existing three service mounts when updating the Compose
file. Replacing the binds with empty named volumes would start the app with a
new database. Host directories must remain writable by uid 1000.

### Reverse proxy / HTTPS

Terminate TLS in 1Panel's website settings and proxy to `127.0.0.1:3000`.
WebSocket upgrade must be allowed (1Panel's proxy does this by default). The
server derives nothing from the public URL, so no extra variable is needed.

---

## Plain Docker

```bash
mkdir streamforge && cd streamforge
curl -O https://raw.githubusercontent.com/Asheblog/m3u8-recorder-studio/main/deploy/1panel.docker-compose.yml
mv 1panel.docker-compose.yml docker-compose.yml
echo "JWT_SECRET=$(openssl rand -hex 32)" > .env
docker compose up -d
docker compose logs -f streamforge
```

## Building from source

```bash
cp deploy/.env.example .env      # then set JWT_SECRET
docker compose up -d --build
```

Cross-building the other architecture locally:

```bash
docker buildx build --platform linux/arm64 -t streamforge:arm64 .
```

---

## Environment variables

| Variable | Default | Notes |
| --- | --- | --- |
| `JWT_SECRET` | **required** | Production refuses to start without it — no weak default |
| `INITIAL_ADMIN_PASSWORD` | random | Printed to the log on first boot when empty |
| `PORT` | `3000` | Listen port inside the container |
| `HOST` | `0.0.0.0` | Listen address |
| `DATA_DIR` | `/app/data` | SQLite database |
| `DOWNLOADS_DIR` | `/app/downloads` | Finished recordings |
| `TEMP_DIR` | `/app/temp` | In-progress segments |
| `STATIC_DIR` | `/app/web-dist` | SPA assets, served by the API |
| `TZ` | `Asia/Shanghai` | Log timestamps and scheduling |
| `LOG_LEVEL` | `info` | trace/debug/info/warn/error/fatal |
| `APP_PORT` | `3000` | Compose only: published host port |

## Backups

Back up these two container directories, whether you use named volumes or bind mounts:

- `/app/data` — the SQLite database and settings.
- `/app/downloads` — completed recordings.

`/app/temp` holds in-progress recording data. It does not need a backup.
Stop the container so SQLite and the recordings are not changing during the copy.

```bash
docker compose stop
backup="streamforge-backup-$(date +%Y%m%d-%H%M%S)"
mkdir "$backup"
docker cp streamforge:/app/data "$backup/"
docker cp streamforge:/app/downloads "$backup/"
docker compose start
```
