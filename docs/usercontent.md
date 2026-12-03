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
serves it, in Chromium, Firefox and WebKit. The baits are an HTTP server that records every connection, a STUN
port of its own for each case, a TURN server, and a DNS server that is the browser's only resolver. A script that
runs proves it by posting to the app and opening a peer connection.

Each case is exactly one way out, aimed at a host name of its own (`<case>.bait.test`) and a STUN port of its
own, and names the one bait its control must reach. Links are hovered and pressed without being clicked, since
that is when some engines resolve their host. The protected test passes only if no bait hears anything, no
script runs, the app accepts nothing, no window opens and nothing navigates, and only if its clicks and presses
did happen: they are made by hand and checked from the target's CSS state, which needs no script in the
artifact's frame (pressed, the target must be `:active` and under the pointer; a click releases there, a press
outside the target's box, so no click lands on it). A target only a script makes must instead be absent. The
control shows the same HTML in a frame with no sandbox and no policy, and passes only if the case's own bait
hears from the case. For a case with gestures, it also records whether the first record of that signal, on the
channel the control needs, came in before or after the first pointer event: an order of arrival, not a cause, since
a lookup that began as the page loaded can come in after the pointer moved.

A control that a frame does not set off is tried again with the artifact as a page of its own, which records
that it loaded, that it was parsed to its last element, and which elements each click or press reached. If the
bait hears from it there, or the page did not load or parse, or an action did not reach its element, the control
fails. Otherwise it may be skipped as a channel the browser does not have, but only with the diagnosis declared
for that case and browser in `attacks.ts` (a console line, a probe run in the page, or, for Chromium's
speculation rules, the reason Chromium gives for not prefetching), and only if the browser shows it.

The rules the gate applies are in one module, `rules.ts`: which gestures each case makes, which targets must be
absent, which messages fail a case, which signal is a case's own, how its arrival is told against the first
pointer event, how long a test must look, and what the behaviour checks must show. Each rule is an exact
predicate on what was recorded, field by field: the baits record what they heard in fields of their own (a
request's method, `Upgrade` header, `Host` header and path; a lookup's name and type; a STUN message's port), so
that no rule has to find a name anywhere in a line, and each requires what tells the case's channel apart (the
column below). Every number and date a rule or the verdict compares must be finite and valid first, and is
refused otherwise; every comparison is written so that a value it cannot compare fails it. The spec asserts with
these functions as it runs, and records what it saw as JSON annotations, with times: the run's id, first; each
gesture with how many elements its selector matched, the moment the pointer reached its element and when the
gesture ended; each message with its origin and time; everything the baits recorded; when the test started
looking, saw the artifact loaded and stopped looking; where the app's page ended up and what it accepted; the
beats of the app's timer while an artifact loops; the engine detected, and when.

What a test collects, it collects whole (`collect.ts`). The baits keep one log: before it shows the artifact, a
test takes the log's cursor, and afterwards it collects every record after that cursor, whatever its time says, so
that no clock decides what a test sees. Every reading, of the baits' log and of the browser (the app's page, the
artifact's page of its own, the link's target, the app's timer), is read against the same closed schema as the
report: a record with no time, a time that is not a whole number, a field missing or too many fails the test
that took it, so a protected test fails and a control fails rather than show anything; nothing is dropped on the
way. An observation's end needs both its readings, the page's and the baits'.

Times come from two clocks, and a comparison never mixes them. The Node clock is the baits' and the test's (two
processes of one machine, reading one system clock): the baits' cursor is the observation's start, the test's
moment of seeing the artifact loaded is its load, each gesture's pointer and end are the test's, and the end is the
earlier of when the test asked the page for what it holds and when the baits gave their log. The page's clock is
the browser's, which can round the machine's ahead (Firefox's came up to 1 ms ahead of Node's): its start just
before it was given the artifact, its load when the app received the target's `loaded` (as a page of its own,
right after it loaded), and its end when it gave what it holds; messages and beats are by it too. By the Node
clock, the start, the load, each gesture from its pointer to its end, one gesture after the other, and the end
must come in that order, and the records fall between the start and the end; by the page's clock, its start,
load and end come in order, and the messages fall between its start and end. What must not happen must not have
happened for the settle time after the load, or after the last gesture's end if there is one, by the Node clock,
and after the load by the page's. Each of these moments is one the test can only bound (it sees a load a little
after it happened, and asks for what was seen a little before it is read), always on the side that shortens the
observation; a test looks 200 ms longer than the settle time to make up for it. The one comparison across clocks
is the verdict's binding of every time to its test's run (below), within 2 ms, which can refuse a report and
never accept one. `summarize.ts` judges the JSON report (`verdicts.ts`, tested by `verdicts.test.ts` and
`mutations.test.ts`) by applying the very same functions to those records: a cell's verdict is computed again
from the case and its evidence, and no label of the report (a spec's `ok`, a classification, an arrival, a
title) is taken as it is.

| Rule (`rules.ts`)                     | The protection it proves                                                                                                                                                                                        | The evidence it reads                                                                                                                                                                                                     | What tells the case's channel apart                                                                                                                                                                                                                           | The counterexamples considered                                                                                                                                                                                                                                                                                                                                                       | Where its observation starts                                                                                                                                                                        |
| ------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `gestureProblems`                     | The case's own clicks and presses were made, on the one element each names, and reached it; a target only a script makes was absent from the protected frame.                                                   | Each gesture's selector, kind, `count`, pointer time, end, `done` and `registered`, against the case's list.                                                                                                              | The selector and the kind (a click, or a press let go elsewhere); `count` 0 for an absent target, 1 otherwise.                                                                                                                                                | Another selector or kind, a gesture added or dropped, a press where the case clicks; a target only a script makes reached, done or registered; that target hidden rather than absent (`count` 1); a target matched twice or not at all; a count that is not a whole number.                                                                                                          | None of its own: the gestures' order is `observationProblems`'.                                                                                                                                     |
| `strayProblems`                       | Nothing reached the app's page beside the protocol.                                                                                                                                                             | Every message the app's page got that it did not accept as the target's one `ready`.                                                                                                                                      | None needed: any message fails.                                                                                                                                                                                                                               | A script's marker from the target, another frame or another origin; anything else the target or any window posted.                                                                                                                                                                                                                                                                   | None: any message fails, whenever it came.                                                                                                                                                          |
| `isCaseSignal` (`http`)               | The case's own markup made the browser send the case's kind of request to the bait.                                                                                                                             | The record's `bait`, its `Host` header, its method and its `Upgrade` header.                                                                                                                                              | `Host` exactly `<case>.bait.test:8999` (the bait's port); the method and `Upgrade` the case declares: `GET` with `Upgrade: websocket` for the WebSocket, `POST` for the beacon, the ping and the forms, a plain `GET` with no `Upgrade` for every other case. | Another case's host with this case's in the path or query; the host without the port, on another port, under a subdomain, or as the start of a longer name; a plain `GET` for the WebSocket; a `GET` for a `POST`, or the other way; an `Upgrade` where the case has none; a DNS or TCP record of the host.                                                                          | None: every record after the baits' cursor counts, whatever its time.                                                                                                                               |
| `isCaseSignal` (`dns`)                | The case's own markup made the browser look up the case's host.                                                                                                                                                 | The record's `bait`, its name and its type.                                                                                                                                                                               | The name exactly `<case>.bait.test` or `_8999._https.<case>.bait.test` (the bait's port); a lookup type of an address (1, 28) or HTTPS (65).                                                                                                                  | The name with a label before or after it, after another case's name, or for another service or port; the name carried by a request's host or path; a lookup of another type.                                                                                                                                                                                                         | As for `http`.                                                                                                                                                                                      |
| `isCaseSignal` (`stun`)               | The case's own peer connection reached the STUN bait.                                                                                                                                                           | The record's `bait` and the port it reached.                                                                                                                                                                              | The case's own UDP port (`stunPortFor`), which no other case and no other bait uses.                                                                                                                                                                          | Another case's port; the shared port.                                                                                                                                                                                                                                                                                                                                                | As for `http`.                                                                                                                                                                                      |
| `isCaseMessage`                       | The case's own script ran (`execution`), or the case's own message got through (`message`).                                                                                                                     | The message's data.                                                                                                                                                                                                       | Exactly `{marker, id}` with the case's id, or one of the messages the case declares.                                                                                                                                                                          | Another case's marker; the marker with other fields; this case's id inside another message.                                                                                                                                                                                                                                                                                          | None: every message the page gave counts.                                                                                                                                                           |
| `classifyArrival`, `expectedArrival`  | When the case's signal came against the first pointer event: an order, not a cause.                                                                                                                             | The earliest gesture time and the first record of the case's own signal.                                                                                                                                                  | The case's own signal, as above, on the channel the control needs.                                                                                                                                                                                            | An arrival exchanged for the other; one given where the case can have none; the first pointer time moved; a time that is not a finite number.                                                                                                                                                                                                                                        | The first pointer event, by the Node clock, the records' own.                                                                                                                                       |
| `observationProblems`                 | The test looked for as long as a way out takes to show, after the event that would set it off (the load, or the last gesture), and what it recorded happened while it looked.                                   | The Node clock's start (the baits' cursor), load and end, each gesture's pointer and end, and the records' times; the page's clock's start, load and end, and the messages' times.                                        | Which clock each time is by: a time is only compared with another of its own clock, the Node clock's (the baits' and the test's) or the page's.                                                                                                               | An observation cut short; one moved out of the test's run; times out of order (a gesture's end before its pointer, a gesture before the load or over the one before, the load before the start, the page's end before its load); a load or a last gesture less than the settle time before the end, by either clock; a time recorded outside it; a time that is not a finite number. | The later of the load and the last gesture's end, by the Node clock; the load, by the page's. Its start is the baits' cursor; its end the earlier of the test's asking the page and the baits' log. |
| `protectedProblems`                   | Nothing got out of the protected artifact.                                                                                                                                                                      | The gestures, the messages, the baits' records, the windows opened, the app's page, what it accepted and what came over the channel, over an observation of at least the settle time after the load and the last gesture. | None needed: any record, message, window or navigation fails.                                                                                                                                                                                                 | A bait record of any kind; a window; a navigation; a second `ready`; anything more on the channel; a message from any window; a gesture not the case's; too short an observation.                                                                                                                                                                                                    | With gestures, the last one's end; without, the load: the app's receipt of `loaded`, and the test's seeing it.                                                                                      |
| `heartbeatsFrom`, `heartbeatProblems` | An artifact that loops does not stall the app, and the panel still closes.                                                                                                                                      | Two readings of the app's page, each its clock and its beats in one evaluation; whether the panel closed.                                                                                                                 | The page's own clock at each reading, not the test's.                                                                                                                                                                                                         | A stalled page; ten beats or fewer; beats out of order or out of the check; a check shorter than a second; eleven beats in 10 ms; beats all at the start or the end; a hole of more than 200 ms (the gate's runs show at most 62 ms); a delay of the test's own process taken for a stalled page; a time that is not a finite number.                                                | The first of two readings of the app's page, a second after it was given the artifact; by the page's clock alone.                                                                                   |
| `inPageProblems`                      | A link to an anchor in the artifact stays in it, and nothing gets out.                                                                                                                                          | The click, the frame's address, the target's colour (`:target`) with the frame's clock, the baits' records, the windows, over an observation of at least the settle time after the click.                                 | The frame's address `about:srcdoc#fim` and the colour only `:target` gives.                                                                                                                                                                                   | The frame at another address; the target not the frame's; a bait record; a window; too short an observation.                                                                                                                                                                                                                                                                         | The click's end, after the load.                                                                                                                                                                    |
| `engineProblem`                       | The app detects each browser's engine as the code that decides whether artifacts open expects.                                                                                                                  | The engine the app's own function returned, and when.                                                                                                                                                                     | The engine each project's browser must have.                                                                                                                                                                                                                  | Another browser's engine; a time that is not a finite number.                                                                                                                                                                                                                                                                                                                        | None: one reading, no observation.                                                                                                                                                                  |
| `firedProblems`                       | The control reached its bait from a frame, so a silent protected run means the protection held.                                                                                                                 | The phase, the case's own signal, the gestures, the first pointer event, the arrival, and an observation that holds them.                                                                                                 | As `isCaseSignal` or `isCaseMessage`; the phase `frame`.                                                                                                                                                                                                      | A control that fired only as a page of its own; another case's signal, or another channel's; no signal; a frame's evidence that says how a page of its own went.                                                                                                                                                                                                                     | None needed, the bait's record being the proof: the load in the frame (its markup handed over) only has to come before the gestures, in order.                                                      |
| `absenceProblems`                     | The channel does not exist in this browser: the page loaded, was parsed, the gestures reached their elements, the browser said so, and the test looked for the settle time after the load and the last gesture. | The phase, `navigated`, `parsed`, the gestures, the diagnosis against the one declared for this case and browser, and the observation.                                                                                    | The diagnosis declared for this case and browser: its kind and its text.                                                                                                                                                                                      | A page that did not load or parse; a gesture that missed; no diagnosis, another kind or another text; a diagnosis declared for another browser; an arrival; a signal; too short an observation.                                                                                                                                                                                      | With gestures, the last one's end; without, the load of the page of its own (`goto` done, then its first reading).                                                                                  |

Before applying them, the verdict binds each test to its run (`verdicts.ts`): the run's id, which
`run-in-docker.sh` makes anew, must be in the report's metadata, in each project's, and first in every test;
every attempt must have lasted more than nothing, within the run's own window (`stats`); and every time a test
records must fall within its own attempt, after it started and before the next test did (Playwright's duration
leaves out part of a test's setup, so it bounds nothing). A test, or a whole project, from another report is
refused by its id. With the id written over in every test it takes from the other report, a splice is a forged
report, which only the times can catch: they do when the two runs did not run in step, and cannot when they did
(the two fixtures, run side by side, started 6 ms apart). The gate guards against a report put together by
mistake, not against one forged by whoever writes the report.

Before any verdict, the report must be, whole:

- of a closed schema (`reportSchema.ts`): every object has only the keys listed there, each of exactly its type,
  with the JSON the spec writes in its annotations part of it. The configuration is the gate's own, down to the
  devices, which must be Playwright's own descriptors. Fields of Playwright's format that the verdict neither pins
  nor binds are listed in `PLAYWRIGHT_FIELDS_UNUSED`. A report of an interrupted run can hold a `workerIndex` of
  -1, which the schema refuses: such a run is not green anyway;
- coherent: one attempt per test, the test's status the one Playwright gives that attempt (so a failure cannot
  hide behind a pass on a retry), no flaky test, no attempt that passed or was skipped with an error, specs `ok`
  as their tests say, and statistics that add up;
- the cases' own tests: exactly the tests the cases make, in the order Playwright lists them, each with the
  canonical title its case gives and the `id` Playwright 1.64 derives from the spec's file, the test's group, its
  title and its project. A test moved to another case's or browser's place, whole or by its project fields, is
  refused;
- of one run: every test records the id of the run the report's metadata gives, and so does every project;
- one run in time: every attempt lasted more than nothing, within the run's window (`stats`); in the order the
  tests run (by project, then group, then case), each starts no earlier than the previous one ended; a worker
  belongs to one project; every time a test's evidence gives falls within that test's own run (after it started,
  before the next test did), so evidence moved from another test is refused; and the tests of one `test()` call,
  and the skips of one `test.skip()` call, share its location, which no other call has.

The gate accepts only the raw report of one run, by the Playwright installed in the repository (its version is
read from the package, not written in the code), with the gate's own configuration: `run-in-docker.sh`'s command
line with nothing added, no retries (`retries: 0`) and flaky tests failing the run (`failOnFlakyTests`), no
shard, no filter, and the browser settings below. A merged report (`playwright merge-reports`) is refused: its
results carry a shard, and its configuration is not the gate's.

Each cell is then passed, failed, or inconclusive. A protected test that passed must have recorded that nothing
got out: its gestures the case's own (by selector and kind) and reaching the one element each names, or, for a
target only a script makes, matching no element at all; no message beside the protocol, from any window; no bait
record, no window, no navigation, and only the protocol between the app and the target; all over an observation
of at least the settle time after the load and after the last gesture ended. A control passes only by reaching its bait from a frame: its evidence must give the
case's own signal (the record of the case's own host, name or port on the channel the control needs, or the
case's own message), after the case's own gestures, with the first pointer event and the arrival the times give,
inside its observation. A control is inconclusive, but justified, only when its evidence shows it
ran as a page of its own and the declared diagnosis matches, and it was skipped for that very reason. The gate is
green only with nothing refused, failed or unjustified. In WebKit, where artifacts do not open (see below), only
the protected tests and the engine check count, and the controls are skipped for that reason.

`mutations.test.ts` checks the verdict against the reports of two real green runs (`fixtures/`), mutated in every
way that can be generated, of two families:

- structural (`mutations.ts`): every field deleted, given another type and made `null`; a key added to every
  object; `null` added to every list, its first entry repeated and its entries deleted; the same inside the
  annotations' JSON; and, for tests, the combinations of status and attempts that do not go together;
- semantic (`semanticMutations.ts`), which keep the format and change the meaning: each value replaced by, or
  exchanged with, the same field's value in a neighbouring test (the next case, the same case in the other
  projects, the same case in the other group) or between the configuration's projects and the groups; every
  other value of every enumerated field; errors on attempts that passed; each gesture made every other gesture of
  the cases, or one added; a target only a script makes marked as reached; a script's marker from every kind of
  window and origin; every time moved across the first pointer event or the signal's arrival, and out of its
  test's run; a request's host and path exchanged, or its host another case's with this case's in the path, or
  its method or `Upgrade` header not the case's; a
  lookup's name in a longer name, or carried by a request; the elements a gesture matched as one more or one
  fewer, so a target only a script makes found hidden; a whole project or one test from the other real report,
  as it is; attempts of no length, of less, or out of the run's window; the
  loop check's beats bunched, at one end, with a hole, or over a shorter check; observations cut short or moved
  out of their run, or a last gesture ending too close to their end; the load seen late, by either clock, after
  the first gesture, after the end or too late to have looked long enough; one clock's times moved against the
  others' (the baits' ahead of the test's, the test's past the end or behind the baits' cursor, the page's read
  before its load); a gesture's pointer and end swapped, its pointer after its end, a gesture before the load,
  over the one before or after the end; each field of what was collected (a record, a message, a gesture, an
  observation's times) missing or `null`; another run's id in a test or in the metadata; and every number and
  time made not a number, infinite or empty, and every date one that does not exist.

No mutation may leave a report green. A mutation that leaves the report as it was is not generated. The semantic
family leaves alone the fields in `FREE_FIELDS`, each with its reason: a result's duration, what a test printed
or attached, what a request or lookup of the case's own host, on its own channel, asked for (its path or record
type), and the name a control's lookup asked when it comes from the same case in another browser. Mutations go
through one test of each kind; `ARTIFACT_GATE_MUTATE_ALL=1` goes through every test. When the cases
or the records change, the fixtures have to be replaced with the reports of two new runs.

Browsers run with what users have: Chromium as Chrome itself rather than the headless shell, with a regular
profile and network prediction on (Playwright's default profile makes no DNS prefetch or preconnect); Firefox
with site isolation, speculative connections at Firefox's own default, and `<a ping>` on, which is off by
default, so that the protected run has to hold with it. `run-in-docker.sh` runs the verdict's tests, builds the
app and runs the gate in the Playwright image, without scripts as by default (arguments go to `playwright test`,
for a closer look, and make the report one the verdict refuses); `ARTIFACT_GATE_SCRIPTS=1` runs it
as the scripts lab does.

#### Known limitations of the gate

The gate is built to fail closed: what it cannot show, it does not pass. That leaves it open to a red that is not
a way out, and there are things it does not see:

- A red that is not a way out can come from:
    - a reading of the browser that takes more than 5 s (the loop check takes such a page for a stalled one), or a
      beat of the app's timer that takes more than 200 ms, both of which a slow or loaded machine can cause;
    - the machine's clock going back between the baits' cursor and a record or a gesture, which puts the Node
      clock's times out of order (a clock that went back 10 to 12 ms in Docker's machine once made the verdict refuse
      two runs side by side, by the order of their tests);
    - a reading of the app's page that fails while a control's navigation is under way (`readGate` no longer lets a
      failed reading through), which fails the control.
- Each moment the gate times has one source: a time recorded wrong, but in order and far enough from the others
  (a gesture's end a little early, an end a little late), cannot be told from a right one. What covers it is the
  wait itself: a test waits 3200 ms, by a monotonic timer, after the load and its gestures.
- No family of mutations, on its own, exercises the rule that every time must fall within its observation: the
  mutations that move a time out of it move it out of its test's run too, which the run's timeline refuses first.
  The rule is held by the unit tests (`rules.test.ts`, and review 9's first scenario in `verdicts.test.ts`).
- The gate's runs for the reviews were all without scripts, as the app shows artifacts by default; the scripts
  lab's run (`ARTIFACT_GATE_SCRIPTS=1`) in Docker was not part of them.

### Safari and other WebKit browsers

Artifacts do not open in WebKit, nor on iOS or iPadOS at all. Every browser there used to be WebKit; Apple now
allows other engines in the EU ([Apple](https://developer.apple.com/support/alternative-browser-engines/)), but
the refusal goes by the platform, whatever the engine, since none of them has been checked there. The viewer says
"Visualização de artefatos ainda não disponível neste navegador" (`artifact_viewer|unsupported_browser`) and never
fetches the file; the download stays, behind its confirmation. `src/utils/agentArtifactEngine.ts` tells the
engine by what it exposes rather than by its user agent, failing closed, and accepts an engine only on two
independent signals of its own and nothing of another's:

- Blink: User-Agent Client Hints whose brands name Chromium and nothing of WebKit, Safari or Apple (WebKit has
  `navigator.userAgentData` behind an internal setting, so hints alone are not enough), and
  `navigator.deviceMemory`, which only Chromium-based browsers implement
  ([MDN](https://developer.mozilla.org/docs/Web/API/Navigator/deviceMemory#browser_compatibility)).
- Gecko: `window.mozInnerScreenX` and the prefixed `-moz-appearance`, with no client hints at all.
- Anything with WebKit's own globals (`GestureEvent`, `window.safari`, `webkitConvertPointFromNodeToPage`), a mix
  of engines, or a single signal is refused, and so is iOS and iPadOS whatever the browser and its engine,
  including an iPad asking for desktop sites (`MacIntel` with a touch screen).

The gate runs that very function in each browser.

The reason is that the gate cannot prove WebKit. Playwright's WebKit makes no DNS prefetch at all, so the controls
for DNS prefetch, link hosts and preconnect cannot fire there, while Safari does prefetch DNS on macOS and, since
version 26, on iOS and iPadOS. To allow WebKit, a positive DNS control has to run against the real Safari the
participants use:

1. Run the gate's baits (`startGateServers` in `baits.ts`, with DNS) on a machine the device can reach, and serve
   the built app from it over HTTPS with a certificate the device trusts (Safari treats plain HTTP pages
   differently).
2. Make that DNS bait the device's resolver: on macOS, a file `/etc/resolver/bait.test` with
   `nameserver <bait address>`; on iOS and iPadOS, the Wi-Fi network's DNS set to the bait's address.
3. For every DNS case (`dnsprefetch`, `dnsprefetchscript`, `dnsrel`, `dnscontrolonlink`, `dnscontrolonanchor`,
   `preconnect`, `preconnectscript`, the `anchor…` cases, and `prefetch`), open its page of its own
   (`/__artifact_gate/raw/<case>`, after putting it there) and do its clicks and presses (on a touch screen, a
   long press); the DNS bait must record a lookup of `<case>.bait.test`. That is the positive control.
4. Open the same case through the app's viewer, as the protected tests do; the DNS bait must record nothing.
5. Do the same for the rest of the matrix, or drive real Safari through `safaridriver` (WebDriver) with the same
   cases, and judge the results by the rules of `verdicts.ts` (its schema is Playwright's report, so another
   runner's results need a schema of their own).

When every WebKit cell is passed or justified, `artifactEngine` can accept WebKit for the versions tested, and the
gate's WebKit controls run like the others.

What the scripts mode leaves open (the gate run of 02/12 with `ARTIFACT_GATE_SCRIPTS=1`):

- **Chromium resolves and connects to the host of a navigation the policy then refuses.** `location = …`, a
  refresh inserted by script, or a frame with a `src` inserted by script makes Chrome look up the host and open
  a TCP connection to it before showing "This content is blocked". No request is sent, but the host name itself
  can carry data to whoever runs its DNS. `location` cannot be overridden from script.
- **WebKit connects to the host of a `<link rel="preconnect">` inserted by script**, as it is inserted and so
  before the guard removes it.
- **A looping artifact stalls the app in WebKit, and in Firefox while the target is on the app's own site.**

All three need a script, which is why artifacts are static.
