# NWASH backend

JavaScript, Node.js 24 LTS, Express, PostgreSQL, Prisma, and Argon2id. Authentication keeps the existing User table and session response. The new issue API accepts immutable, authenticated upload snapshots. See [openapi.yaml](openapi.yaml) for the schema and [FRONTEND_INTEGRATION.md](FRONTEND_INTEGRATION.md) for the mobile mapping.

## Deploy to a VPS

Install Docker Engine and the Docker Compose v2 plugin on the VPS, then clone this repository. Keep the checkout in the same directory on later deployments so Compose keeps using the same named volumes. `docker-compose.yaml` is the production configuration and is automatically selected by `docker compose`.

Copy `.env.example` to `.env` and run `chmod 600 .env`. Set `POSTGRES_PASSWORD` and `JWT_SECRET` to separate random values generated with `openssl rand -hex 32`. Keep `POSTGRES_USER` and `POSTGRES_DB` URL-safe as well. Compose constructs the database URL automatically; `DATABASE_URL` and `TEST_DATABASE_URL` in the example are for running Node directly on the host. Never commit `.env`.

Keep `API_BIND_IP=127.0.0.1` and `API_PORT=8001`. Compose publishes host port 8001 to container port 8000, so another service can keep using host port 8000. Set `TRUST_PROXY_HOPS=1` when using one reverse proxy on the host, as described below. Set `SUPERADMIN_EMAILS` to authorized admin email addresses when provisioning admins.

```bash
docker compose config --quiet
docker compose up --build -d
docker compose ps
docker compose logs --tail=100 api postgres
curl http://127.0.0.1:8001/api/v1/health
curl http://127.0.0.1:8001/api/v1/ready
```

Compose waits for PostgreSQL, then generates the Prisma client and applies committed migrations before starting the API. The image contains the dependencies and runs as the unprivileged Node user. `src`, `prisma`, and `scripts` are mounted read-only from the checkout, while host dependencies are not mounted. Admin HTML/CSS/JS changes are served after a browser refresh; after backend or Prisma changes, run `docker compose restart api` to load the new code and apply migrations without rebuilding. Both services restart automatically after failure or a VPS reboot; logs rotate. Health checks report readiness, but an unhealthy status alone does not restart a running container. The test database starts only when explicitly requested.

PostgreSQL has no published host port. Database files and private issue uploads use the `postgres_data` and `issue_uploads` named volumes. For an existing deployment, back up both before upgrading and retain the existing Compose project name (the directory name by default). Existing upload volumes must be writable by UID/GID 1000, the image's Node user; older root-owned volumes may need a one-time ownership adjustment before deploying. Do not use `docker compose down -v` on a deployment whose data you need. Changing `POSTGRES_PASSWORD` in `.env` does not change an already initialized database password; rotate it inside PostgreSQL as well.

For an older root-owned upload volume, stop the API and run `docker compose run --rm --no-deps --user root --cap-add CHOWN api chown -R node:node /app/uploads` once, then start the API again. New volumes inherit the correct ownership from the image.

### HTTPS and reverse proxy

Point your API domain at the VPS and configure an HTTPS reverse proxy such as Nginx on the host. Install a valid TLS certificate (for example using Certbot), forward to `127.0.0.1:8001`, and redirect HTTP to HTTPS. Allow inbound SSH, HTTP and HTTPS in the VPS firewall. The default Compose configuration keeps the API accessible only through the host and does not publish PostgreSQL.

In the Nginx HTTPS server block for your domain, use this location configuration. The body limit matches the default 200 MiB application limit; adjust both together if needed. Overwriting the forwarded headers makes `TRUST_PROXY_HOPS=1` appropriate for this single-proxy setup.

```nginx
client_max_body_size 200m;

location / {
    proxy_pass http://127.0.0.1:8001;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $remote_addr;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_read_timeout 300s;
    proxy_send_timeout 300s;
}
```

Verify `https://YOUR_API_DOMAIN/api/v1/ready` and open `https://YOUR_API_DOMAIN/admin/`. Production admin cookies require HTTPS by default. The local HTTP health endpoints remain available for diagnostics. TLS is configured on the VPS, outside this Compose stack.

For temporary access over plain HTTP, explicitly set `ADMIN_COOKIE_SECURE=false` in the VPS `.env`, recreate with `docker compose up -d --force-recreate api`, and log in again. This sends admin credentials and session cookies without encryption; restore `ADMIN_COOKIE_SECURE=true` when HTTPS is configured. For direct access without a reverse proxy, use `TRUST_PROXY_HOPS=0`. If publishing directly to the VPS IP, `API_BIND_IP` must be that interface's IP or `0.0.0.0`; keep loopback when using the host proxy.

### Updates and backups

Before each update, stop API writes and take a coordinated backup of PostgreSQL and the upload volume. Store backups off the VPS and test restoration. With API writers stopped, a database dump can be taken using `docker compose exec -T postgres sh -c 'pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Fc' > database.dump`; also archive the `issue_uploads` volume at the same point. For source-only updates, deploy the checkout and run `docker compose restart api`. If dependencies or the Dockerfile changed, run `docker compose up --build -d` instead. Check readiness and logs afterward. Migrations run on each API container start; a failed migration prevents the API from serving. To apply migrations manually, use `docker compose run --rm api npm run db:migrate`. Schema changes can require restoring the backup when rolling back application code.

## Local development

Use the development override for live source mounts, insecure local admin cookies, and a loopback PostgreSQL port. Keep the command running in a terminal:

For the local development examples below, set `API_PORT=8000` in your local `.env`. Keep `API_PORT=8001` on the VPS.

```bash
docker compose -f docker-compose.yaml -f docker-compose.dev.yaml up --build --watch
```

The base Compose file bind-mounts `src`, `prisma`, and `scripts`; the development override also mounts `test`. Node restarts automatically when backend source changes; admin HTML/CSS/JS changes are served after a browser refresh. You do not need to rebuild for those edits. Restart the API container after changing the Prisma schema or migrations so startup regenerates the client and applies migrations. Compose Watch rebuilds the image when `package.json`, `package-lock.json`, or `Dockerfile` changes. The `--watch` option is only needed for those automatic dependency rebuilds. Use both `-f` arguments for subsequent development Compose commands. For phone access, set `API_BIND_IP` to the computer's Wi-Fi IPv4 address and recreate the API container. USB development can use `adb reverse tcp:8000 tcp:8000` and localhost. Use `TRUST_PROXY_HOPS=0` for direct access.

### Prisma migrations

Committed migrations are applied automatically when the API starts. To check their state in development, run:

```bash
docker compose -f docker-compose.yaml -f docker-compose.dev.yaml exec api npx prisma migrate status
```

When you change `prisma/schema.prisma`, create a **new migration in the repository** from the host. Stop the watch command first, keep PostgreSQL running, and use the host `DATABASE_URL` from `.env` (port 5432):

```bash
docker compose -f docker-compose.yaml -f docker-compose.dev.yaml up -d postgres
npm ci
npx prisma migrate dev --name describe_your_change
npm run db:generate
docker compose -f docker-compose.yaml -f docker-compose.dev.yaml up --watch
```

`migrate dev` creates a SQL file under `prisma/migrations` and applies it to the development database. Commit that file with the schema change. To apply already committed migrations without starting the API, run `docker compose -f docker-compose.yaml -f docker-compose.dev.yaml run --rm api npm run db:migrate`; the development bind mount makes the migration available without rebuilding. On a VPS, `docker compose up --build -d` runs `prisma migrate deploy` automatically; use `docker compose run --rm api npm run db:migrate` if you need to apply them manually. Use `migrate dev` only against a development database, never production. Keep database backups before production migrations.

To run Node outside Docker, start the databases with `docker compose -f docker-compose.yaml -f docker-compose.dev.yaml up -d postgres postgres_test`. Set matching passwords in the host `DATABASE_URL` and `TEST_DATABASE_URL`, then run `npm ci`, `npm run db:generate`, `npm run db:migrate`, and `npm run dev`.

Phone signup and login use phone number + Android ID/iOS IDFV directly, without OTP or a device credential. See [phone contracts and rollout](docs/PHONE_AUTH.md) for endpoints, setup and limitations.

## Authentication and errors

`POST /api/v1/auth/signup` accepts `fullName`, `email`, and `password`. `POST /api/v1/auth/login` accepts `email` and `password`. Both return `{accessToken, tokenType:"Bearer", expiresIn:3600, user:{id,email,fullName}}`. `GET /api/v1/auth/me` requires `Authorization: Bearer <token>`. Auth responses are `Cache-Control: no-store`. Existing accounts may log in with their existing passwords even if those passwords do not meet current signup length rules. Unknown emails use dummy Argon2id verification.

Errors use `{"error":{"code":"VALIDATION_ERROR","message":"Invalid request.","details":[]},"requestId":"uuid"}`. Codes are: `VALIDATION_ERROR` (400), `UNAUTHORIZED`/`INVALID_CREDENTIALS` (401), `NOT_FOUND` (404), `EMAIL_EXISTS`/`ISSUE_CONTENT_CONFLICT` (409), `PAYLOAD_TOO_LARGE` (413), `UNSUPPORTED_MEDIA_TYPE` (415), `RATE_LIMITED` (429, with `Retry-After`), `INTERNAL_ERROR` (500), and `SERVICE_UNAVAILABLE` (503). Invalid media ranges use 416 `RANGE_NOT_SATISFIABLE`. Server error logs contain request ids and safe error codes, not credentials or report contents. Rate limits use process memory, so run a shared limit store before scaling to multiple API processes.

## Optional image optimization utility

`src/image-optimization.js` exports `optimizeImage(bytes, options)` for a future caller to invoke. It accepts a nonempty image `Buffer` and returns JPEG `bytes`, `mimeType`, `width`, `height`, the original file's SHA-256 `checksum`, a 64-bit difference `perceptualHash`, and an advisory `roi` rectangle (`left`, `top`, `width`, `height`) in the oriented original image. The ROI uses local contrast and does not crop the output. It is a heuristic, not object detection.

Options are `maxWidth` and `maxHeight` (default 2000), `maxBytes` (default 300 KiB), `quality` (default 82), `minQuality` (default 30), and `mimeType` for HEIC/HEIF conversion. Pass `cache: createImageOptimizationCache(maxEntries)` to reuse results by source checksum and settings within that cache instance. The cache is in memory and bounded by entry count; it does not persist across processes. Individual helpers `compressAndResizeImage`, `checksumImage`, `perceptualHash`, `hammingDistance`, and `detectImageRoi` are also exported. This utility is not connected to uploads or AI analysis yet.

## Issue upload contract

`POST /api/v1/issues` requires a bearer token and `Idempotency-Key: <clientIssueId>`. Send one `metadata` JSON field and exactly one binary `media:<clientAttachmentId>` field for each declared attachment. IDs are 1–128 ASCII letters, digits, underscore, or hyphen. No client owner, workflow status, file path, waveform, or display name is accepted. At least one nonblank description, photo, or audio note is required. Location alone is insufficient. Location is optional; `pending` cannot upload. Captured locations have coordinates, nonnegative accuracy, and a Unix **millisecond** timestamp. Missing `locationSource` remains null/legacy.

Defaults: 20 photos, 10 audio notes, 15 MiB per photo, 30 MiB per audio note, 200 MiB total multipart body, and 128 KiB metadata. The environment variables in `.env.example` adjust them. Accepted photos are JPEG, PNG, HEIC, and HEIF; accepted audio is AAC in M4A/MP4 (declared `audio/mp4` or `audio/x-m4a`). The server inspects signatures and container structure, hashes each file, and chooses private storage keys. Optional background AI processing converts photos as needed and transcribes audio; see [tap analysis setup and API](AI_ANALYSIS.md). The upload handler does not generate waveforms or probe duration. `durationMs` is client reported and unverified. Device timestamps are preserved as reported and are not proof of event time.

201 means the complete snapshot is committed and retrievable. An identical retry returns 200 with `replayed:true`; a changed snapshot with the same owner and client id returns 409. Multipart ordering, HTTP filenames, and JSON key order do not change the fingerprint. Keep the queued snapshot and its files until success. An edit after upload requires a separately designed API.

Issue reads are owner only: `GET /api/v1/issues?limit=20&cursor=...`, `GET /api/v1/issues/:id`, and `GET /api/v1/issues/:issueId/attachments/:attachmentId/content`. Lists sort by `clientCreatedAt DESC, id DESC`; receipt and retry time do not change order. Audio requests may use `Range: bytes=0-1023`. The media endpoint requires the bearer token and supports 206/416; content URLs are not public.

## Curl examples

Set `API` to your development server and copy a token from a login response:

```bash
API=http://127.0.0.1:8000/api/v1
curl -i "$API/auth/signup" -H 'Content-Type: application/json' \
  -d '{"fullName":"Sam Example","email":"sam@example.com","password":"password123"}'
curl -i "$API/auth/login" -H 'Content-Type: application/json' \
  -d '{"email":"sam@example.com","password":"password123"}'
TOKEN='paste-access-token-here'
```

Text-only issue and identical retry (run the same request twice; first returns 201, second 200):

```bash
META='{"clientIssueId":"1793193119352-190i1858","clientCreatedAt":"2026-10-28T12:00:00.000Z","clientUpdatedAt":"2026-10-28T12:10:00.000Z","description":"Water leaking beside the road","locationStatus":"none","attachments":[]}'
curl -i "$API/issues" -H "Authorization: Bearer $TOKEN" \
  -H 'Idempotency-Key: 1793193119352-190i1858' \
  -F "metadata=$META;type=application/json"
```

Photo, audio, and manually captured location (the fixture paths work from this repository):

```bash
META='{"clientIssueId":"1793193119353-190i1858","clientCreatedAt":"2026-10-28T12:00:00.000Z","clientUpdatedAt":"2026-10-28T12:10:00.000Z","description":"","locationStatus":"captured","locationSource":"manual","location":{"latitude":27.67272,"longitude":85.34395,"accuracy":100,"timestamp":1793188800000},"attachments":[{"clientAttachmentId":"photo-1","kind":"photo","createdAt":"2026-10-28T12:01:00.000Z"},{"clientAttachmentId":"audio-1","kind":"audio","createdAt":"2026-10-28T12:02:00.000Z","durationMs":9500}]}'
curl -i "$API/issues" -H "Authorization: Bearer $TOKEN" \
  -H 'Idempotency-Key: 1793193119353-190i1858' \
  -F "metadata=$META;type=application/json" \
  -F 'media:photo-1=@test/fixtures/photo.jpg;type=image/jpeg' \
  -F 'media:audio-1=@test/fixtures/voice.m4a;type=audio/mp4'
```

Use server ids and the cursor returned by the API:

```bash
curl -i "$API/issues?limit=20" -H "Authorization: Bearer $TOKEN"
curl -i "$API/issues?limit=20&cursor=PASTE_NEXT_CURSOR" -H "Authorization: Bearer $TOKEN"
curl -i "$API/issues/SERVER_ISSUE_UUID" -H "Authorization: Bearer $TOKEN"
curl -i "$API/issues/SERVER_ISSUE_UUID/attachments/SERVER_ATTACHMENT_UUID/content" \
  -H "Authorization: Bearer $TOKEN" -H 'Range: bytes=0-1023' -o sample.m4a
```

## Recovery and tests

Files stream to generated names in staging. The server promotes and syncs them before committing issue rows. A normal failure rolls back the database transaction and removes promoted files. A process crash before commit can leave unreferenced files; a crash after commit leaves a complete issue that an identical retry can acknowledge. The cleanup command excludes all storage keys referenced by committed attachments and only considers files older than 24 hours. Stop API writers before running it:

```bash
docker compose stop api
docker compose run --rm --no-deps api npm run uploads:cleanup
docker compose run --rm --no-deps api npm run uploads:cleanup -- --delete
docker compose up -d api
```

The first cleanup command is a dry run. Back up the database and upload volume together. If committed media is missing, reads and retries return 503 until storage is restored.

Run real PostgreSQL integration tests (the test database is separate and uses temporary storage):

```bash
docker compose -f docker-compose.yaml -f docker-compose.dev.yaml up -d api postgres_test
docker compose -f docker-compose.yaml -f docker-compose.dev.yaml exec api npm test
```

`npm test` applies migrations to `TEST_DATABASE_URL` before running tests. Parser, metadata, and media checks can also run without PostgreSQL via `npm run test:unit`. The optional development seed is `npm run seed:dev` with `SEED_FULL_NAME`, `SEED_EMAIL`, and `SEED_PASSWORD` set in the environment. In Compose, pass them with `docker compose exec -e SEED_FULL_NAME='Name' -e SEED_EMAIL='email@example.com' -e SEED_PASSWORD='your-local-password' api npm run seed:dev`. It never overwrites existing accounts and refuses `NODE_ENV=production`. Older `reports` and `media` tables remain for data preservation, but their public routes are retired.
# NWASH_Backend

## Superadmin workspace

The backend serves a responsive admin dashboard at `/admin/` (the root URL redirects there). It includes record and evidence totals, search by description, client/server id or submitter, photo/audio/text filters, upload-date and location filters, pagination, and a detail drawer with submitter information, original photos, playable audio, downloads, and map links. It reads uploaded issues across all users; the retired legacy report tables remain unchanged. No frontend build or separate server is required. Assets and the Manrope font are served locally.

To create the first superadmin, run this in an interactive terminal:

```bash
npm run admin:setup
```

Enter an email, name, and password when prompted. Password entry is hidden. For an existing email account, enter its current password; the command grants access without resetting credentials. It creates a new email/password account when the email does not exist and writes its email into `SUPERADMIN_EMAILS` in the local `.env`, preserving existing entries. Existing phone accounts need an email and password before they can use the admin login. The setup command uses the configured `DATABASE_URL` and does not change existing passwords.

For production Compose, run setup in a temporary container. The account is saved in PostgreSQL, but the command's `.env` edit is local to that temporary container. Add the email to `SUPERADMIN_EMAILS` in the **host** `.env` yourself (preserving other authorized addresses), then recreate the API to load it:

```bash
docker compose run --rm api npm run admin:setup
docker compose up -d --no-deps --force-recreate api
```

For a local Node process, restart it after setup. Open `http://localhost:8000/admin/` (or your configured host/port) and sign in with the configured email and password. Additional existing email/password accounts can be authorized by adding their addresses to the comma-separated `SUPERADMIN_EMAILS` setting, then recreating/restarting the API. An empty allowlist disables all admin logins. Public signup cannot set admin permissions.

Admin sessions use a separate JWT audience and an HttpOnly, SameSite=Strict cookie scoped to `/admin`, expire after one hour, and are revoked on logout. Every admin data and media request rechecks the allowlist, disabled-account state, and session. Mobile tokens are not accepted by admin routes. JSON-only, same-origin state changes, login rate limits, a content security policy, and private/no-store responses protect the workspace. Set `ADMIN_COOKIE_SECURE=true` when serving over HTTPS; production defaults to secure cookies unless explicitly overridden with `false`. Set trusted proxy hops correctly when TLS terminates at a reverse proxy.

For non-interactive provisioning, `SUPERADMIN_SETUP_EMAIL`, `SUPERADMIN_SETUP_NAME`, and `SUPERADMIN_SETUP_PASSWORD` can be supplied to `npm run admin:setup` through a secret manager or environment. Do not commit credentials. To revoke access, remove the email from `SUPERADMIN_EMAILS` and recreate/restart the API.

The PostgreSQL admin integration tests are included in `npm test`, or run `npm run test:prepare` followed by `node --test test/admin.test.js` for focused validation.

## Account approval

New registrations need admin approval to upload. Existing accounts migrate to approved; disabled accounts stay disabled. Use **Users** in the existing admin dashboard to review accounts. See [approval API and deployment guide](./APPROVAL_API.md) for contracts, curl examples, migration/rollback and audit retention.

## AI tap assessments

Enable background photo analysis, audio transcription, independent description/audio summaries, and combined recommendations using the server settings in `.env.example`. Results appear in the admin record drawer and `issue.analysis` in the mobile API. See [setup, response fields, retry behavior and media limits](AI_ANALYSIS.md). Processing is off by default; enabling it also queues existing records and incurs provider usage.
