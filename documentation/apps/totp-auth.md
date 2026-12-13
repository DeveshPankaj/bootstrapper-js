# TOTP Authenticator

Two-factor sign-in codes (TOTP, RFC 6238). File: `docs/public/mount/opt/apps/totp-auth/main.html`,
a first-party page that App Manager installs (registry id `totp-auth`, no command; it opens in
`ui.iframe`). Everything is in that one file: no script, style, font or icon comes from another
origin.

## Where accounts live

| Path | What it is |
|---|---|
| `~/.local/share/totp-auth/vault.json` | The accounts, encrypted. The only place they are kept. |
| `~/.local/share/totp-auth/settings.json` | `{ "lockMinutes": 1 \| 5 \| 15 \| 30 }`. Not secret. |

Older versions kept accounts in plaintext. The first run of 2.0 shows them on the setup screen,
encrypts them into the vault with the new passphrase, reads the vault back, and only then deletes
the plaintext copies. Those copies are:

- `~/.local/share/totp-auth/accounts.json` (1.x);
- `~/.totp-accounts.json`;
- the localStorage key `totp_entries`.

If plaintext shows up again later (an old copy of the app saved some), the next unlock moves it
into the vault and deletes it. A plaintext file that can't be read or parsed is left alone.

## The vault

```json
{
  "format": "wos-totp-vault",
  "version": 1,
  "kdf": { "name": "PBKDF2", "hash": "SHA-256", "iterations": 600000, "salt": "<16 bytes, base64>" },
  "cipher": { "name": "AES-GCM", "iv": "<12 bytes, base64>" },
  "data": "<ciphertext, base64>"
}
```

- **Key.** PBKDF2-HMAC-SHA-256 of the passphrase (NFKC-normalized) with the salt, 600,000 rounds,
  gives an AES-256-GCM key. Neither the passphrase nor the key is stored.
- **Additional data.** The AES-GCM additional data is
  `format|version|kdf.name|kdf.hash|kdf.iterations|kdf.salt`. A changed header fails to decrypt,
  the same as a wrong passphrase.
- **Writes.** Every write uses a fresh random IV. A new salt is made only for a new vault or a
  passphrase change.
- **Header checks.** A header with a round count outside 100,000–10,000,000 is treated as damaged,
  so a planted file can't stall the page.
- **Plaintext.** `data` decrypts to `{ "accounts": [...] }`. Each account is
  `{ id, issuer, label, secret, digits, period, algorithm, added }`. `secret` is base32 with no
  spaces, `digits` is 6–8, `period` is 10–120 s, and `algorithm` is SHA1, SHA256 or SHA512.

`testing/scripts/test-totp-auth.mjs` opens the vault with exactly this recipe, outside the app.

## While unlocked

- The page keeps the AES key and, for each account, a **non-extractable** HMAC `CryptoKey`. It does
  not keep the secrets.
- A change (add, edit, delete) decrypts the file on disk and applies the change. It then encrypts
  the file again and imports the keys anew. Secrets are in memory as plaintext only during that
  step.
- All of this sits in the page script's closure. The only global is `window.__totp`: pure helpers
  (`generate`, `parseOtpauth`, `base32Decode`) that tests use and that never touch the vault.
- **Locking.** It locks after the chosen time without a pointer, key or wheel event (default 5
  minutes), or on Lock. Locking drops the keys and removes every code and name from the page.
- **Wrong passphrase.** After three wrong passphrases, each new try waits 1, 2, 4… s (at most 30 s).
  PBKDF2 already takes a fraction of a second per try.
- **Other windows.** If another window changes the vault, this one reloads it when it gets focus.
  If the passphrase changed there, this window locks.

What this protects: other apps, the terminal, peers you share your home folder with, and anything
else that reads the vfs can see only ciphertext. What it doesn't: until the phase-2 sandbox, every
first-party app runs in the same origin, so code already running in the desktop could reach into an
unlocked window (see `documentation/security/README.md`). The non-extractable keys still keep the
secrets themselves out of reach.

## Using it

- **Setup.** Pick a passphrase (at least 8 characters, a strength meter, entered twice).
- **Add.** There are three ways:
  - Setup Key: service, optional account name, the key, and Advanced (digits, period,
    algorithm). It shows the current code before you add.
  - Link: paste an `otpauth://totp/...` link. HOTP links are refused.
  - QR Image: choose, drop or paste a picture of the QR code. This only appears where the browser
    has `BarcodeDetector` (Chrome on macOS and ChromeOS, for example).
- **List.** Each account shows its code with a countdown ring. In the last 5 s the code turns red
  and the next code shows under it. Click a row (or press Enter on it) to copy the code. `/` focuses
  the search. Each row's `…` menu has Copy, Edit and Delete (Delete asks first).
- **More menu.** It has Change Passphrase… (needs the current one) and Security & Auto-Lock….
- **Forgot your passphrase?** On the locked screen. It erases the vault after you type `ERASE`.
  Nothing can be recovered without the passphrase.
- **Look.** Glass window (520×640) in light and dark, from `platform.host.appearance$`.

## Tests

- `testing/scripts/test-totp-auth.mjs` (in `run-regressions.mjs`) covers:
  - the RFC 6238 vectors (SHA-1, SHA-256 and SHA-512 at 8 digits, past 2038 and 2106) and
    otpauth parsing;
  - setup with migration, and the vault format;
  - add by key and by link, copy, search, edit and delete;
  - lock, unlock and the throttling, changing the passphrase, auto-lock and erase;
  - light and dark screenshots.
- `testing/scripts/security/verify-viewers-totp.mjs` (APP-8) checks the security side:
  - no plaintext on disk or in localStorage, and the legacy data deleted;
  - names render as text;
  - plaintext written later is taken in on unlock;
  - the page writes nothing when opened without a platform.
