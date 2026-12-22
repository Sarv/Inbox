// The password prompt belongs to macOS. Never accept a password, inspect a
// Keychain item, or change a user's Keychain configuration in this helper.
#import <Security/Security.h>
#include <stdio.h>
#include <string.h>

int main(int argc, const char *argv[]) {
  const int checkOnly = argc == 2 && strcmp(argv[1], "--check") == 0;
  OSStatus status = errSecParam;
  SecKeychainStatus flags = 0;
  if (argc == 1 || checkOnly) {
    SecKeychainRef keychain = NULL;
    status = SecKeychainCopyDefault(&keychain);
    if (status == errSecSuccess && keychain != NULL) {
      if (checkOnly) {
        // Non-interactive: the default keychain's lock and permission bits
        // (kSecUnlockStateStatus, kSecReadPermStatus, kSecWritePermStatus).
        // It never unlocks, prompts, or reads an item. A keychain whose
        // password is out of sync with the login session can be open here
        // while every unlock request still fails with errSecAuthFailed.
        status = SecKeychainGetStatus(keychain, &flags);
        if (status != errSecSuccess) flags = 0;
      } else {
        // With usePassword=false and no supplied bytes, Security.framework owns
        // any authorization UI. An already-unlocked keychain may return zero
        // without validating its cached encryption state. The app must perform
        // a separate, nonsecret encryption/decryption probe after this call.
        status = SecKeychainUnlock(keychain, 0, NULL, false);
      }
    } else if (status == errSecSuccess) {
      status = errSecInvalidKeychain;
    }
    if (keychain != NULL) CFRelease(keychain);
  }
  // Only numbers cross the process boundary: an OSStatus, and for --check the
  // keychain's status bits. No account, item or password.
  if (checkOnly) printf("{\"status\":%d,\"flags\":%u}\n", (int)status, (unsigned int)flags);
  else printf("{\"status\":%d}\n", (int)status);
  return 0;
}
