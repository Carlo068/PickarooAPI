# Quickstart: Android biometric sign-in

## Local validation

1. In the `Pikaroo` Android repository, use Android Studio's configured JDK and SDK; compile with API 36.1.
2. Run unit tests with `.claude/skills/android-test-run/scripts/run-tests.sh unit`.
3. Start the existing fingerprint-enrolled `Medium_Phone_API_36.1` AVD from Android Studio only when the Mac has at least 8 GB free. Keep the existing Android test script's disk preflight enabled.
4. Run the biometric instrumentation tests with `.claude/skills/android-test-run/scripts/run-tests.sh instrumented class:com.example.pikaroo.ui.auth.BiometricSignInTest`.
5. In the emulator, enroll a fingerprint through Settings. For scripted instrumentation, use `adb -e emu finger touch 1` after the test displays the biometric prompt.
6. Verify: password login; opt into biometrics; force-stop and relaunch; biometric refresh with rotated token; cancellation and password fallback; sign-out removes biometric sign-in.

Debug builds use local fixtures. This verifies Android behavior only; a separate non-production API/test-account environment is required for a real shared-API order or production claim. Do not create or modify production orders for this feature.
