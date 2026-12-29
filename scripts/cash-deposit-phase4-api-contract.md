# Cash Deposit API contract for Phase 4

All routes require `Authorization: Bearer <access-token>`. The feature is off unless `CASH_DEPOSIT_ENABLED=true`. Responses set `Cache-Control: private, no-store`. Dates are `YYYY-MM-DD`. SAR amounts and integer counts are **strings**; clients must not convert SAR values through JavaScript `number` arithmetic. The database owns Actual Cash calculations and the branch-local 04:00 business-day cutoff.

## Supervisor

| Method | Route | Input | Success |
| --- | --- | --- | --- |
| GET | `/api/v1/supervisor/branches/:branchId/cash-deposits/preview` | `from_date`, `to_date` query; inclusive 1–31 dates | 200 `Preview` |
| POST | `/api/v1/supervisor/branches/:branchId/cash-deposits` | Raw image and headers below | 201 `Submission`, or 200 `Replay` |
| GET | `/api/v1/supervisor/branches/:branchId/cash-deposits` | `from_date`, `to_date`; optional `limit` 1–100 (default 50), `offset` 0–10000 (default 0) | 200 `History` |
| GET | `/api/v1/supervisor/branches/:branchId/cash-deposits/monthly-summary` | `month` query | 200 `MonthlySummary` |
| GET | `/api/v1/supervisor/branches/:branchId/cash-deposits/:batchId/evidence` | No query | 200 `SignedEvidence` |

The POST body is the image bytes, with `Content-Type: image/jpeg`, `image/png`, or `image/webp` and a maximum size of 5,242,880 bytes. The image must decode and match its declared MIME. Required headers: `x-sales-date-from`, `x-sales-date-to`, `x-actual-deposit-date`, `x-preview-token`, `Idempotency-Key` (UUID), and `x-upload-filename` (UTF-8 filename encoded as canonical base64url, without padding). Reuse the **same** token, key, dates, filename, and image bytes for a retry. The client never supplies a Storage path. The actual deposit date is a transaction date; the sales dates are business dates.

## Manager

| Method | Route | Input | Success |
| --- | --- | --- | --- |
| GET | `/api/v1/management/organizations/:organizationId/cash-deposits` | `from_date`, `to_date`; optional `branch_id`, `limit` 1–100 (default 50), `offset` 0–10000 (default 0) | 200 `History` |
| GET | `/api/v1/management/organizations/:organizationId/cash-deposits/monthly-summary` | `month`; optional `branch_id` | 200 `MonthlySummary` |
| GET | `/api/v1/management/organizations/:organizationId/cash-deposits/:batchId/evidence` | No query | 200 `SignedEvidence` |

Manager routes have no mutation method. The branch filter can include an inactive branch in the authorized organization.

## Response shapes

`Preview`:

```ts
{
  organization_id: string; branch_id: string;
  sales_date_from: string; sales_date_to: string; current_business_date: string;
  source_dates: Array<{
    business_date: string;
    source_state: "missing" | "draft_or_missing" | "invalid_authority" | "non_sar" | "submitted";
    already_deposited: boolean; actual_cash_sar: string | null;
    case_id: string | null; report_id: string | null; version_number: string | null;
  }>;
  required_cash_sar: string; blocked_dates: string; preview_token: string;
}
```

`Submission`: `{ batch_id: string; amount_sar: string; actual_deposit_date: string; idempotent_replay: false }`.

`Replay`: `{ batch_id: string; amount_sar: string; submitted_at: string; idempotent_replay: true }`.

`History`:

```ts
{
  total_count: string;
  items: Array<{
    batch_id: string; branch_id: string; sales_date_from: string; sales_date_to: string;
    actual_deposit_date: string; submitted_at: string;
    deposited_sar: string; current_actual_cash_sar: string | null;
    source_snapshot_sar: string; discrepancy_sar: string | null;
    outstanding_sar: string; excess_sar: string; evidence_id: string | null;
  }>;
}
```

`MonthlySummary`:

```ts
{
  month: string; required_sar: string; deposited_sar: string;
  outstanding_sar: string; excess_sar: string; discrepancy_sar: string;
  submitted_sales_dates: string;
  transaction_date_deposited_sar: string; transaction_count: string;
}
```

The sales-date amounts are grouped by the authoritative sales business month. `transaction_date_deposited_sar` and `transaction_count` use the separate actual deposit transaction month.

`SignedEvidence`: `{ signed_url: string; expires_in_seconds: 60; mime_type: "image/jpeg" | "image/png" | "image/webp"; size_bytes: string }`. Request it when opening an image. History responses contain no signed URL or private Storage path.

## Errors

The standard API error envelope is `{ error: { code: string; message: string; requestId: string } }`. Relevant statuses: 400 malformed request, 401 unauthenticated, 403 unauthorized scope, 409 stale preview or idempotency conflict, 413 empty or oversized photo, 422 invalid image or deposit business rule, 429 rate limit, 503 disabled feature or unavailable dependency. After an ambiguous 503 on POST, retry with the identical request and idempotency key; do not create a new deposit request.
