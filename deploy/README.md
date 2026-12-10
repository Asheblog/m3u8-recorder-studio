# Deploying StreamForge

Two supported paths. Both end up serving the web UI, the REST API and the
WebSocket on **one port**.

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

### Permissions

The container runs as the unprivileged `node` user (uid 1000). If you see
`EACCES` in the logs, the bind-mounted folders are owned by another uid. Fix it
one of two ways:

- In 1Panel → Files, set the owner of `data`, `downloads` and `temp` to
  `1000:1000`.
- Or switch to named volumes — uncomment the `volumes:` block at the bottom of
  the compose file and replace the three bind mounts.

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

Everything you need to keep is in two folders:

- `./data` — the SQLite database and settings. **This is the important one.**
- `./downloads` — your recordings (re-creatable by re-recording, but slow).

`./temp` is scratch space and can be deleted while the container is stopped.

```bash
docker compose stop
tar czf streamforge-backup-$(date +%F).tar.gz data downloads
docker compose start
```
