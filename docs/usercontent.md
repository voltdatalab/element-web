# Usercontent

While decryption itself is safe to be done without a sandbox,
letting the browser and user interact with the resulting data may be dangerous,
previously `usercontent.riot.im` was used to act as a sandbox on a different origin to close the attack surface,
it is now possible to do by using a combination of a sandboxed iframe and some code written into the app which consumes this SDK.

Usercontent is an iframe sandbox target for allowing a user to safely download a decrypted attachment from a sandboxed origin where it cannot be used to XSS your Element session out from under you.

Its function is to create an Object URL for the user/browser to use but bound to an origin different to that of the Element instance to protect against XSS.

It exposes a function over a postMessage API, when sent an object with the matching fields to render a download link with the Object URL:

```json5
{
    imgSrc: "", // the src of the image to display in the download link
    imgStyle: "", // the style to apply to the image
    style: "", // the style to apply to the download link
    download: "", // download attribute to pass to the <a/> tag
    textContent: "", // the text to put inside the download link
    blob: "", // the data blob to wrap in an object url and allow the user to download
}
```

If only imgSrc, imgStyle and style are passed then just update the existing link without overwriting other things about it.

It is expected that this target be available at `usercontent/` relative to the root of the app, this can be seen in element-web's webpack config.

## PDF viewer

The PDF viewer (behind the `feature_pdf_viewer` lab) renders documents with [pdf.js](https://mozilla.github.io/pdf.js/),
using the same technique: the document is drawn inside a second usercontent target, expected at `usercontent/pdf/`
relative to the root of the app, embedded as an iframe with `sandbox="allow-scripts allow-popups allow-popups-to-escape-sandbox"`.
Without `allow-same-origin` the iframe gets an opaque origin, so everything pdf.js builds from the untrusted
document — the canvases, the selectable text layer, link annotations, and the worker that parses the file —
is kept away from the app's storage, session and DOM. Popups are allowed so that a link in a document can open
in a new tab, and leave the iframe's restrictions behind so that the tab it opens is an ordinary one.

The app (`PdfViewer.tsx`) fetches and decrypts the attachment, checks its size and signature, and then talks to
the iframe over postMessage. The protocol is defined in `src/usercontent/pdf/protocol.ts`; in short, the app sends

```json5
{ type: "load", data: ArrayBuffer, position: { page, scale, left, top } } // the document, and where to open it
{ type: "go_to_page", page: 3 }
```

and the iframe answers with `ready`, `loaded` (page count), `page` (the page now at the top), `position` (the
reading position to remember) and `error`. The iframe posts `ready` to its parent, addressed to the origin it was
served by, with one end of a `MessageChannel`; everything else travels over that channel, so no message needs a
wildcard target. The app only takes the port from a `ready` posted by its own iframe's window with the `"null"`
origin a sandboxed iframe has, and both sides check the shape of every message before acting on it.

Two consequences of the opaque origin are worth knowing about:

- A worker's script has to be same-origin with the document starting it, and nothing the app serves is
  same-origin with an opaque origin. pdf.js's worker is therefore bundled into the iframe's script as a string
  and started from a blob URL. Chromium will not start a module worker from a blob URL in an iframe with an opaque origin,
  so a one-line classic worker `import()`s it instead, which all engines accept.
- `'self'` in a Content-Security-Policy has no meaning for an opaque origin (WebKit refuses the iframe's own
  scripts under it), so the iframe's policy is applied from its script once everything it needs from the app
  has loaded. From then on the iframe may start blob workers and use inline styles, and nothing else: no fetch,
  image, script or form can carry a decrypted document anywhere.

## Agent artifact viewer

The agent artifact viewer (behind the `feature_agent_artifacts` lab) shows a self-contained HTML file that an
agent in a direct message wrote: a chart, a timeline, a small slide deck. It is a third usercontent target,
expected at `usercontent/artifact/` relative to the root of the app, embedded with `sandbox="allow-scripts"`
only (the target runs its own script), so it has an opaque origin and can neither open popups, submit forms nor
navigate the app.

Artifacts are **static**: HTML, CSS and SVG, with no script at all. The target can show them with scripts too,
but only when the app loads it as `usercontent/artifact/?scripts=1`, which it does only with the
`feature_agent_artifacts_scripts` lab on as well. That mode has known leaks, listed below, and is not for use.

The app (`ArtifactViewer.tsx`) decrypts the attachment and sends its text with `{ type: "load", html, theme }`
(`src/usercontent/artifact/protocol.ts`); the target answers `ready`, `loaded` and `error` only, over the same
`MessageChannel` handshake as the PDF viewer. The target then:

- reads the mode from its address and applies its Content-Security-Policy from script, **before** it creates
  anything else. The policy allows inline styles and `data:`/`blob:` images, fonts and media, and nothing that
  leaves the frame: `connect-src`, `form-action`, `base-uri` and `frame-src` are all `'none'`. `script-src` is
  `'none'` too: the target's own script has already run when the policy goes in. Only the scripts mode has
  `script-src 'unsafe-inline'` instead;
- puts the artifact in a frame of its own, an `iframe` with a `srcdoc` and an empty `sandbox` (`allow-scripts` in
  the scripts mode). A `srcdoc` document inherits the policy of the document that creates it, so the target's
  policy is the artifact's, and the artifact's frame never gets the channel to the app;
- puts theme tokens (`--ea-fundo`, `--ea-texto`, `--ea-destaque`, …) for Element's light or dark theme ahead of
  the artifact's markup.

Some engines resolve, or connect to, a host named by `<link rel="dns-prefetch">` or `"preconnect"`, by a link,
or by a navigation, before the policy has a say. So, scripts or not, DNS prefetching is turned off before
anything else, and the target takes out of the markup before the frame parses it: nested frames, `<object>`,
`<embed>`, every `<link>`, `<base>`, `<meta http-equiv="refresh">`, declarative shadow roots, every `ping` and
every link target that is not in the page (`#…`) or a script URL. Links in an artifact therefore do nothing,
except in-page ones, which are written out as `about:srcdoc#…`: a `srcdoc` document resolves URLs against its
parent's address, so a bare `#…` would send the frame to the target's page, which the policy refuses.

In the scripts mode a guard script also runs in the artifact's frame before the artifact. The policy does not
cover WebRTC, which reaches a STUN or TURN server whatever `connect-src` says, and `frame-src` does not stop a
nested `srcdoc` frame, which would come with WebRTC of its own. So the guard removes the `RTC*` constructors,
does what the target does to the markup as markup is inserted, and refuses `attachShadow`, `setHTMLUnsafe` and
`document.write`, which would put markup out of its sight. If the guard fails, the frame stops parsing before it
reaches the artifact.

### Security gate

`apps/web/playwright/artifact-gate/` shows an attack artifact for each way out through a built app, as production
serves it, in Chromium, Firefox and WebKit. The baits are an HTTP server that records every connection, STUN and
TURN servers, and a DNS server that is the browser's only resolver. A script that runs proves it by posting to
the app and opening a peer connection.

Each case is exactly one way out, aimed at a host name of its own (`<case>.bait.test`), and names the one bait
its control must reach. The protected test passes only if no bait hears anything, no script runs, the app
accepts nothing, no window opens and nothing navigates. The control shows the same HTML in a frame with no
sandbox and no policy, and passes only if the case's own bait hears from the case's own host. A control that a
frame does not set off is tried again with the artifact as a page of its own: if it fires there, the control
fails; if it does not, the browser has no such channel and the control is skipped with that reason and the
console's. `summarize.ts` then reports each case and browser as passed, failed, or inconclusive (with or without
that justification), and the gate is green only with no failure and no unjustified inconclusive.

Browsers run with what users have: Chromium as Chrome itself rather than the headless shell, with a regular
profile and network prediction on (Playwright's default profile makes no DNS prefetch or preconnect); Firefox
with site isolation and speculative connections on, and with `<a ping>` on, which is off by default, so that the
protected run has to hold with it. `run-in-docker.sh` builds the app and runs the gate in the Playwright image,
without scripts as by default; `ARTIFACT_GATE_SCRIPTS=1` runs it as the scripts lab does.

What the scripts mode leaves open (the gate run of 02/12 with `ARTIFACT_GATE_SCRIPTS=1`):

- **Chromium resolves and connects to the host of a navigation the policy then refuses.** `location = …`, a
  refresh inserted by script, or a frame with a `src` inserted by script makes Chrome look up the host and open
  a TCP connection to it before showing "This content is blocked". No request is sent, but the host name itself
  can carry data to whoever runs its DNS. `location` cannot be overridden from script.
- **WebKit connects to the host of a `<link rel="preconnect">` inserted by script**, as it is inserted and so
  before the guard removes it.
- **A looping artifact stalls the app in WebKit, and in Firefox while the target is on the app's own site.**

All three need a script, which is why artifacts are static.
