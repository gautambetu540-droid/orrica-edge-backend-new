# Voice screening rollout

The feature starts disabled. An administrator uses an existing ATS candidate to generate a 72-hour invitation. The candidate uses the link without an account. The recording goes to a dedicated Drive folder. The assigned recruiter records the decision in Voice Screening. ATS stages remain under the existing workflow.

## Staging environment

Use a schema-only Neon branch or an isolated PostgreSQL database and synthetic candidate accounts. Apply the additive voice migration there first. Create a dedicated folder named **Voice Screenings** under a private **Orrica Edge** folder. Use a staging-only folder and OAuth grant for testing. Both the parent and dedicated folder must have restricted access. The connected Drive account must own the dedicated folder. For a per-file OAuth grant, make sure the app created or was granted access to the folder.

| Setting | Use |
| --- | --- |
| `VOICE_SCREENING_ENABLED` | Set to `true` only on the environment being tested or deliberately enabled. |
| `VOICE_SCREENING_PUBLIC_ORIGIN` | Exact browser origin. The default is `https://www.orricaedge.com`. Add the verified staging origin to the API CORS allowlist when applicable. |
| `VOICE_SCREENING_DRIVE_FOLDER_ID` | ID of the dedicated private folder. |
| `GOOGLE_DRIVE_CLIENT_ID`, `GOOGLE_DRIVE_CLIENT_SECRET`, `GOOGLE_DRIVE_REFRESH_TOKEN` | Existing backend OAuth configuration. Keep these values in the hosting secret store. |
| `VOICE_SCREENING_MAX_DURATION` | Maximum allowed profile duration in seconds. Default 180. Profiles default to 60 seconds. |
| `VOICE_SCREENING_MAX_FILE_SIZE` | Maximum upload in bytes. Default 6 MiB. |
| `VOICE_SCREENING_RETENTION_DAYS` | Recording and assessment retention. Default 30 days, configurable from 1 to 90. |
| `VOICE_SCREENING_WORKER_SECRET` | Random secret of at least 32 characters. Use the same value in the protected scheduler secret. |
| `VOICE_SCREENING_SHEET_ID` | Optional restricted spreadsheet ID. Leave unset until staging verifies Sheets access. |
| `VITE_VOICE_SCREENING_ENABLED` | Show the frontend staff navigation when set to `true`. |
| `VITE_VOICE_SCREENING_API_BASE_URL` | Optional staging API base, including its `/api/v1` prefix. |

The feature requires PostgreSQL and an explicitly configured production JWT access secret of at least 32 characters. Keep provider, database and OAuth secrets out of Vercel's public build variables.

## Analysis and maintenance

Manual review is available immediately after a successful upload. Keep `VOICE_SCREENING_AI_ENABLED` unset until Orrica Edge approves a contracted private processor with suitable retention and deletion terms. The unpaid Gemini API prohibits submission of personal data under its current terms.

The optional processor reads a single authenticated JSON POST. It receives a base64 recording with its MIME type, screening prompts, rubric and scoring instructions. It must return the JSON structure enforced by `src/services/voiceScreening/assessment.ts`, honor the `Idempotency-Key` header and avoid storing audio or returning sensitive inferences. Configure its exact HTTPS URL in `VOICE_SCREENING_AI_ENDPOINT`, display name in `VOICE_SCREENING_APPROVED_PROCESSOR` and bearer credential in `VOICE_SCREENING_AI_TOKEN`. Consent binds to the configured processor. A provider change requires a fresh candidate recording and consent. Verify the provider independently with synthetic audio before enabling it.

For a Gemini connectivity check, use the separate Render staging service on `feature/voice-screening`. Confirm the staging key's project is on free quota and that any exposed key was revoked. Add `GEMINI_API_KEY` in the staging secret store, set `VOICE_SCREENING_QA_SERVICE_ID` to that exact staging service ID and set `VOICE_SCREENING_GEMINI_SMOKE_APPROVED=true` there. After a staging deploy, send a POST to `/api/v1/voice-screening/internal/synthetic-gemini` authenticated with the staging `VOICE_SCREENING_WORKER_SECRET` as a bearer token. The route sends a fixed computer-generated speech fixture from this repo to Gemini 3.5 Flash-Lite. It returns validation status and a score or a bounded error code. It caches the first result in the running process. Remove the approval flag or suspend staging when verification finishes. The diagnostic has no access to candidate audio.

The GitHub Actions schedule calls the maintenance endpoint every two hours on the default branch after the repository variable `VOICE_SCREENING_WORKER_URL` and secret `VOICE_SCREENING_WORKER_SECRET` are set. The workflow has a manual dispatch option. A run handles at most one external assessment and three deletions, and can batch-update the optional Sheet. Render cold starts and GitHub scheduling delays may extend processing time. Expired recordings become unavailable through the ATS even if Drive deletion is waiting for maintenance. Monitor the backlog and check deletion after the first scheduled run. For an isolated environment, call that environment's HTTPS maintenance endpoint with its own bearer secret.

For Sheets, create a restricted spreadsheet with a tab named **Voice Screenings**. Enable the Google Sheets and Drive APIs in the Google Cloud project that owns the OAuth client. The connector must both edit the file and read its Drive permission types. If the existing grant cannot do both, use a separate OAuth client and grant offline access for a dedicated Google account. Start with `https://www.googleapis.com/auth/drive.file` and create or open the staging spreadsheet through the app to grant per-file access. If the chosen flow cannot grant per-file access, verify the required Sheets edit and Drive metadata scopes for that dedicated account. Save the OAuth client ID, client secret and refresh token as `VOICE_SCREENING_SHEETS_CLIENT_ID`, `VOICE_SCREENING_SHEETS_CLIENT_SECRET` and `VOICE_SCREENING_SHEETS_REFRESH_TOKEN`, then set `VOICE_SCREENING_SHEET_ID` and run maintenance against synthetic data before enabling reporting. Leave the existing `GOOGLE_DRIVE_*` settings in place. Sheets stores recruiting data and a limited feedback summary. Google version history and exports may retain copies after a row is cleared.

## Release and rollback

1. Get approval before any production migration, merge or live deployment. Confirm the actual Render build command, because the repository build can invoke `prisma migrate deploy`.
2. Review pending migration status and confirm the database target. Apply only the approved additive deployment with the correct production branch selected. Deploy backend and frontend with feature flags disabled. Verify health, jobs, admin authentication and resume upload/download with synthetic fixtures.
3. Configure the private folder and maintenance credentials. Verify staging playback, deletion and a scheduled run. Enable the backend and then staff navigation. Start with manual review. Set an alert/check for retention jobs if the first scheduled run does not complete.
4. For an incident, disable the frontend flag, revoke access to the affected recording folder if necessary, and disable the backend flag if exposure or errors persist. Stop the scheduler or disable its URL when backend service is rolled back. Disabling the backend also pauses scheduled deletion, so track expiring files and perform approved deletion during the pause. Roll back application builds if necessary and retain the additive schema for recovery.

## Universal public link (manual review)

The separate `VOICE_SCREENING_UNIVERSAL_ENABLED=true` switch permits anonymous submissions at `/voice-screening` only after the staff feature and private recording storage are verified. Maximum duration must be 180 seconds. Universal recordings always use manual consent, even if an approved processor is configured for individual invitations. The public form has no ATS login or invitation requirement. A submitted screening remains separate from ATS until an administrator links it by matching mobile or explicitly converts it with a real email. A UTC-day duplicate window and randomly generated submission key protect retries; unauthenticated contact details are not verified identity. The existing maintenance schedule handles uploaded and abandoned data and reports pending deletions. Keep the public flag disabled during rollback.
