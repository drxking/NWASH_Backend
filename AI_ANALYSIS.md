# Tap condition analysis

The backend analyzes each issue's photos, transcribes audio notes, and creates independent short written-description and audio summaries. Owners receive results through the existing issue API; admins see them in the record drawer. The mobile application must render the `issue.analysis` field.

## Setup

1. Apply migrations with `npm run db:migrate` and generate the Prisma client with `npm run db:generate` for direct Node deployments. The production image generates the client during build and applies migrations during startup.
2. Set `OPENAI_API_KEY` in the server environment and `AI_ENABLED=true`. Never put the key in the mobile app. Defaults: `AI_MODEL=gpt-5-nano` for vision/structured text; `AI_TRANSCRIPTION_MODEL=gpt-transcribe` for transcription. Analysis models must support image inputs and strict structured outputs through the Responses API.
3. Restart the API. Compose passes these settings into the API container; rebuild when deploying this code.

**Enabling AI also processes existing records.** The migration queues all existing issues. Each photo, audio note and combined assessment can incur provider charges. Without `AI_ENABLED=true`, queued records remain pending and no provider calls run.

`AI_TIMEOUT_MS` (120000) bounds each provider request. `AI_POLL_MS` (5000) controls polling. `AI_MAX_ATTEMPTS` (3) bounds attempts. Each API process handles one record at a time. PostgreSQL atomic claims and renewable leases recover interrupted jobs. Temporary network/provider errors and invalid/incomplete output retry with exponential delays capped at five minutes. Saved photo findings are reused when retrying with the same models. A crash before progress is saved can cause a repeated provider call.

## API result

201/200 upload responses acknowledge storage; analysis runs asynchronously. Poll the owner-authorized `GET /api/v1/issues/:id` for results. Issue lists and admin record endpoints expose the same analysis object. Original upload snapshots and idempotency fingerprints remain independent of analysis.

```json
{
  "analysis": {
    "status": "completed",
    "error": null,
    "analyzedAt": "2026-12-06T12:00:00.000Z",
    "result": {
      "schemaVersion": 3,
      "model": "gpt-5-nano",
      "transcriptionModel": "gpt-transcribe",
      "descriptionSummary": "The submitter reports a broken handle.",
      "audioSummary": "The speaker reports intermittent supply.",
      "fields": {
        "tapNumber": "1",
        "ownerName": null,
        "contactNumber": null,
        "wardNumber": "4",
        "tapType": "Yard",
        "meteredConnection": null,
        "householdsServed": null,
        "householdsWithToilet": null,
        "malePopulation": null,
        "femalePopulation": null,
        "flowCondition": null,
        "supplyHours": null,
        "waterTankAvailable": null,
        "tapWaterQuality": null,
        "earthquakeEffect": null,
        "complaintsThisYear": null,
        "leakagesThisYear": null,
        "remarks": null,
        "tapCondition": "poor",
        "sanitaryCondition": "fair"
      },
      "coordinates": { "latitude": 27.7169995, "longitude": 87.3795675 },
      "photos": [{
        "attachmentId": "server-photo-uuid",
        "tapCondition": { "status": "poor" },
        "sanitaryCondition": { "status": "fair" }
      }],
      "errors": []
    }
  }
}
```

States: `pending`, `processing`, `completed`, `partial` (some evidence failed), and `failed` (provider/configuration failure or exhausted retries). `result` starts as null. Intermediate/failed results may contain photo ratings while summaries remain null. `analyzedAt` records the latest finished assessment and can refer to the previous partial result during retry. Safe error codes appear in `analysis.error` or attachment-linked `result.errors`; provider response bodies are not stored or logged.

`descriptionSummary` uses only the written description; `audioSummary` uses only successful transcripts. Absent/blank sources yield null. Each summary is limited to 1–3 lines and 50 words and is always written in English, translating Nepali or other source languages. Photos are resized/compressed to at most 300 KB before vision analysis. Photo conditions use five stages: `excellent`, `good`, `fair`, `poor`, or `critical`, with `unknown` when evidence is insufficient. Photos may show different taps, so retain their individual attachment ids and ratings.

`fields` contains the report details shown in the admin table. Every key is present, and missing or conflicting claims are `null` (displayed as **Not found**). These values come only from explicit written or transcribed statements. `tapCondition` and `sanitaryCondition` use a usable photo rating first; if photos do not establish a condition, they use an explicitly reported condition from text or audio. When photo ratings disagree, the result lists them by photo. `coordinates` comes only from the captured location field, never from text, audio, or images. The table reads the original issue location directly. Account profile details and upload timestamps do not fill missing report fields.

The new migration queues completed and partial v2 analyses for field extraction. Matching photo findings are reused, but the structured text/audio request is run again when AI is enabled.

Admins use **Refresh results** to check progress and **Retry analysis** to queue failed/partial assessments. The retry endpoint is `POST /admin/api/records/:id/analysis/retry`, with same-origin JSON and the existing admin cookie. It returns 202, rejects other states with 409, returns 503 when AI is disabled, and allows ten requests per admin per minute. Mobile users cannot trigger paid reanalysis. Upload replays do not create another job.

## Media and interpretation

Uploaded photos are limited to 1.5 MB. JPEG/PNG/HEIC/HEIF files are resized and JPEG-compressed in memory to at most 300 KB before being sent as private base64 inputs; originals remain intact. Conversion/compression errors produce `IMAGE_CONVERSION_FAILED` or `IMAGE_COMPRESSION_FAILED`. Uploaded AAC/M4A audio is limited to 10 MB and transcribed in its original language. Automatic audio splitting/compression is not included; record shorter notes to stay within this limit.

Prompts treat text, speech and image text as untrusted evidence. They attribute reported claims, retain contradictions and acknowledge missing evidence. AI observations require human review. Photos cannot establish water potability, pathogens, chemical contamination or internal pipe condition; field inspection and laboratory testing are required.

When enabled, descriptions and original media are sent to OpenAI; summary calls include transcripts and photo findings. Account identity and location coordinates are excluded from prompts. Responses requests use `store:false`, which does not override other provider retention policies. Configure your deployment's disclosures and provider data settings accordingly.

Implementation references: official OpenAI [image inputs](https://developers.openai.com/api/docs/guides/images-vision), [structured outputs](https://developers.openai.com/api/docs/guides/structured-outputs), and [file transcription](https://developers.openai.com/api/docs/guides/speech-to-text).

Tests use mocked provider responses and a separate PostgreSQL database, without live API charges.
