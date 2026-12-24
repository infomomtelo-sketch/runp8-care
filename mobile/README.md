# Title22 phone apps

Both apps show the live title22.app, so a fix merged to `main` reaches them at
once with no store update. A new store build is needed only when `mobile/` changes.

| | iPhone and iPad (`ios/`) | Android (`android/`) |
|---|---|---|
| Built as | Swift app around a web view | Trusted Web Activity (Chrome, full screen) |
| App ID | `app.title22.mobile` | `app.title22.mobile` |
| Google sign-in | Hidden: Google blocks it in web views | Works |
| Phone alerts | Not in version 1 | The site's own web push |
| Added | Face ID lock, cover in the app switcher, printing, save/share files, AI permission, offline screen | Opens title22.app links |
| Payments | Stripe opens in Safari | Stripe opens in the browser |

`bridge.js` is added by the iPhone app; the website does not contain it. If an AI
Worker address is added to the site, add it to the `AI` list there too.

## Building

`.github/workflows/mobile-apps.yml` builds and tests both on every change here.
Screenshots and the Android files are under the run's Artifacts.
`mobile-testflight.yml` sends the iPhone app to TestFlight (by hand; never run yet).

## Before the stores

1. **Account owner.** Both stores want a legal entity for a healthcare app (Apple
   5.1.1(ix); Google's organization account rule for health apps). Apple does not
   accept a fictitious business name such as "Title22". The entity's legal name is
   shown as the seller.
2. **Delete account in the app** (Apple 5.1.1(v); Google asks for the same plus a
   web link). Account settings only offers an email address today. NOT BUILT.
3. **Privacy policy** must name the apps and match the store privacy forms.
   `ios/Title22/PrivacyInfo.xcprivacy` lists what is collected.
4. **Android link file.** `/.well-known/assetlinks.json` on title22.app, with the
   Play signing key's fingerprint. Until then Android shows an address bar.
5. **Availability: United States only.** The Stripe buttons rely on the US rules.
6. **Reviewer login:** a sample-data account, never a real home.
7. **`#login`** in `index.html` must be live, or the apps open on the marketing page.
