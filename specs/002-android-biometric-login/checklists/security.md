# Security Checklist: Android biometric sign-in

**Purpose**: Review security and failure requirements for the biometric login specification
**Created**: 2026-12-05
**Feature**: [spec.md](../spec.md)

## Credential handling

- [ ] CHK001 Verify the password is never persisted, copied to the biometric vault, or included in logs.
- [ ] CHK002 Verify the refresh token has no persisted ordinary-session copy after biometric opt-in.
- [ ] CHK003 Verify only strong biometric authorization can unlock the Keystore cryptographic operation.
- [ ] CHK004 Verify the token rotated by the API is encrypted and saved before biometric sign-in completes.

## Fallback and lifecycle

- [ ] CHK005 Verify cancel, lockout, unsupported hardware, network error, revoked token, and invalidated key each reach a safe password fallback.
- [ ] CHK006 Verify process restart cannot bypass biometric authorization when the feature is enabled.
- [ ] CHK007 Verify explicit sign-out removes the local biometric credential and backend refresh token is revoked best-effort.
- [ ] CHK008 Verify user/role/permission data is restored from the API and not from the local credential metadata.

## Diagnostics

- [ ] CHK009 Verify no token, password, ciphertext plaintext, or biometric data is written to logs, analytics, or screenshots.
