#!/usr/bin/env bash
# Interactive mobile-style upload. Requires Bash, curl and jq.
set -euo pipefail

for dependency in curl jq; do
  command -v "$dependency" >/dev/null 2>&1 || { printf 'Required command missing: %s\n' "$dependency" >&2; exit 1; }
done

read -r -p "API URL [${API_BASE_URL:-http://localhost:8001/api/v1}]: " api
api="${api:-${API_BASE_URL:-http://localhost:8001/api/v1}}"
api="${api%/}"
[[ "$api" =~ ^https?:// ]] || { printf 'API URL must start with http:// or https://.\n' >&2; exit 1; }

read -r -p 'Image path (JPEG, PNG, HEIC or HEIF; Enter to skip): ' image
read -r -p 'Audio path (AAC in M4A/MP4; Enter to skip): ' audio
read -r -p 'Description (optional): ' description
if [[ -z "$image" && -z "$audio" && ! "$description" =~ [^[:space:]] ]]; then
  printf 'Provide an image, audio file or description.\n' >&2
  exit 1
fi

# Expand ~/ and make paths absolute, without evaluating shell expressions.
normalize_path() {
  local path="$1"
  if [[ "$path" == '~/'* ]]; then path="$HOME/${path:2}"; fi
  if [[ "$path" != /* ]]; then path="$PWD/$path"; fi
  [[ -f "$path" && -r "$path" ]] || { printf 'File is missing or unreadable: %s\n' "$path" >&2; return 1; }
  printf '%s' "$path"
}
image_mime=''
if [[ -n "$image" ]]; then
  image="$(normalize_path "$image")"
  case "${image##*.}" in
    jpg|jpeg|JPG|JPEG) image_mime=image/jpeg ;;
    png|PNG) image_mime=image/png ;;
    heic|HEIC) image_mime=image/heic ;;
    heif|HEIF) image_mime=image/heif ;;
    *) printf 'Unsupported image extension. Use JPEG, PNG, HEIC or HEIF.\n' >&2; exit 1 ;;
  esac
fi
if [[ -n "$audio" ]]; then
  audio="$(normalize_path "$audio")"
  case "${audio##*.}" in
    m4a|mp4|M4A|MP4) ;;
    *) printf 'Audio must be AAC in an M4A/MP4 container.\n' >&2; exit 1 ;;
  esac
fi

work_dir="$(mktemp -d)"
trap 'rm -rf -- "$work_dir"' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# ACCESS_TOKEN can be supplied by the caller. Otherwise paste one or log in.
token="${ACCESS_TOKEN:-}"
if [[ -z "$token" ]]; then
  read -r -s -p 'Mobile access token (Enter to log in with email/password): ' token
  printf '\n'
fi
if [[ -z "$token" ]]; then
  read -r -p 'Email: ' email
  read -r -s -p 'Password: ' password
  printf '\n'
  jq -n --arg email "$email" --arg password "$password" '{email:$email,password:$password}' > "$work_dir/login.json"
  unset password
  if ! curl --silent --show-error --fail-with-body --connect-timeout 10 --max-time 30 \
    "$api/auth/login" -H 'Content-Type: application/json' \
    --data-binary "@$work_dir/login.json" -o "$work_dir/login-response.json"; then
    cat "$work_dir/login-response.json" 2>/dev/null || true
    exit 1
  fi
  token="$(jq -er '.accessToken | select(type == "string" and length > 0)' "$work_dir/login-response.json")"
  rm -f -- "$work_dir/login.json" "$work_dir/login-response.json"
fi

client_id="laptop-$(date +%s)-${RANDOM}-${RANDOM}"
now="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
jq -n --arg id "$client_id" --arg now "$now" --arg description "$description" \
  --arg image "$image" --arg audio "$audio" '{
    clientIssueId:$id, clientCreatedAt:$now, clientUpdatedAt:$now,
    description:$description, locationStatus:"none",
    attachments: ([if $image != "" then {clientAttachmentId:"photo-1",kind:"photo",createdAt:$now} else empty end]
      + [if $audio != "" then {clientAttachmentId:"audio-1",kind:"audio",createdAt:$now} else empty end])
  }' > "$work_dir/metadata.json"

# Quote multipart file paths so spaces, commas and semicolons remain literal.
form_file() {
  local path="$1"
  path="${path//\\/\\\\}"
  path="${path//\"/\\\"}"
  printf '@"%s";type=%s' "$path" "$2"
}
parts=(--form "metadata=<$work_dir/metadata.json;type=application/json")
if [[ -n "$image" ]]; then parts+=(--form "media:photo-1=$(form_file "$image" "$image_mime")"); fi
if [[ -n "$audio" ]]; then parts+=(--form "media:audio-1=$(form_file "$audio" audio/mp4)"); fi

printf 'Uploading record %s…\n' "$client_id"
if ! http_status="$(curl --silent --show-error --fail-with-body --connect-timeout 10 --max-time 300 \
  "$api/issues" -H "Authorization: Bearer $token" -H "Idempotency-Key: $client_id" \
  "${parts[@]}" --output "$work_dir/response.json" --write-out '%{http_code}')"; then
  printf 'Upload failed (HTTP %s).\n' "${http_status:-unknown}" >&2
  cat "$work_dir/response.json" 2>/dev/null || true
  printf '\nThe account must be approved to upload.\n' >&2
  exit 1
fi
printf 'Upload successful (HTTP %s).\n' "$http_status"
jq . "$work_dir/response.json"
issue_id="$(jq -er '.issue.id' "$work_dir/response.json")"
printf '\nAI analysis runs in the background. Record URL: %s/issues/%s\n' "$api" "$issue_id"
