# Resume Bank rollout

The default uploads still use the existing storage. Keep `RESUME_STORAGE_PROVIDER` unset during review and on production until the staging checklist passes. The authenticated resume routes can read existing local and configured S3 resumes while the feature is disabled. Word files are downloaded in their original format. PDF previews use a browser worker and load only when requested.

## Configuration

- Pass `GOOGLE_DRIVE_CLIENT_ID`, `GOOGLE_DRIVE_CLIENT_SECRET`, `GOOGLE_DRIVE_REFRESH_TOKEN` and `GOOGLE_DRIVE_REDIRECT_URI` through the service's secret configuration. The redirect URI belongs to the Google authorization flow. The offline refresh grant exchanges the refresh token directly.
- Use Google’s `drive.file` scope. An existing folder must be authorized to the same OAuth app. The app reuses an accessible private folder named **Orrica Edge LLP - Resume Bank**. Optionally set `GOOGLE_DRIVE_RESUME_FOLDER_ID` in the service if several matching folders exist.
- Confirm replacement of every previously exposed OAuth secret and refresh token in Google Cloud and Render. Record the confirmation by setting `RESUME_DRIVE_CREDENTIALS_ROTATED=true` only after rotation. Do not copy secrets into source, test commands, logs or screenshots.
- Configure `RESUME_CLAMD_SOCKET` for a local ClamAV daemon, or `RESUME_CLAMD_HOST` with `RESUME_CLAMD_PORT` on a private scanner network. Keep malware definitions current. Drive uploads fail closed when the scanner cannot be reached. `MAX_FILE_SIZE_MB` defaults to 5. Match it to the frontend's `VITE_RESUME_MAX_FILE_SIZE_MB` if the limit is changed.
- The download API reads legacy local files and the configured private S3 bucket directly. Keep the existing `/uploads` compatibility mount until both apps are ready. Setting `RESUME_SECURE_LEGACY=true` or enabling Drive disables that mount.
- PostgreSQL uses an additive nullable JSON field and a folder reservation table. Apply the migration through the existing staged PostgreSQL process before starting the new code on PostgreSQL. The backend build compiles without applying migrations. Firestore stores version metadata on the candidate document and uses one reservation document per folder. Leave `DATA_STORE_MODE` and migration settings as configured.

## Verification before production

1. Run `npm run build:firestore`, `npm run lint`, `npm test` and `npm run test:resume-drive` for the backend. The integration suite uses synthetic files and mocks Google, the scanner and PostgreSQL transport. Run `npm run test:resume-firestore` against a loopback emulator with `FIRESTORE_EMULATOR_HOST` set to verify Firestore transactions with dummy data.
2. In the isolated staging backend runtime, run `npm run smoke:resume-drive -- --write-dummy` with rotated credentials injected by Render. It refreshes Google OAuth, creates a separate verification folder and uploads/readbacks dummy resumes. It trashes the dummy artifacts. Omit `--write-dummy` for an authentication-only check.
3. Enable `RESUME_STORAGE_PROVIDER=google-drive` in staging. Apply with a dummy PDF, then submit a Word file and confirm its download. Verify a duplicate does not add a version, a replacement preserves version history, and a recruiter outside the candidate scope receives no file. Verify scanner rejection, scanner outage and legacy storage access. Validate the provider used by staging and repeat the dry run against the Firestore emulator if PostgreSQL was used.
4. Enable production only after these checks and approval. Roll back new writes by removing `RESUME_STORAGE_PROVIDER`. Leave OAuth configured so authorized dashboards can still read already stored Drive resumes.

After the first Drive upload, use the verified build with the provider flag off for an application rollback. Older builds cannot open candidates’ Drive files. Keep `RESUME_SECURE_LEGACY=true` while rolling back new writes.

## Consent, versions and deletion

The system records resume-storage consent through the upload and audit trail. Public submissions can add a version. They preserve an existing current version until an authenticated candidate or authorized staff member replaces it. Each candidate can retain up to 30 distinct Drive versions. Re-uploading the same bytes reuses the existing version for that candidate. No versions are aged out automatically because a period has not been configured.

Archiving preserves resumes. Permanent candidate deletion attempts to trash the candidate's Drive versions. Duplicate and failed upload cleanup trashes an unreferenced staged file after checking the database. After a crash, run `npm run reconcile:resume-drive` from an authorized runtime to inspect a page of staged uploads older than 24 hours. Use `--page-token` to continue. The script checks known candidate IDs through direct document or row reads. For an unattributed file, `--candidate-id` checks a known candidate ID. `--repair-names` renames files confirmed in that candidate’s version history. Retention staff can investigate unresolved files against available records and apply the approved deletion process.
