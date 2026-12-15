# DeepSeek provider, model and reasoning selection

Creation, Bot settings, the composer, `/model` / `/effort`, and
`tarobot bots model` share the Host-owned DeepSeek catalog. The catalog comes
from the installed Harness CLI's public `session/modelCatalog` method. It
contains complete provider/model identities and model-specific reasoning
choices; models with the same name remain distinct.

The client treats choice IDs as opaque. Ordinary identities retain
`provider/model/path`; exceptional IDs use a namespaced percent encoding so a
slash in the provider, or a literal percent/space in an ID, cannot change the
route. Legacy bare model IDs are resolved only when unambiguous. DeepSeek IDs
may occupy up to 512 characters. Labels never contain provider failure details,
credentials, API mappings or arbitrary plugin configuration.

An empty effort follows native defaults. `off` explicitly disables reasoning
when the selected native model advertises it. Other supported public effort
names are offered only when present in that model's metadata. A model with no
reasoning metadata offers default only. Unknown native effort names are not
invented as App controls; following that model's native default remains possible.
`/effort default` clears an override; `/effort off` preserves the literal native
choice. The same distinction applies to CLI `--effort`.

Discovery uses the configured executable, environment, workspace and web
profile. A Host (and every managed Bot, through `TAROBOT_HOST_DIR`) reads in one
persistent private home, `<host directory>/deepseek-catalog/home`, one read at a
time across processes (a file mutex). The first read mirrors the whole shared
web profile into it, as a Bot's own start does. A 511 MB shared profile took
about 40 seconds and 514 MB to mirror on a previously measured Windows host. Later reads compare a signature of the
shared packages (root entry names, each package directory and manifest, the
package managers' records) and, while it is unchanged, only refresh the
profile's root files; a package file edited in place without any of those
changing is picked up at the next full mirror. A directory linked into the
profile's root stays a link between reads. A shared home with no `profiles`
directory empties the mirror. Credentials, configuration and anything dsh
wrote are removed after each read; credentials are copied for the read, never
linked. A process without a Host directory reads in a temporary home that is
removed afterwards, and temporary homes left by earlier versions are swept.
Only the public catalog is requested: no Session is created and no prompt,
selection or native settings write is sent.

The Hub keeps each engine's list for five minutes and then serves it, marked
stale, while one replacement is read; an unanswered read is retried no sooner
than 15 seconds later, so opening New Bot again does not start dsh each time.
"Refresh models" asks the Hub for a new read of that engine (`refresh=<engine>`
on `/api/bots/catalog`). DeepSeek Bot creation reuses a complete catalog that
answered within two minutes for the same executable, environment, workspace
and source configuration. If another read for that configuration is already
in progress, creation waits for it. An expired, incomplete or missing catalog
requires a new read. A provider, model or effort that the resulting catalog
cannot verify prevents registration. The catalog read runs outside the Bot
mutation queue. Before registration, the Host checks authorization, shutdown
and drain state, the request ID, and the current catalog inputs and revision.

Reads of one configuration never overlap: a read that has not answered is
joined, including by a refresh. A passive read may reuse a ready answer for 30
seconds. Bot model settings and the composer send an explicit refresh when the
user clicks Reload. The Hub passes the refresh flag to Gateways that advertise
support for it. An older connected Gateway still rereads settings through its
ordinary catalog path. Explicit refresh on a capable Gateway and changing model
settings perform a native read. Sending unchanged model settings uses the passive catalog and
leaves the stored settings intact. Failed answers are retried on the next read. A replacing read first waits up to three seconds for the previous child to
exit and its private home to be removed; if that does not happen, it answers
unavailable without starting another child.

For New Bot and CLI requests that opt into the longer Windows budget, the lock
wait and private profile preparation share 60 seconds. Once the mirror is ready, DSH gets a separate 30 seconds to
start and return the catalog, on both first open and explicit reload. A New Bot
form on an updated Host defers the initial DSH probe until DeepSeek is selected.
A deadline expiry prompts a retry. A provider-reported failure prompts the user
to check that provider. Unknown errors retain neutral guidance. Legacy and background reads retain the
short budgets, including when a legacy caller joins a longer probe. An opted-in
caller can reuse a short read that succeeds. A short deadline expiry can trigger
one shared longer read after rechecking authorization and catalog inputs. The
longer preparation window includes cleanup of the previous read.

For existing Bots the Hub asks a capable DeepSeek Gateway to prepare the
catalog before taking the dispatch barrier. The Gateway uses its own CLI,
workspace and source profile. The query gets 30 seconds, separate from
preparation of a shared mirror (60 seconds on Windows, 30 elsewhere).
The client allows 112 seconds including a possible short probe and transport
overhead. A fresh selection is checked against DSH again. Model and effort
share the prepared result through a Gateway-local handle. Changing the profile
or superseding that read invalidates the handle. A manual reload always
bypasses a settled result. The final settings RPC keeps its 18-second bound
and the original revision, authorization and cancellation checks.
Older Gateways retain their existing passive (7 seconds) and refresh
(12 seconds) budgets.

The twelve-second budget comes from cold reads of DSH 0.2.2-rc.5 with synthetic
providers on a 10-core Apple Silicon Mac (2026-11-21), all under other load:
1.7–2.6 s (8 reads, 1-minute load 6–7), 1.8–5.6 s (12 reads, load 10–12), and an
independent sample of 4.1–7.0 s plus one read over 7.04 s (load 8–19). An idle
Mac and Windows were not measured.

`ready`, `no-models`, and `unavailable` distinguish a healthy catalog, no configured
models and failed discovery. Partial provider failures are unavailable even if
some displayable choices remain. A failed refresh retains saved values and the
client draft. Unavailable catalogs, deleted routes and unsupported reasoning
choices reject mutations without replacing the config. Model and effort use the
existing shared revision and file mutex, so a stale device or concurrent edit
cannot overwrite another change. An exact no-op remains safe when discovery is
unavailable. Older Hosts without catalog status retain their existing API behavior.

A ready catalog gives the follow-default choice the resolved DSH default's
provider/model identity. When DSH has concrete models but no usable default
(never set, or pointing to a removed route), that choice has no identity and the
Host refuses it. Creation, Bot settings and the composer quick menus share
`deepSeekDefaultUnavailable` to recognize this case: they disable follow-default,
say that no usable default model is set and ask for a specific model. They
neither rewrite the saved value nor pick a model for the user, and an existing
Bot can be corrected by choosing one. Once DSH reports a default again,
follow-default becomes selectable on the next catalog read. Older Hosts, other
engines and unavailable catalogs are unaffected. Effort-only settings do not
receive the model catalog and still report the Host's refusal after submission.

At each native task boundary, the adapter revalidates the exact route and effort
against native metadata and checks the native selection acknowledgement. Changed
settings are explicitly applied even if the remote follow projection is still
showing the preceding choice. Existing sessions and active turns are not reset.
Harness persists choices in each Bot's private profile; the shared profile is
never updated by Bot selection. The existing Host-start mirror refreshes that
private profile from shared native configuration. Changes to shared provider
configuration or defaults while a worker is running require its normal idle
restart; catalog refresh does not mutate a live worker's profile.

Regression coverage: `deepseek-models`, `deepseek-model-settings`,
`deepseek-native-model-settings`, `deepseek-bot-creation`, `host-cli-model`, and
`core-engine-command-rules`, plus the existing adapter/settings suites. Client
coverage lives in `deepseek-model-settings` and `composer-model-controls` browser
specs. Local native validation used DSH 0.2.2-rc.5 and two isolated Bot homes. A
metadata-only probe made zero provider requests. A separate fixed-response
loopback probe ran three native turns, checked distinct provider routes and
opaque IDs in outgoing requests, and verified native request headers for off,
no override, and restored medium. Harness also generated one local title request.
The shared profile hash stayed unchanged. These are local native/loopback checks,
not paid-provider execution or installed-device acceptance.
