# Google sign-in in the desktop browser

User-driven navigations, redirects, and OAuth popups targeting
`https://accounts.google.com` now load directly inside TaroBird's built-in
desktop browser (both Workbench Browser and Personal Browser), using the
existing stripped Chromium User-Agent (`browserUserAgent` in
`client/electron/browser-policy.mjs`) with the App and `Electron/` tokens
removed.

## How it works

- **In-tab user sign-in**: User-initiated opens, navigations, redirects, and
  subframes to `https://accounts.google.com` are no longer preemptively blocked
  or forced into an external system-browser handoff dialog.
- **OAuth popups as real tabs**: `window.open` requests (including `new-window`
  / sized OAuth popups such as "Continue with Google") return `action: 'allow'`
  with `outlivesOpener: true` and a `createWindow` handler that attaches the
  guest `WebContents` as a managed browser tab in the same isolated session
  partition without App preload. `window.opener` stays intact until the popup
  posts back and closes itself, at which point focus returns to the opener tab.
- **Fallback banner preserved**: `client/src/browser-google-signin.ts`
  (`googleSigninRejected`) and `client/src/BrowserPage.tsx` still detect
  `https://accounts.google.com/signin/rejected` and offer an explicit fallback
  to continue in the system browser if Google refuses a specific flow.
- **Bot safety unchanged**: Bot-driven opens, navigations, redirects, popups,
  or page actions touching `https://accounts.google.com` still stop and return
  `needs_user` (`google_sign_in_requires_user`) while handing tab control to
  the user (`control: 'user'`). Bots never enter Google credentials.
  A tab whose last driver was the Bot treats any later main-frame Google
  sign-in as Bot-initiated until the person's own input in that tab, and a Bot
  click that lands in an `accounts.google.com` frame (One Tap) is refused.
  Background Google subframes (cookie rotation) are held only during a Bot step.
- **No cookie import**: Google sign-in cookies are never imported from external
  browsers; users sign in directly inside the built-in browser.
- **Session isolation unchanged**: Web tabs stay sandboxed with no App preload
  and per-scope partitions.

## Verification

- Electron browser module tests (`client/electron/tests/browser.test.mjs`)
  cover user-driven Google direct open, navigation, redirects, OAuth
  popup-as-tab (`outlivesOpener`, `opener`, `window.close()`), and Bot-driven
  `needs_user` pauses across open, navigation, redirect, popup, and page input,
  plus existing isolation and lifecycle regressions.
- Host and client builds, client type checking, and translation completeness
  checks.
- Live sign-in with a real Google account on macOS and Windows belongs to the
  owner; automated checks and Bots never type credentials.

CLI impact: no headless browser or Google credential contract changes. Existing
Google Docs authorization (`src/gdocs/`) still uses the system browser and PKCE
loopback callback. Gmail and Calendar tools and OAuth verification are separate.
This source patch does not publish or install an App release.
