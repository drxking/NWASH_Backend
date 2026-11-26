# Account approval and user management

New phone/device and legacy signups receive a normal session with `user.approvalStatus: "pending"`. Login, rotating refresh and `GET /api/v1/auth/me` return the current durable status. Clients cannot set approval fields. Phone normalization, atomic first-device binding and unknown-device rejection are unchanged. Pending/rejected users may sign in and keep local work. Only approved users may upload; disabled accounts are independently denied authentication.

## Upload authorization

`POST /api/v1/issues` checks the current database user before parsing multipart or writing files. Pending/rejected requests return exactly:

```http
HTTP/1.1 403 Forbidden
Content-Type: application/json
Cache-Control: no-store
```

```json
{"code":"ACCOUNT_NOT_APPROVED","message":"This account is not approved to upload records.","approvalStatus":"pending"}
```

The status is `rejected` for rejected users. Approval is also checked inside the issue transaction, after file promotion/durability checks and immediately before issue insertion, using a user-row `FOR UPDATE` lock held until commit. Admin updates lock the same row. A rejection that commits before final authorization prevents insertion and rolls back promoted files; an upload that obtains the final lock first commits before the rejection can commit. Existing and concurrent idempotent retries also check current approval. No idempotency row is consumed by a denial: this backend uses the unique owner/client issue key on the issue itself. Ownership always comes from authentication. Owner history and media reads remain available after rejection. The legacy reports route and bulk/restore routes are unavailable; there is only one issue-ingestion route. Any future ingestion route must use the same pre-parse and locked final checks.

## Existing admin dashboard and API

Open `/admin/`, sign in, and choose **Users**. The view starts with pending users, supports all approval statuses and cursor pagination, shows profile, signup and review details, and provides a review dialog with an optional reason. Disabled-account state is shown separately. This is approval management; the form cannot alter roles or device bindings.

The existing superadmin model is the `SUPERADMIN_EMAILS` allowlist and a separate JWT audience inside an HttpOnly cookie. Use the existing admin login, not a mobile bearer token. All users are visible to superadmins under the existing global visibility policy. Nonexistent/malformed target IDs return 404 only after authorization. Valid admin-audience sessions lacking the allowlisted role get 403; missing/invalid admin credentials get 401. Mobile tokens never grant admin access (401). No second admin identity system or mobile UI is added.

- `POST /admin/api/login`: existing email/password login; sets `nwash_admin` cookie scoped to `/admin`.
- `GET /admin/api/users?approvalStatus=pending&limit=20&cursor=...`: omit status for all users; limit 1–100 (default 20). Returns `{users, nextCursor}` ordered by signup time/ID descending. Pass the opaque next cursor unchanged. Profiles contain ID, full name, email/phone, address, createdAt, disabledAt and approval fields; no sessions, secrets or device identifiers.
- `PATCH /admin/api/users/:userId/approval`: JSON `{ "approvalStatus": "approved" | "rejected", "reason"?: "..." }`. Reason accepts up to 2,000 Unicode characters; blank becomes null. Unknown fields and invalid bodies return 400. Returns `{user}`. Each accepted request, including a repeated status, atomically updates review metadata and appends an audit event.

Admin state changes require same-origin JSON (cross-origin requests get 403). User-management requests are limited to 120 per authenticated administrator per minute per server process; 429 includes `Retry-After` in seconds. Existing admin login limits still apply. Use ingress limits for a multi-instance global cap. Approval status is never trusted from access-token claims, so changes take effect for existing sessions.

## Exact curl walkthrough

Requires `curl` and `jq`. These examples use local HTTP with `ADMIN_COOKIE_SECURE=false`; use HTTPS and secure cookies in production. Use a fresh phone number and its bound device for signup. The admin account must already be provisioned through `npm run admin:setup` and included in `SUPERADMIN_EMAILS`.

```bash
BASE=http://localhost:8000
# Normal pending signup. Session tokens are captured without printing them.
SESSION=$(curl --fail-with-body -sS "$BASE/api/v1/auth/signup" \
  -H 'Content-Type: application/json' \
  --data '{"fullName":"Sam Example","phoneNumber":"+9779812345678","address":"Kathmandu","device":{"platform":"android","identifierType":"android_id","identifier":"abcdef1234567890"}}')
USER_ID=$(printf '%s' "$SESSION" | jq -r '.user.id')
TOKEN=$(printf '%s' "$SESSION" | jq -r '.accessToken')
printf '%s' "$SESSION" | jq '.user' # approvalStatus: pending

# Sign in with a provisioned superadmin. Cookie jar is a credential: protect it.
read -r -p 'Admin email: ' ADMIN_EMAIL
read -r -s -p 'Admin password: ' ADMIN_PASSWORD
printf '\n'
umask 077
COOKIE_JAR=$(mktemp)
jq -n --arg email "$ADMIN_EMAIL" --arg password "$ADMIN_PASSWORD" \
  '{email:$email,password:$password}' | \
  curl --fail-with-body -sS -c "$COOKIE_JAR" "$BASE/admin/api/login" \
    -H 'Content-Type: application/json' --data-binary @-
unset ADMIN_PASSWORD

# Pending-user review queue.
curl --fail-with-body -sS -b "$COOKIE_JAR" \
  "$BASE/admin/api/users?approvalStatus=pending&limit=20"

# Admin approval, with audit reason.
curl --fail-with-body -sS -b "$COOKIE_JAR" -X PATCH \
  "$BASE/admin/api/users/$USER_ID/approval" -H 'Content-Type: application/json' \
  --data '{"approvalStatus":"approved","reason":"Profile reviewed"}'

# Reject to demonstrate denied uploads using the same mobile session.
curl --fail-with-body -sS -b "$COOKIE_JAR" -X PATCH \
  "$BASE/admin/api/users/$USER_ID/approval" -H 'Content-Type: application/json' \
  --data '{"approvalStatus":"rejected","reason":"Needs further verification"}'
METADATA='{"clientIssueId":"approval-example-1","clientCreatedAt":"2026-11-26T10:00:00.000Z","clientUpdatedAt":"2026-11-26T10:00:00.000Z","description":"Water leak near the public tap","locationStatus":"none","attachments":[]}'
# Expected 403 ACCOUNT_NOT_APPROVED, approvalStatus rejected; no files or issue written.
curl -i -sS "$BASE/api/v1/issues" -H "Authorization: Bearer $TOKEN" \
  -H 'Idempotency-Key: approval-example-1' --form-string "metadata=$METADATA"

# Approve again; account ID, device and token stay the same.
curl --fail-with-body -sS -b "$COOKIE_JAR" -X PATCH \
  "$BASE/admin/api/users/$USER_ID/approval" -H 'Content-Type: application/json' \
  --data '{"approvalStatus":"approved","reason":"Verification completed"}'
# Expected 201. Repeat this exact request for 200 with replayed:true.
curl -i -sS "$BASE/api/v1/issues" -H "Authorization: Bearer $TOKEN" \
  -H 'Idempotency-Key: approval-example-1' --form-string "metadata=$METADATA"
rm "$COOKIE_JAR"
unset TOKEN SESSION
```

## Migration, deployment and rollback

Use the supported Node 24 runtime and PostgreSQL. Back up the database and uploaded files. Drain uploads and stop old application instances before enabling this feature: an old instance cannot enforce approvals. Run `npm ci`, `npm run db:generate`, then `npm run db:migrate` against the deployment database before starting the new code. The migration takes a user-table lock; schedule a maintenance window appropriate to table size. It adds the enum/non-null column, backfills every existing user to approved, then sets the default for future users to pending in one transaction. Existing disabledAt values, stable IDs, issue ownership, uploads, device bindings and refresh sessions are untouched. Backfilled users have null review metadata because no admin review occurred. Existing accounts are not auto-approved again on later deployments.

Keep `DATABASE_URL`, `JWT_SECRET`, `JWT_ISSUER`, `JWT_AUDIENCE`, device HMAC keys/version and upload storage unchanged. Preserve `SUPERADMIN_EMAILS`, use `ADMIN_COOKIE_SECURE=true` and HTTPS in production, and configure `TRUST_PROXY_HOPS` only for trusted proxies. No new deployment secret or auto-approval switch is introduced. New admin accounts created by the existing setup command also start pending; admin access is separately authorized and remains available to review users. Verify pending denials, admin access, an approved upload and readiness before reopening traffic.

For code-only rollback, retaining the additive columns is safest for data preservation, but old code does not enforce approval: keep uploads blocked at ingress until enforcement is restored. For a full schema rollback, stop all writers, export approval fields and `approval_audits`, then apply `prisma/migrations/20261126000000_user_approval/rollback.sql` using your PostgreSQL deployment tooling. It drops approval metadata and audit data only; original accounts/records/sessions remain. Reconcile Prisma migration history through the deployment's reviewed recovery procedure before deploying forward again. Do not rerun the backfill on existing approval decisions.

## Audit retention

`approval_audits` stores actor ID, target ID, old/new status, reason, timestamp and request ID in the same transaction as the approval change. Audit rows intentionally have no cascading user foreign keys. They survive account removal, and there is no API or scheduled job to delete or modify them. Default retention is indefinite; include the table in protected database backups and restrict database write access. If an organization requires a shorter retention period, archive and purge through its reviewed database retention process. Avoid secrets in reasons. Request logs contain request IDs/routes/status only, never tokens or device identifiers.

## Verification

Run `npm test` with a separate `TEST_DATABASE_URL`; it applies migrations only to that database. The suite includes migration/backfill/rollback preservation, phone/device and legacy sessions, admin authorization and throttling, audit fields, approval changes on login/refresh/profile, denied uploads without state, idempotent retries, retained owner history, and a real rejection after file promotion but before issue commit. Existing upload, media, device and authentication tests also run.
