# Tap condition analysis

The backend analyzes each issue's photos, transcribes audio notes, and creates independent written-description and audio summaries, plus a combined summary and recommendations. Owners receive results through the existing issue API; admins see them in the record drawer. The mobile application must render the new `issue.analysis` field.

## Setup

1. Apply migrations with `npm run db:migrate` and generate the Prisma client with `npm run db:generate` for direct Node deployments. The production image generates the client during build and applies migrations during startup.
2. Set `OPENAI_API_KEY` in the server environment and `AI_ENABLED=true`. Never put the key in the mobile app. Defaults: `AI_MODEL=gpt-5-nano` for vision/structured text; `AI_TRANSCRIPTION_MODEL=gpt-transcribe` for transcription. Analysis models must support image inputs and strict structured outputs through the Responses API.
3. Restart the API. Compose passes these settings into the API container; rebuild when deploying this code.

**Enabling AI also processes existing records.** The migration queues all existing issues. Each photo, audio note and combined assessment can incur provider charges. Without `AI_ENABLED=true`, queued records remain pending and no provider calls run.

`AI_TIMEOUT_MS` (120000) bounds each provider request. `AI_POLL_MS` (5000) controls polling. `AI_MAX_ATTEMPTS` (3) bounds attempts. Each API process handles one record at a time. PostgreSQL atomic claims and renewable leases recover interrupted jobs. Temporary network/provider errors and invalid/incomplete output retry with exponential delays capped at five minutes. Saved photo findings/transcripts are reused when retrying with the same models. A crash before progress is saved can cause a repeated provider call.

## API result

201/200 upload responses acknowledge storage; analysis runs asynchronously. Poll the owner-authorized `GET /api/v1/issues/:id` for results. Issue lists and admin record endpoints expose the same analysis object. Original upload snapshots and idempotency fingerprints remain independent of analysis.

```json
{
  "analysis": {
    "status": "completed",
    "error": null,
    "analyzedAt": "2026-12-06T12:00:00.000Z",
    "result": {
      "schemaVersion": 1,
      "model": "gpt-5-nano",
      "transcriptionModel": "gpt-transcribe",
      "descriptionSummary": "The submitter reports a broken handle.",
      "audioSummary": "The speaker reports intermittent supply.",
      "overallSummary": "A photo shows corrosion; the submitter also reports damage and supply interruptions.",
      "photos": [{
        "attachmentId": "server-photo-uuid",
        "tapVisible": true,
        "tapCondition": { "status": "poor", "observations": ["Visible corrosion"] },
        "sanitaryCondition": { "status": "needs_attention", "observations": ["Standing water near the base"] },
        "limitations": ["Flow cannot be determined from a still image."]
      }],
      "transcripts": [{ "attachmentId": "server-audio-uuid", "text": "Original-language transcript" }],
      "recommendations": ["Inspect the handle and drainage."],
      "limitations": ["Water quality has not been tested."],
      "errors": [],
      "waterSafety": "Not determined. Visual observations and reports cannot establish drinking-water safety."
    }
  }
}
```

States: `pending`, `processing`, `completed`, `partial` (some evidence failed), and `failed` (provider/configuration failure or exhausted retries). `result` starts as null. Intermediate/failed results may contain photos/transcripts while summaries remain null. `analyzedAt` records the latest finished assessment and can refer to the previous partial result during retry. Safe error codes appear in `analysis.error` or attachment-linked `result.errors`; provider response bodies are not stored or logged.

`descriptionSummary` uses only the written description; `audioSummary` uses only successful transcripts. Absent/blank sources yield null. Transcripts retain their original language; summaries are requested in English. Photo conditions are `good`, `needs_attention`, `poor`, or `unknown`. No visible tap forces an unknown tap condition. Photos may show different taps, so retain their individual attachment ids and findings.

Admins use **Refresh results** to check progress and **Retry analysis** to queue failed/partial assessments. The retry endpoint is `POST /admin/api/records/:id/analysis/retry`, with same-origin JSON and the existing admin cookie. It returns 202, rejects other states with 409, returns 503 when AI is disabled, and allows ten requests per admin per minute. Mobile users cannot trigger paid reanalysis. Upload replays do not create another job.

## Media and interpretation

JPEG/PNG files are sent as private base64 inputs. HEIC/HEIF files are converted in memory to JPEG; originals remain intact. Conversion errors produce `IMAGE_CONVERSION_FAILED`. AAC/M4A audio is transcribed in its original language. Files above the provider's 25 MB limit remain uploaded but produce `AUDIO_TOO_LARGE_FOR_TRANSCRIPTION` and a partial assessment. Automatic audio splitting/compression is not included; record shorter notes to stay within this limit.

Prompts treat text, speech and image text as untrusted evidence. They attribute reported claims, retain contradictions and acknowledge missing evidence. AI observations require human review. Photos cannot establish water potability, pathogens, chemical contamination or internal pipe condition; field inspection and laboratory testing are required.

When enabled, descriptions and original media are sent to OpenAI; summary calls include transcripts and photo findings. Account identity and location coordinates are excluded from prompts. Responses requests use `store:false`, which does not override other provider retention policies. Configure your deployment's disclosures and provider data settings accordingly.

Implementation references: official OpenAI [image inputs](https://developers.openai.com/api/docs/guides/images-vision), [structured outputs](https://developers.openai.com/api/docs/guides/structured-outputs), and [file transcription](https://developers.openai.com/api/docs/guides/speech-to-text).

Tests use mocked provider responses and a separate PostgreSQL database, without live API charges.
