# Feature Specification: Pickaroo Password Recovery

**Feature Branch**: `feature/pic-141-password-recovery`

**Created**: 2026-12-06

**Status**: Draft

**Input**: User reports that Android sign-in returns “Wrong email or password”; inspection found the recovery control is inert and the shared API has no self-service recovery flow.

## User Scenarios & Testing

### User Story 1 - Recover a shared account (Priority: P1)

A customer who cannot remember their password requests a recovery message for the email on their Pickaroo account, chooses a new password through the protected link, and signs in with that same account on web and Android.

**Why this priority**: Customers currently have no self-service way to regain access; both clients must continue using the same identity and credential.

**Independent Test**: Request recovery for a controlled test account, complete the message link once, and sign in on both clients with the new password.

**Acceptance Scenarios**:

1. **Given** an active account, **When** its owner requests recovery, **Then** Pickaroo returns a neutral confirmation and sends a time-limited message to the account email.
2. **Given** a valid unused link, **When** the owner chooses a policy-compliant password, **Then** the password changes and the owner can sign in with it on both web and Android.
3. **Given** an expired, malformed, or already used link, **When** it is submitted, **Then** no password changes and the user receives a safe explanation with a path to request a new link.
4. **Given** any prior active session for the account, **When** its password is reset, **Then** that session can no longer access protected Pickaroo functions.

---

### User Story 2 - Request help without exposing account existence (Priority: P1)

A person enters an email in either client and receives the same on-screen confirmation regardless of whether an eligible account exists, so the flow cannot be used to enumerate customers.

**Why this priority**: Recovery must restore access without weakening the account privacy protections already used by registration and login.

**Independent Test**: Submit requests for a known account and an unknown address from both clients and compare their public response shape and wording.

**Acceptance Scenarios**:

1. **Given** an unknown, inactive, or unverified account email, **When** a recovery request is submitted, **Then** the response is indistinguishable from a request for an eligible account.
2. **Given** repeated requests from one source or for one address, **When** the configured limit is reached, **Then** further requests are throttled without revealing account status.
3. **Given** email delivery is delayed or unavailable, **When** a request is submitted, **Then** the public response remains neutral and the system does not expose tokens or account lookup results.

---

### User Story 3 - Understand and safely complete recovery (Priority: P2)

A customer can open recovery from web or Android, enter and confirm a new password, and see clear localized progress and results without being stranded by expired links, validation errors, or connectivity problems.

**Why this priority**: Clear recovery screens reduce support needs and make the shared account model understandable on both platforms.

**Independent Test**: Walk the request, email-link, validation, expiry, and network-failure states in Spanish and English on web and Android.

**Acceptance Scenarios**:

1. **Given** the login screen, **When** the person selects “Forgot password?”, **Then** the client opens a recovery request form.
2. **Given** a valid recovery link, **When** the person opens it on web or Android, **Then** the reset screen presents matching password requirements and confirmation.
3. **Given** a network error or invalid/expired link, **When** the action fails, **Then** the client explains the next safe step and preserves no secret token in visible logs or analytics.

## Edge Cases

- Repeated requests invalidate older active reset links while retaining neutral public responses.
- Concurrent redemption of one link changes the password at most once.
- If session revocation fails before password persistence, the reset must not be reported as successful and the recovery link remains retryable; if persistence fails after revocation, previously revoked sessions stay revoked and the still-valid link may be retried.
- A reset link opened on a different device can finish through the web recovery page.
- A user with an inactive, unverified, or nonexistent account cannot learn which condition applies from the request response.
- An unverified active account may receive recovery instructions at its stored email address, but resetting its password does not mark the email verified.
- Email delivery failure, delayed delivery, malformed links, URL encoding, app-unavailable deep links, and retry-after behavior are handled safely.
- The new password must meet the same length and strength requirements as account creation.
- Password change revokes both access and refresh sessions across devices; it does not alter account identity, role, branch scope, or permissions.
- Recovery requests and completions never create duplicate accounts or modify user roles.

## Requirements

### Functional Requirements

- **FR-001**: Pickaroo MUST offer a password-recovery request from the sign-in screen in web and Android.
- **FR-002**: The recovery request MUST accept an email and return the same public response for eligible and ineligible addresses.
- **FR-003**: Pickaroo MUST send recovery instructions only to the email address already associated with an existing, active account; possession of that mailbox is required to redeem the link, and account verification status MUST remain unchanged.
- **FR-004**: The recovery link MUST contain an unpredictable, time-limited credential that can be redeemed once.
- **FR-005**: A new request MUST invalidate any previous unused recovery credential for the same account.
- **FR-006**: Recovery requests MUST be limited to 3 requests per hour per source IP and 3 per hour per normalized-email digest; rate-limited requests MUST keep the same public confirmation and MUST NOT send another message.
- **FR-014**: Redemption attempts MUST be limited to 10 per hour per source IP and 5 per hour per token digest; throttled attempts MUST fail with the same safe result as an invalid or expired token.
- **FR-007**: A completed reset MUST enforce the current password policy and require confirmation of the new password.
- **FR-008**: A completed reset MUST atomically change the credential, consume the recovery credential, and revoke every existing session and refresh credential for that account.
- **FR-009**: Web and Android MUST authenticate against the same Pickaroo account and recognize the new credential without account duplication.
- **FR-010**: The request and reset flows MUST provide localized Spanish and English labels, validation, progress, success, and safe error states.
- **FR-011**: Recovery credentials and passwords MUST never appear in application logs, analytics, audit metadata, or client error text.
- **FR-012**: If email delivery fails, the public request response MUST remain neutral, and operational handling MUST not disclose the account lookup result.
- **FR-013**: Existing roles, permissions, branch assignments, email verification rules, and other account attributes MUST remain unchanged by password recovery.

### Key Entities

- **Recovery request**: A request to regain access, associated with a normalized account email and a throttling window; its public result does not disclose account eligibility.
- **Recovery credential**: A single-use, expiring proof sent to the registered email address; it is bound to one account and consumed on successful reset.
- **Pickaroo account**: The existing shared customer or staff identity whose password is changed while roles, branch scope, and profile remain intact.

## Success Criteria

### Measurable Outcomes

- **SC-001**: For eligible and ineligible addresses, request responses have the same status, response structure, and user-facing confirmation.
- **SC-002**: A recovery credential expires within 30 minutes, succeeds at most once, and only the newest unused request can be redeemed.
- **SC-003**: After a successful reset, the new password authenticates the same account on both web and Android, and all pre-reset sessions fail authorization.
- **SC-004**: Spanish and English users can complete the request and reset flows without an unresolved loading or blank state in all defined success and failure scenarios.
- **SC-005**: Automated API and client checks demonstrate expiry, replay rejection, rate limits, generic responses, session revocation, and shared-account login.
- **SC-006**: Inspection of application logs and delivered message content finds no plaintext password or reusable recovery credential outside the intended one-time link.

## Assumptions

- PickarooAPI remains the source of truth for identity and credential policy.
- The current Resend integration and verified `pickaroo.space` sender can deliver transactional recovery email.
- Recovery links open a trusted Pickaroo web route; Android may claim the same route through a verified link, with web as a fallback.
- Existing password hashing, audit/event, session, and rate-limiting facilities should be reused where they meet these requirements.
- Recovery is for already-created accounts and does not create accounts or replace email verification.
