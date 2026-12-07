# SudoCloud

SudoCloud is the operator platform of Sudo Enterprise. It manages the relationship between us and each customer:

- **Accounts.** Phone + SMS sign-in. Registration requires an invitation code issued by an operator.
- **SudoRouter access.** Each customer gets one SudoRouter account and key. Customers can reveal or reset the key, and freezing a customer disables the router account.
- **Device login** (RFC 8628) for the SudoCode deployment wizard. The customer approves the terminal in a browser, so no SMS code is ever typed into the terminal.
- **Balance, top-ups and usage.** SudoRouter (new-api) is the only balance ledger. SudoCloud takes payments (Fuiou) or credit applications and credits the router. Usage is read from the router logs.
- **Operator console.** Covers customers, invitation codes and customer groups, recharge orders, credit applications, manual adjustments, settings and the audit log.

Everything inside a customer's own organization lives in **Mosswork**, deployed at the customer: employees, departments, agents, knowledge, chat. This repository was created from moss (branch `sudocloud`), with all customer-side features removed. See `docs/sudocloud/` for the product scope and the decisions behind it.

## Layout

| Path | Content |
|---|---|
| `src/server/sudocloud/` | Entry point, configuration, composition, device authorization, account service, encrypted secret vault, settings |
| `src/server/api/compat/sudowork/` | HTTP API (auth, registration, admin, billing, usage). Routes and envelopes are kept compatible with existing Sudowork clients |
| `src/server/billing/`, `src/server/credits/` | Wallet ledger, recharge orders, refunds, credit applications, SudoRouter and Fuiou adapters |
| `src/server/identity/`, `src/server/authCenter/` | Users, organizations (customer groups), invitations, legacy tokens, SMS verification |
| `web/` | Customer portal (`/`), device approval page (`/device`), operator console (`/console`) |
| `deploy/` | Example configuration and Compose file |

## Running locally

Requirements: Node 22.13+ (it uses `node:sqlite`), Redis, and a SudoRouter (the sudoprivacy new-api fork) with an admin access token.

```sh
npm ci && (cd web && npm ci && npm run build)
export SUDOCLOUD_JWT_SECRET=$(openssl rand -hex 32)      # signs sessions
export SUDOCLOUD_SECRET_KEY=$(openssl rand -hex 32)      # encrypts stored SudoRouter keys
export SUDOCLOUD_REDIS_URL=redis://127.0.0.1:6379
export SUDOROUTER_API_TOKEN=...                          # SudoRouter admin access token
export SUDOCLOUD_OPERATOR_PASSWORD=...                   # operator console password
cp deploy/sudocloud.example.json sudocloud.json          # set publicBaseUrl, sudorouter, operator.phone, sms
npm run dev
```

With `"sms": { "delivery": "log" }`, verification codes are written to the server log. Use this only for development.

| Command | Purpose |
|---|---|
| `npm test` | Unit and integration tests (in-memory SQLite, fake SudoRouter) |
| `npm run typecheck` | TypeScript, whole tree |
| `npm run build` | Bundle the server into `dist/sudocloud.mjs` |
| `docker build -t sudocloud .` | Server and web app in one image (runs as `node`, data in `/data`) |

## Configuration

The JSON file holds non-secret settings; see `deploy/sudocloud.example.json`. Secrets come only from the environment:

| Variable | Purpose |
|---|---|
| `SUDOCLOUD_JWT_SECRET` | Session signing (≥ 32 characters) |
| `SUDOCLOUD_SECRET_KEY` | 32-byte key (hex or base64) for the encrypted key vault. Keep it: stored keys cannot be read without it |
| `SUDOCLOUD_REDIS_URL` | Sessions, SMS codes, rate limits |
| `SUDOROUTER_API_TOKEN` | SudoRouter management token |
| `SUDOCLOUD_OPERATOR_PASSWORD` | Creates the operator (`operator.phone`) on first start |
| `TENCENT_SMS_SECRET_ID` / `TENCENT_SMS_SECRET_KEY` | Required when `sms.delivery` is `tencent` |
| `FUIOU_MERCHANT_PRIVATE_KEY_FILE` / `FUIOU_PUBLIC_KEY_FILE` | Fuiou keys, when online payment is enabled |

On the SudoRouter side, the starter credit for new customers is `QuotaForNewUser`. SudoCloud grants nothing on top of it.

## Known limits

- **Storage is SQLite, single instance.** PostgreSQL and multi-instance operation are not wired yet.
- **Moving an existing moss database needs a one-time migration.** Table names and columns are unchanged, so the database itself carries over. Customers' SudoRouter keys are a different matter: moss stored them in the Nexus vault, and they need a one-time export into `sudocloud_secrets` (or a key reset per customer).
