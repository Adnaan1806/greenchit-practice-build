# GreenChit practice build

A small, synthetic stand-in for the GreenChit expense reimbursement tool, built for the QA Foundations Session 5 challenge. It is **not a real system**. Use synthetic data only.

It follows the brief: five claim statuses, approval routing, receipt upload, an audit log and a payroll CSV export. It stands in for the production services like this:

| Production design | In this build |
|---|---|
| Microsoft Entra ID sign-on | A token endpoint on port 8081 (same URL shape as Keycloak) |
| Azure Blob Storage | A Docker volume, served under `/blobs` |
| Teams Adaptive Card | The card payload is printed in the app log on submit |
| SharePoint CSV drop | The CSV downloads to the caller |

## Start it

You need Docker Desktop (or Docker Engine) running. From this folder:

```bash
docker compose up --build
```

Wait for `GreenChit practice build 0.4.2: UI+API on :3000` in the log. Then open http://localhost:3000.

| What | Where |
|---|---|
| UI | http://localhost:3000 |
| API | http://localhost:3000/api |
| Token endpoint | http://localhost:8081/realms/greenchit/protocol/openid-connect/token |
| Database | container `greenchit-db`, user `greenchit`, password `greenchit`, database `greenchit` |
| App log (request IDs, Teams card payloads) | `docker logs -f greenchit-app` |

Stop it with `Ctrl+C`. **Reset all data** (claims, receipts, audit log) with:

```bash
docker compose down -v
```

On Windows, run the shell scripts in Git Bash or WSL.

## Accounts (synthetic, local only)

| Account | Role | Password |
|---|---|---|
| `acct-claimant-01` | Claimant. Line manager is `acct-manager-01` | `claimant-pass` |
| `acct-manager-01` | Line manager of the claimant. Also a claimant. Line manager is `acct-director-01` | `manager-pass` |
| `acct-finance-01` | Finance | `finance-pass` |
| `acct-director-01` | Director | `director-pass` |

These passwords only work on this practice build. Keep them in shell variables rather than in files you commit, as you would for a real system.

## Get a token and call the API

Client ID: `greenchit-web`. Field names are camelCase.

```bash
export API=http://localhost:3000/api
export KC=http://localhost:8081/realms/greenchit/protocol/openid-connect/token
token() { curl -s -X POST "$KC" -d grant_type=password -d client_id=greenchit-web \
  -d username="$1" -d password="$2" | jq -r .access_token; }

T=$(token acct-claimant-01 claimant-pass)
curl -s -X POST "$API/claims" -H "Authorization: Bearer $T" -H "Content-Type: application/json" \
  -d '{"category":"Meals","date":"2026-10-09","amountLkr":12500.00,"description":"Team lunch (QA-S5-E2E01)"}'
```

Every response carries an `x-request-id` header. The same ID appears in `docker logs greenchit-app`.

## Endpoints

| Method and path | Who | What it does |
|---|---|---|
| `POST /api/claims` | any signed-in account | Create a Draft claim. Body: `category`, `date` (YYYY-MM-DD), `amountLkr`, `description`. Returns 201 with `id` and `status` |
| `GET /api/claims` | any | List the claims you can see |
| `GET /api/claims/{id}` | claimant, line manager, Finance | Claim with receipts, approvals, required and pending approvals, and audit trail |
| `PUT /api/claims/{id}` | claimant | Edit a Draft claim |
| `POST /api/claims/{id}/receipts` | claimant | Upload a receipt (multipart field `file`) to a Draft claim |
| `POST /api/claims/{id}/submit` | claimant | Draft to Submitted |
| `POST /api/claims/{id}/approve` | approvers | Record an approval, or approve the claim when all required approvals are in |
| `POST /api/claims/{id}/reject` | line manager | Reject with a reason. Body: `{"reason": "..."}` |
| `POST /api/claims/{id}/request-info` | line manager | Return a Submitted claim to Draft |
| `GET /api/claims/{id}/audit` | same as view | Audit rows for the claim |
| `GET /api/exports/payroll` | Finance | CSV of Approved claims. They become Paid |
| `GET /api/health` | anyone | Build version |

Categories: `Meals`, `Travel`, `Stationery`, `Accommodation`, `Other`.

## The database

```bash
docker exec -i greenchit-db psql -U greenchit -d greenchit -At -c "SELECT id, status FROM claims;"
```

| Table | Columns |
|---|---|
| `claims` | `id`, `claimant`, `category`, `claim_date`, `amount_lkr`, `description`, `status`, `created_at`, `updated_at` |
| `receipts` | `id`, `claim_id`, `filename`, `blob_url`, `size_bytes`, `created_at` |
| `approvals` | `id`, `claim_id`, `approver_role`, `approver`, `approved_at` |
| `audit_log` | `id`, `claim_id`, `at`, `actor`, `from_state`, `to_state`, `reason` |

Claim IDs start at 1001.

## Sample files

- `samples/receipts/` has six synthetic receipt images (five JPG, one PNG).
- Receipt uploads are deliberately slowed to about 256 KB/s (a 9 MiB file takes about 36 s), so you have time to switch Chrome DevTools to **Offline** in the middle of an upload. This is a feature of the practice build, not a defect. To change it, set `UPLOAD_KBPS` in `docker-compose.yml` (`0` = full speed) and run `docker compose up -d --build`.
- Run `bash samples/make-test-files.sh` to create boundary and bad files in `samples/generated/` (exactly 10 MiB, just over, 10.1 MiB, 11 MiB, 9 MiB for interrupting an upload, and a renamed `.heic`).

## Notes for testers

- The brief is your test basis. This build is the system under test, and it may not match the brief everywhere.
- Where the brief is silent, log a question for the product owner and do not assume.
- Write the build version (shown in the UI header and at `/api/health`) in your session notes.
