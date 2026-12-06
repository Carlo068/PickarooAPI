# Quickstart: Password Recovery Verification

## Prerequisites

- API, web, and Android branches for PIC-141 are checked out from their current `main` branches.
- API test dependencies are installed and the API's isolated integration environment is available.
- Web and Android point to the same API contract; test accounts use a non-production email inbox.
- For an authorized production smoke test only, Render already has `RESEND_API_KEY`, `MAIL_FROM_EMAIL`, and `CUSTOMER_WEB_URL` configured. Do not print or commit their values.

## API checks

1. Run the API unit tests for password recovery, token storage, rate limits, gate behavior, and concurrent redemption.
2. Run the API GraphQL integration tests with a controlled account and a stubbed Resend transport.
3. Run `npm test --workspace=services/mongoAPI` and `npm run schema:check` from the API repository root.
4. Confirm unknown, inactive, unverified, and eligible email requests have the same public status/body and that stubbed mail is sent only to an eligible account.
5. Confirm a valid reset succeeds once, a second concurrent redemption cannot change credentials, and expired/old tokens fail.
6. Confirm old access sessions and refresh families fail after reset and login is refused while the reset gate is held.
7. Inspect captured logs and mail payloads for absence of passwords, raw tokens, and token-bearing URLs outside the intended email body.

## Web and Android checks

1. From each login screen, open the recovery request form and request a link for the same isolated customer account.
2. Open the link; verify the fragment token is scrubbed from browser history and that Android can open the same route or safely continue in web.
3. Submit a valid new password and matching confirmation; verify success and safe return to sign-in.
4. Sign into web and Android using the same account and new password; verify old access and refresh sessions no longer work.
5. Check invalid, expired, already-used, rate-limited, network-failure, loading, and success states in Spanish and English.
6. Run the focused web UI tests/build and Android unit/UI tests/build before opening each repository PR.

## Production rollout

Deploy the API first, then web and Android clients. Verify the Render deploy is live and perform one authorized smoke test with a dedicated test account/inbox. Do not reset the user's administrator account or send a recovery email to a production account without the user's explicit instruction. Roll back by reverting the API and client PRs; existing password hashes and identity records remain unchanged.
