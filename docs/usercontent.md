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
only, so it has an opaque origin and can neither open popups, submit forms nor navigate the app.

Unlike the PDF viewer, the untrusted content is code, so it never runs in the target's own document. The app
(`ArtifactViewer.tsx`) decrypts the attachment and sends its text with `{ type: "load", html, theme }`
(`src/usercontent/artifact/protocol.ts`); the target answers `ready`, `loaded` and `error` only, over the same
`MessageChannel` handshake as the PDF viewer. The target then:

- applies its Content-Security-Policy from script, **before** it creates anything else. The policy allows inline
  scripts and styles and `data:`/`blob:` images, fonts and media, and nothing that leaves the frame:
  `connect-src`, `form-action`, `base-uri` and `frame-src` are all `'none'`;
- puts the artifact in a frame of its own, an `iframe` with `sandbox="allow-scripts"` and a `srcdoc`. A `srcdoc`
  document inherits the policy of the document that creates it, so the target's policy is the artifact's, and the
  artifact's frame never gets the channel to the app;
- puts theme tokens (`--ea-fundo`, `--ea-texto`, `--ea-destaque`, …) for Element's light or dark theme ahead of
  the artifact's markup, and a guard script ahead of that.

The guard exists because the policy does not cover everything. WebRTC reaches a STUN or TURN server whatever
`connect-src` says, and `frame-src` does not stop a nested `srcdoc` frame, which would come with WebRTC of its
own. Some engines also resolve, or connect to, a host named by `<link rel="dns-prefetch">` or `"preconnect"`, or
by a link, before the policy has a say. So the guard removes the `RTC*` constructors; removes any nested frame and
any `<link>` as soon as it is inserted; strips every link target that is not in the page (`#…`) or a script URL,
and every `ping`; and refuses `attachShadow`, `setHTMLUnsafe` and `document.write`, which would put markup out of
its sight. DNS prefetching is turned off before anything else. The target does the same to the markup before the
frame parses it, and also drops declarative shadow roots and `<meta http-equiv="refresh">`. If the guard fails,
the frame stops parsing before it reaches the artifact.

### Security gate

`apps/web/playwright/artifact-gate/` shows an attack artifact for each way out through a built app, as production
serves it, in Chromium, Firefox and WebKit, and checks that no bait hears from it: an HTTP server that records
every connection, STUN and TURN servers, and a DNS server that is the browser's only resolver. Each attack also
runs as a control, without the target's protection, to show the bait can see that channel in that browser.
`run-in-docker.sh` builds the app and runs the gate in the Playwright image. Chromium runs as Chrome itself
rather than the headless shell, and Firefox with site isolation, as users have them.

What the gate leaves open, as of the first run:

- **Chromium resolves and connects to the host of a navigation the policy then refuses.** `location = …`, a
  refresh inserted by script, or a frame with a `src` inserted by script makes Chrome look up the host and open
  a TCP connection to it before showing "This content is blocked". No request is sent, but the host name itself
  can carry data to whoever runs its DNS. `location` cannot be overridden from script, so the guard cannot stop
  this; only the markup's own refreshes and frames are removed.
- **WebKit connects to the host of a `<link rel="preconnect">` inserted by script**, as it is inserted and so
  before the guard removes it. Links in the markup itself are removed before parsing.
- **A looping artifact stalls the app in WebKit, and in Firefox while the target is on the app's own site.**
  Chrome runs the sandboxed frames in a process of their own; Firefox does too only for a target on another site.
  Closing the panel then needs the browser's own "stop script".

These are why the lab stays off. Running artifacts without scripts (`sandbox=""` on the artifact's frame) would
close the first two, which need a script, and the loop.
