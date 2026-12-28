# Uploading build 13 (1.6.0) to the Amazon Appstore

The store binary is the **Amazon flavor**, built and signed by the release
workflow from the same commit as the public download. Since phase P4 it sells
premium through Amazon In-App Purchasing
(`BuildConfig.PREMIUM_SALES = true`, `BuildConfig.PREMIUM_CHANNEL = "amazon"`,
see [`../../docs/IAP-AMAZON.md`](../../docs/IAP-AMAZON.md)). Do not submit it
before the console item and the server secrets in *In-app purchasing* below are
in place – the card would otherwise end in a purchase that cannot be verified.

## The binary

| Field | Value |
| --- | --- |
| Workflow run | latest green `Android release` run (`gh run list --workflow android-release.yml`) |
| Artifact | `streaminghub-amazon-apk` |
| File | `app-amazon-release.apk` |
| Version | 1.6.0 (build 13) |
| Size | read from the workflow log (changes per build) |
| SHA-256 | read from the workflow log and record it here |
| Signing certificate (SHA-256) | `34aefdb6f9dc697f4e5cd85794e0cb3b39756ef1b0086b24637016c8774ed07e` |

Fetch it:

```bash
gh run download <run-id> -n streaminghub-amazon-apk -D /tmp/amazon-apk
sha256sum /tmp/amazon-apk/app-amazon-release.apk   # compare with the workflow log
```

**Do not upload `https://streaminghub.org/app.apk`.** That is the `direct` flavor
(1.6.0, different size and signature): same code,
but premium is sold on the website instead of through Amazon IAP. Both builds
now show a premium surface, so the size and the hash are the reliable way to
tell them apart.

## In-app purchasing

1. **Console item** — Appstore → your app → *In-App Purchasing* → create a
   **Subscription** with SKU `premium_monthly`, term *1 Month*, price per the
   Amazon console (see *Product model* and *Amazon Developer Console checklist*
   in [`../../docs/IAP-AMAZON.md`](../../docs/IAP-AMAZON.md)). The SKU is
   compiled in as `DEFAULT_PREMIUM_SKU`; a different SKU needs a code change and
   a new build.
2. **Server secret** — `AMAZON_RVS_SHARED_SECRET` is set (the RVS client already
   answers `503 not_configured` without it, and the purchase flow stops there).
3. **Receipt notifications** — register the SNS topic for RTN and copy its ARN
   into the `AMAZON_RTN_TOPIC_ARN` secret, then run the *Configure Amazon
   secrets* workflow so the Fly app receives it. Until then the webhook rejects
   every notification and the daily sync only repairs via the RVS pull.
4. **Testing accounts** — add your testers in App Tester, set
   `AMAZON_RVS_SANDBOX=1` on the Fly app while they buy test transactions, and
   remove it before real customers.
5. **Live App Testing** — upload this APK to a LAT round and work through
   [`LAT-CHECKLIST.md`](LAT-CHECKLIST.md): purchase, restore, cross-device resume
   on two devices, layout, end of term.

## Console steps

1. **Upload your app file** — Appstore → your app → Upload app file, select
   `app-amazon-release.apk`. Build 13 carries `versionCode 13` (higher than the
   previous build 12); the app id stays `de.streaminghub.app`, so existing
   installs upgrade.
2. **Appstore details** — title, short/long description, five bullets and 20
   keywords are in [`listing.md`](listing.md) (German) and
   [`listing-en.md`](listing-en.md) (English). Assets: `icon-114.png`,
   `icon-512.png`, `icon-firetv-1280x720.png`, `background-1920x1080.png`, five
   screenshots at 1920×1080 and `promotional-1024x500.png`.
3. **Content rating** — answer the questionnaire with
   [`content-rating.md`](content-rating.md): violence and cartoon violence **yes**
   (bundled demo trailers), everything else no, plus account creation **yes**.
4. **User data privacy** — answers per data type are in
   [`privacy-labels.md`](privacy-labels.md); privacy policy URL
   `https://streaminghub.org/privacy`.
5. **Account deletion** — deletion URL `https://streaminghub.org/account-deletion`
   (public, no sign-in), answers per question in
   [`../../docs/ACCOUNT-DELETION.md`](../../docs/ACCOUNT-DELETION.md). The app
   also links to that page from *Einstellungen → Konto & Gerät → Konto löschen*.
6. **Testing instructions** — copy the reviewer notes from
   [`listing.md`](listing.md): demo mode needs no account and no playlist,
   *Einstellungen → Demo-Modus → „Demo-Inhalte laden“*. Add how to reach the
   subscription: *Einstellungen → Konto & Gerät*, the premium card sits directly
   below the account row.
7. **In-app purchasing** — offered, see the section above. The app sells exactly
   one subscription and no consumables; all other content stays free.

## Checks on the signed build 13 artifact

The signed `app-amazon-release.apk` is produced by the `Android release` workflow.
Record the result of each check below from that run before upload. The local WP-03
verification used a debug build for compilation/tests and package inspection; a
debug APK is **not** submittable.

| Check | Expected result / evidence |
| --- | --- |
| APK signature (`apksigner verify --print-certs`) | verified, `CN=StreamingHub`, release certificate SHA-256 `34aefdb6f9dc697f4e5cd85794e0cb3b39756ef1b0086b24637016c8774ed07e`; record the workflow log result on the signed artifact |
| `aapt dump badging` | `de.streaminghub.app`, versionCode 13, versionName 1.6.0; confirmed locally on the debug build, confirm again on the signed artifact |
| Premium surface | `PREMIUM_SALES = true` and `PREMIUM_CHANNEL = "amazon"` asserted in the workflow before upload |
| Appstore SDK | `amazon-appstore-sdk:3.0.9` asserted on the `amazonReleaseRuntimeClasspath` |
| Permissions | `INTERNET`, `ACCESS_NETWORK_STATE`, `POST_NOTIFICATIONS` plus the AndroidX-internal `DYNAMIC_RECEIVER_NOT_EXPORTED_PERMISSION` (not user-granted, confirmed with `aapt` on the debug build); no additional user permission from the store SDK |
| Public download untouched by this flavor | `/api/release`, `/download`, `/app.apk` serve the direct 1.6.0 (build 13) |
| Billing logic | 39 JVM tests per flavor (19 `PremiumPurchaseController`, 15 `ReceiptCollector`, 5 `SdkRequestSlot`), including exact-receipt confirmation, request-ID matching and paginated restore |
| Android unit tests | 138 tests pass per flavor; Amazon adds 5 screenshot tests that skip unless `AMAZON_SCREENSHOT_DIR` is set (143 total: 138 pass, 5 skipped) |
| Cross-device resume | `/api/v1/progress` live and premium-gated (`402` without premium), 12 unit tests |
| Adaptive layout | device class from UI mode and window width, 8 unit tests |

## Before pressing submit

- **Device and LAT checks are not done yet.** No Fire TV, Fire TV Stick or Fire
  TV Cube test and no Live App Testing round has been run for this branch. These
  checks remain open and must be recorded in [`LAT-CHECKLIST.md`](LAT-CHECKLIST.md)
  before submission:
  - open the signed build 13 artifact once on a Fire TV device: the settings
    screen must show the premium card with the Amazon price, a purchase must
    arrive as “Abo aktiv” only after the server confirmed it, and restoring on a
    second install must bring the subscription back;
  - **test the premium value:** start a title, stop after a minute, then open the
    same title on the second device – it must resume at the synced position. A
    free account must start at the beginning and keep its position local;
  - **check the layout on the target device:** the card grid must use the larger
    TV cards (224 dp) with wide margins, and the settings column must stay
    centred instead of stretching across a wide window;
  - replace the rendered `03-player.png` with a capture from a real Fire TV
    (`scripts/capture-amazon-screens.sh --device`) so the video frame is visible.
- Re-read the content-rating answers if demo entries change.
- Keep this file updated with the next artifact hash; the console keeps the
  uploaded binary, not this document.
