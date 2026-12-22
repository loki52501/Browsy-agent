# Notte, explored hands-on

Date: 2026-12-21 (UTC). API base `https://api.notte.cc`. Spec: `GET https://api.notte.cc/openapi.json` (600 KB, 190 operations; it matched the wire on every field checked). Probe scripts: `explore/notte/*.ts`. Raw, masked request and response logs: `explore/notte/out/*.jsonl` and `*.json`. All timings were measured from this PC (Windows, India region) with Node 22 `fetch`. Each figure is one run unless a count is given.

Key facts before the sections:

- `.env` defines `NOTTE_API_KEY` twice (lines 19 and 29) with different values. Both are valid (200 on `/usage`). `process.loadEnvFile` keeps the last one, so everything here used line 29.
- Something else was using this key during the run. Today's list shows 4 proxied, untagged sessions I did not start (60f2c6a5, dab9ddfd, ac1bfff4, a02a6a24), and one more (a6ce25f1) still active at the end. Two of them used idle 30, which matches `src/browser/notte.ts`. They account for most of the spend delta (section 8).
- Every probe session carries the tag `probe=browsy-explore` (except the one `notte.ts` started, because it sends no tags). That is how mine can be told apart.

## 1. Sessions

**Tried.** `POST /sessions/start` with `{}`, then 3 starts with explicit options, then 4 invalid bodies. Also `GET /sessions/{id}`, `GET /sessions/{id}/debug`, `GET /sessions`, `DELETE /sessions/{id}/stop` (twice on the same id), and `stop?wait=true`.

**Start request** (`ApiSessionStartRequest`). The fields that matter, with their real defaults:

| field | default | notes |
| - | - | - |
| `proxies` | **`true`** | `true` = Notte residential proxy at $10/GB. `false` = traffic leaves Notte's own IP. Can also be a list such as `[{"type":"notte","country":"us"}]` (seen on an existing profile). |
| `idle_timeout_minutes` | 3 | 1..30. Over 30 gives 422. Must be <= max. |
| `max_duration_minutes` | 15 | Plan cap **300** on this key (1440 is refused with a 422 that names 300). |
| `solve_captchas` | `true` | |
| `viewport_width/height` | null | Min 320 x 500. Null echoes back as null. |
| `headless` | not accepted | Not in the request schema. Every response says `"headless": true`. |
| `profile` | null | `{ id, persist: bool=false, indexed_db?: [...] }` |
| `vault_id` | null | Not echoed in the start response. |
| `tags` | {} | <= 20 keys. Echoed back. Filterable in `GET /sessions?tags=`. |
| `record_session` / `log_session` | true / true | Turn off replay or steps and logs. |
| `browser_type` | `chromium` | Also `chrome`, `chrome-nitro`, `chrome-nightly`, `chrome-turbo`. |
| others | | `user_agent`, `chrome_args`, `aspect_ratio`, `extra_http_headers`, `block_ads=true`, `dialog_policy=auto` (Notte answers dialogs), `advanced_stealth`, `os` (windows, macos, android), `auth_ids`, `extensions`, `browser_size`, `preset_id`. |

**Start response** (`SessionResponse`, real, secrets masked):

```json
{
  "session_id": "28d6e053-a210-47b4-b370-58f74172df90",
  "idle_timeout_minutes": 3, "max_duration_minutes": 15, "timeout_minutes": 3,
  "created_at": "2026-12-21T05:02:26.063996Z", "closed_at": null,
  "last_accessed_at": "2026-12-21T05:02:26.199158Z", "duration": "PT0.135162S",
  "status": "active", "close_reason": null, "steps": [], "error": null,
  "proxies": true, "browser_type": "chromium",
  "network_request_bytes": 0, "network_response_bytes": 0,
  "user_agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) ... Chrome/159.0.0.0 Safari/537.36",
  "viewport_width": null, "viewport_height": null, "solve_captchas": true,
  "cdp_url": "wss://us-prod-cdp.notte.cc/s/<masked:548>",
  "playwright_url": "wss://us-prod-cdp.notte.cc/s/<masked:548>/playwright",
  "viewer_url": "https://console.notte.cc/static/viewer?ws=<masked:1919>&jwt=<masked:412>",
  "web_bot_auth": false, "auth_ids": [], "system_hidden": false,
  "started_without_proxy": false, "tags": {"probe": "browsy-explore"}, "headless": true
}
```

Types: ids are UUID strings. Times are ISO-8601 UTC. `duration` is an ISO-8601 duration string (`PT1M4.06S`), not a number. `status` is one of `active | authenticating | closed | error | timed_out | paused`. `close_reason` is one of `manual | idle_timeout | max_duration | error | unknown`. `pausable` and `warnings` show up only on some reads.

**`GET /sessions/{id}/debug`** returns more credential URLs: `debug_url`, `ws.cdp`, `ws.recording`, `ws.logs`, and per tab `tabs[].{metadata{tab_id,title,url}, debug_url, ws_url}`.

**`GET /sessions`** defaults to `only_active=true`, and `page_size` goes up to 100. List items carry `cdp_url`, `viewer_url` and `playwright_url` as null. Only the start and status reads return them.

**Timings** (measured):

| what | ms |
| - | - |
| start, `proxies:false`, n=7 | 125, 136, 140, 149, 152, 154, plus one at 40 |
| start, defaults (`proxies:true`), n=2 | 553, 718 |
| start with `profile` | 622 |
| start, then CDP attached to the page target (no proxy) | 143 total |
| stop, n=8 | 20-32 |
| stop with `persist:true` profile | 220 |
| `stop?wait=true` | 867 |
| status GET | 18-79 |

A start returns in about 140 ms and CDP attaches within a few ms after that, so a browser was ready (inferred: a warm pool). Proxied starts cost an extra ~0.5 s.

**Surprises**

- `proxies` defaults to **true**. Every session we start without `proxies:false` is billed at $10/GB residential. `src/browser/notte.ts` sends no `proxies` field.
- Stop is idempotent. A second stop returns 200 with the same closed body.
- A `GET` status read right after a successful stop returned `status: "active"`, `closed_at: null` and a different `cdp_url` form (`wss://us-prod.notte.cc/sessions/{id}/debug?token=...`). Seconds later the list shows it closed. Treat the stop response as the source of truth, not an immediate read.
- Every REST call on a session, a status GET included, moves `last_accessed_at`. So polling status keeps a session alive (seen in `out/10-idle-pause.json`).
- The account has two error-body shapes for 422s. Validation errors look like `{"status_code":10422,"message":"1 validation error: {...}","data":null}`. Domain errors look like `{"detail","session_id","status","error","message"}`. Query-parameter validation uses FastAPI's `{"detail":[{"type","loc","msg","input"}]}`. A closed-session cookie read returns 410 `{"error":"Session closed","detail","close_reason"}`.

## 2. Driving with our code (src/browser/notte.ts + cdpSession)

**Tried.** `notteBrowser({apiKey}).open()` unmodified, then observe, navigate to https://example.com, observe, click the "Learn more" link, observe 5 more times, and run_js x3. Then the same steps with `cdpSession` on a session I started with `proxies:false` (`out/02-drive.json`).

**Result: it works.** Navigate, observe and click all succeed. The click lands on `https://www.iana.org/help/example-domains`, and `navigator.webdriver` is `false`. Nothing broke.

**Per-action latency over CDP:**

| step | notte.ts as written (proxied) | proxies:false |
| - | - | - |
| open (start + attach) | 375 | 143 |
| observe | 22-26 | 20-27 |
| navigate example.com (incl. settle) | 1110 | 489 |
| click link (navigates, incl. settle) | 2307 | 588 |
| run_js `1+1` | 9-14 | 11-13 |
| close (CDP close + stop) | 55 | 24 |

The CDP round trip from here is about 10 ms, so a CDP command costs less than a REST call. The proxy roughly doubles page-load time.

**What `notte.ts` gets wrong or leaves out** (reported, not fixed):

1. It sends no `proxies`, so it pays for the residential proxy and gets the slower loads above.
2. It sends no `tags`, so its sessions cannot be traced to a Browsy task in Notte's list, usage or console.
3. It throws `session_id` away. The `BrowserSession` it returns exposes only `liveViewUrl`, so replay, steps, files and network logs cannot be fetched afterwards without the id.
4. `stop` swallows every error and never checks the result. It does not use `?wait=true`, which matters if we read the replay or steps right after.
5. It hands `viewer_url` out as `liveViewUrl`. That URL is a signed, interactive credential (section 4), not a display link.
6. idle 30 / max 120 is accepted on this plan (cap 300).
7. CDP activity alone keeps a session alive. With idle 1 min, a CDP-only session doing an observe every 10 s was still active at 85 s, while a control session with no activity closed at exactly 60 s with `close_reason: "idle_timeout"` (`out/10b-idle-cdp-only.json`). So idle timeouts work with our driver.
8. Example.com plus one click metered **1.27 MB** of response bytes (`network_response_bytes`). Bytes are metered even with `proxies:false`. They are billed only through the proxy (inferred from the proxy cost line).

## 3. Notte's own page API (observe / execute / scrape / act / check / screenshot)

**Tried.** These calls on one `proxies:false` session: example.com and https://the-internet.herokuapp.com/login. `out/03-*.json` holds the full bodies.

**`POST /sessions/{id}/page/execute`** takes one action, discriminated on `type`. The action types on the wire are:

- **Navigation and tabs:** `goto{url,wait_until}`, `goto_new_tab`, `close_tab`, `switch_tab{tab_index}`, `go_back`, `go_forward`, `reload`, `wait{time_ms}`.
- **Keyboard and scrolling:** `press_key{key}`, `scroll_up|scroll_down{amount,selector}`.
- **Mouse:** `mouse_click{x,y,button,click_count}`, `mouse_move`, `mouse_drag`.
- **Element actions** (target by `id` from observe, `selector`, `text_label` or `accessible_name`; `timeout`=15000): `click`, `fill{value,clear_before_fill}`, `multi_factor_fill`, `fallback_fill`, `check`, `select_dropdown_option`, `upload_file{file_path}`, `download_file`.
- **Other:** `form_fill{value:{...}}`, `evaluate_js{code}`, `scrape{...}`, `captcha_solve{captcha_type}`, `email_read`, `email_verification_read`, `sms_read`, `help{reason}`, `completion{success,answer}`.

Response (`ApiExecutionResponse`):

```json
{"started_at":"...","ended_at":"...",
 "action":{"type":"goto","category":"...","description":"...","url":"https://example.com"},
 "success":true,"message":"Navigated to '...' in current tab",
 "data":{"markdown":"Example Domains"},          // evaluate_js result lands here as a string
 "exception":null,"exception_detail":null,"captcha":null,"action_executed":null,"code":null,"failed_navigation_url":null}
```

A failed action still returns **HTTP 200**, with `success:false`, `exception` and `exception_detail`. The detail is `{error_type:"InvalidActionError", dev_message, user_message, agent_message, should_retry_later, should_notify_team}`.

**`POST .../page/observe`** (body `{}`, or `{min_nb_actions,max_nb_actions}`) returns:

```
{ started_at, ended_at,
  metadata: { title, url, viewport{scroll_x,scroll_y,viewport_width,viewport_height,total_width,total_height}, tabs[{tab_id,title,url}], timestamp },
  screenshot: { raw: <base64 JPEG ~80-92 KB>, bboxes: [...] },
  space: { description: <text page with ids>, interaction_actions: [ {type,id,selector{css_selector,xpath_selector,playwright_selector?,notte_selector,in_iframe,in_shadow_root,iframe_parent_css_selectors},text_label,accessible_name,timeout,...} ],
           actions:[...], browser_actions:[17 special actions], markdown: <the same, as a tool list> },
  element_states: { I1:{value,valueTruncated,...}, I2:{filled:false,...} },
  fingerprint: "96ec88ae0cb075bc069cae07" }
```

Elements are identified by a role letter plus a per-page counter: `L` link, `I` input, `B` button, `M` label/misc, and `I3:2` for a select option. The login page's `space.description` reads:

```
L1[:]<a href="/" aria_label="The Internet: home"></a>
M1[:]<label>Username</label>
I1[:]<input type="text" name="username"></input>
I2[:]<input type="password" name="password"></input>
B1[:]<button type="submit">Login</button>
```

**Size.** About **100-106 KB** per observe. 90% of it is the base64 screenshot (92 KB on example.com). `space` is 9.5 KB on example.com and 22 KB on the login page. The model-facing `description` is 1-3 KB. Our own CDP observation of example.com is **1.1 KB**.

**Surprise.** On example.com, Notte's observe found **no interactive element**. "Learn more" shows as `_[:]<a>Learn more</a>` with no id, and `interaction_actions` is `[]`. So `click{id:"L1"}` fails. Our CDP observer found it as `e1`. On the login page Notte found everything. Clicking by `selector:"a"` worked.

**`POST .../page/scrape`** with `{}` returns `{markdown, structured:null}`. With `instructions` plus `response_format` (a JSON schema) it extracts structured data, using `model` (default `google/gemini-3.5-flash`).

**`POST .../page/act`** `{instruction, variables?, dry_run?, min_confidence?}` returns a decision record:

```json
{"instruction":"type {{user}} into the username field","status":"executed",
 "action":{"type":"fill","id":"I1","value":"tomsmith",...},
 "execution":{ ...ApiExecutionResponse... },
 "operation":"TYPE_TEXT","target":"I1","value":"{{user}}","confidence":1,
 "probabilities":{"I1":1,"I2":0},
 "operation_probabilities":{"CLICK":0,"TYPE_TEXT":1,"PRESS_ENTER":0,"GO_BACK":0,"WAIT":0,"DONE":0,"BLOCKED":0},
 "model":"typesafe/jev-1.16-20261216","fingerprint":"...",
 "timings":{"observe_ms":56.9,"decide_ms":208.1,"write_ms":817.3,"fresh_ms":2.6,"execute_ms":238.7,"total_ms":1326.2}}
```

`variables` fill `{{name}}` after the model call, so those values never reach the model. `status` can be `executed | proposed (dry_run) | blocked (min_confidence)`. **`POST .../page/check`** `{question}` returns `{"probability":0.99}`.

**Other reads.** `GET /sessions/{id}/steps` returns `{steps:[{type:"execution_result"|"cdp_action", value:{...ApiExecutionResponse}}], next_cursor}`. `GET /sessions/{id}/workflow/code?as_workflow=false` returns `{python_script, json_actions[]}`: a replayable script of the execute calls (CDP actions not included). Without `as_workflow` it returns 422.

**Latency, Notte page API vs our CDP path on the same pages:**

| action | Notte REST | our CDP |
| - | - | - |
| goto / navigate | 610, 751, 1355 | 489 |
| observe | 104, 119, 146, 274 | 20-27 |
| click (navigating) | 1026 | 588 |
| evaluate_js / run_js | 60 | 9-14 |
| invalid id | 60 | n/a |
| scrape (markdown) | 39 | n/a |
| screenshot | 52 | n/a |
| act (LLM) | 1392 | n/a |
| check (LLM) | 374 | n/a |

The LLM cost of the one act and one check: $0.0004 (the `llm_usage_cost` delta).

## 4. Live viewer

**Tried.** Read the `viewer_url` anatomy and JWT claims (signature not checked). Embedded the viewer in an iframe on a localhost page and opened it in the built-in browser pane, in theatre and full modes. Created, listed and revoked a share.

**Anatomy.** `https://console.notte.cc/static/viewer?ws=<wss://us-prod.notte.cc/sessions/{id}/debug/recording?token=...>&jwt=<JWT>`. The JWT claims are `{owner_user_id, sid, slug (org), role:"anon", cap:"interact", iat, exp, oid}`. **`exp - iat = 900 s` (15 min)** on a session with max 10 min. The docs say 12 hours. `mode` (`full | embed | theatre | embed-minimal`), `interactive` (`0|1`) and `theme` are plain query parameters the holder can edit. So `interactive=0` is not a security control, and the JWT itself carries `cap:"interact"`.

**Embedding.** The viewer loads inside an iframe on `http://localhost` (no frame-ancestors block). It streams the remote page within about 5 s once the iframe is wide enough (blank at 527 px wide). Full mode shows a header with the session id, an **Interactive** toggle, live **Idle** and **Max** countdowns, **Steps**, and a **Close Session** button. Anyone holding the viewer URL can end the session.

**Could a person click and type?** Not verified. The browser pane's clicks and typing did not reach into the cross-origin iframe, and the toggle did not change. A same-origin reverse proxy of the viewer was blocked by a Vercel "Failed to verify your browser" checkpoint, which I did not try to get around. The docs say `interactive=1` needs one click into the frame first.

**Shares** (an undocumented API in the spec):

- `POST /sessions/{id}/shares {expires_in_minutes=1440}` returns `{id, token:"nshare_...", expires_at, capability:"view"}`. The token is returned only at creation.
- `GET .../shares` returns `{shares:[{id,created_at,expires_at,revoked_at}], can_create}`.
- `DELETE .../shares/{share_id}` returns 204 and sets `revoked_at`.
- `GET /session-shares/view` with the API key returns 404. It wants the share token.

**What a share opens (measured 2026-12-22, `explore/notte/11-share-view.ts`).** With the share token as the bearer, `GET /session-shares/view` returns 200 `{session_id, status:"active", closed_at, expires_at, capability:"view"}`: the session's state, no stream or viewer address. As `?token=` or `?share_token=` it is 422 (the authorization header is required). `console.notte.cc/share/<token>`, `/s/<token>` and `/static/viewer?share=<token>` each answered 429 (the Vercel bot checkpoint). So no view-only viewer that a page can embed was found; only the interactive `viewer_url` streams the browser.

The share token is the only view-only credential observed. Incident: one share token reached a probe file and this run's transcript before the masker covered `token` fields. The file was scrubbed and the share was revoked 47 s after creation. Its session is stopped.

## 5. Profiles

**Tried.** Created profile `browsy-explore-probe`. Session A started with `profile:{id,persist:true}` and logged in to the-internet.herokuapp.com with its published test login, then stopped. Session B started with `profile:{id}` (no persist) and opened `/secure`. Then deleted the profile (`out/05-profile-vault.json`).

**Shapes.**

- `POST /profiles/create {name}` returns `{profile_id:"notte-profile-9bf804135b298526", name, created_at, updated_at, persisted_domains:[], session_config:null}`. The id format is `notte-profile-{16 hex}`.
- After A stopped, `GET /profiles/{id}` showed `persisted_domains:["the-internet.herokuapp.com"]`, `updated_at` at the stop, and **`session_config:{proxies:false, browser_type:"chromium", solve_captchas:true, idle_timeout_minutes:3, max_duration_minutes:6}`**.
- `GET /profiles/{id}/cookies` and `GET /sessions/{id}/cookies` return `{cookies:[{name,value,domain,path,httpOnly,expirationDate,hostOnly,sameSite,secure,session,storeId,expires,partitionKey}]}`, values in plain text, httpOnly `rack.session` included.
- Delete returns `{success:true,message}`. A later GET returns 400 "has already been deleted" (a soft delete).

**Result.** The login survived. Session B on `/secure` stayed on `/secure` with no "You must login" flash. The site redirects there without the `rack.session` cookie, so this conclusion is inferred from the URL and the missing flash.

**Timing.** The save happens at stop: the stop took 220 ms (against ~20 ms normally), and the profile read 61 ms after the stop already showed the domain.

**Surprises**

- A profile silently captures the persisting session's settings, and later sessions with that profile apply them by default. Explicit fields override them, per the spec. Existing profiles in this account carry `proxies:[{"type":"notte","country":"us"}]` and a 430x655 viewport. So whether a session is proxied or not can come from the profile without our code knowing.
- Profile cookies are readable as plain values through the API. A profile is a credential.
- Several sessions can read one profile at once (docs). Only `persist:true` writes it back.

## 6. Vaults

**Tried.** Created a vault and added `{username:"tomsmith", password:<the site's published test password>}` for `https://the-internet.herokuapp.com/login`. Read it back. Started a session with `vault_id`, filled the login with placeholders through `execute`, read the DOM over CDP, typed a placeholder over CDP, ran `form_fill`, tried `act`. Then deleted the credential and the vault (`out/05-profile-vault.json`, `out/06-vault.json`).

**Shapes.**

- `POST /vaults/create {name}` returns `{name, created_at, vault_id:<uuid>, for_persona:false}`.
- `POST /vaults/{id}/credentials {url, credentials:{username|email, password, mfa_secret?}}` returns `{"status":"200"}` (a string).
- `GET /vaults/{id}` returns `{credentials:[{username,email,url:"the-internet.herokuapp.com"}]}`, keyed by root domain, no password.
- **`GET /vaults/{id}/credentials?url=...` returns `{credentials:{username, password}}` with the password in plain text** to the key holder (checked: equal to the stored value).
- `DELETE /vaults/{id}/credentials?url=...` returns `{status:"success",message}`, and the list is then empty.
- `DELETE /vaults/{id}` returns `{status:"success"}`. A later GET returns 400 "is not active" (a soft delete).

**Placeholders are decoy literals, not tokens.** Five token-style guesses (`USERNAME`, `{{USERNAME}}`, `<<USERNAME>>`, `$USERNAME`, `{USERNAME}`) were typed literally. The real values come from `notte_core/credentials/__init__.py`: `EMAIL="user@example.org"`, `USERNAME="cooljohnny1567"`, `PASSWORD="mycoolpassword"`, `MFA="999779"`. A `fill` or `form_fill` whose value is exactly one of these is replaced in the browser with the vault value for the current site. The execute response, its `message` and the stored steps all show the decoy, never the secret. The login with placeholders succeeded ("You logged into a secure area!").

**With our CDP path:**

- An attached CDP client reads the **real password** from the DOM (`#password.value === real` was `true`).
- Typing the decoy over CDP (`Input.insertText`) lands as the literal `cooljohnny1567`. Substitution happens only inside Notte's `execute`.
- So a vault login needs Notte's `execute fill` for those fields, even when the rest of the run drives over CDP. Our `run_js` tool could read a filled secret, while our observer reports passwords only as `(filled)`.

**`act` on a vault session** returns **409**: "act(), choose() and check() on a session with a vault or a payment card is not available for this session...". The docs say the same.

**Steps.** Notte's fill steps hold the decoys. The real password showed up in steps only where my own `evaluate_js` code embedded it, because steps store `evaluate_js` code verbatim. Anything our agent puts into JS ends up in Notte's step log.

## 7. What survives a session

**Tried.** Uploaded a file, downloaded a public test file through the browser, stopped with `?wait=true`, then read every artifact. Also read artifacts of older sessions, one from 2026-12-14 (`out/07-*.json`).

| artifact | endpoint | after stop | lifetime observed |
| - | - | - | - |
| record | `GET /sessions/{id}` | yes | week-old records still listed |
| steps | `GET /sessions/{id}/steps` | yes, incl. `cdp_action` entries | as above |
| replay | `GET /sessions/{id}/replay` | 404 `{replay_status:"processing", retryable:true}` right after `stop?wait=true`. Ready about **30 s** later. | Week-old replays (64 s video) still served. `mp4_url` is presigned with a **1 h** `expires_at`. |
| replay shape | | `{playlist_content (m3u8 text), mp4_url, expires_at, mouse_manifest_url, mouse_chunk_urls, mouse_next_offset, video_start_ms, video_duration_ms}` | |
| files | `GET /sessions/{id}/files` | yes | `expires_at` = created + **30 days** |
| file shape | | `{id, session_id, filename, mime_type, size, checksum (sha256), created_at, expires_at, source: user_upload\|session_download, browser_download_id}` | `GET .../files/{id}` returns the raw bytes. |
| network logs | `GET /sessions/{id}/network/logs` | `{session_id, format:"batched_v1", batches:[{key,size,download_url,download_url_expires_in_seconds:3600}], total_batch_count}` | Batch: `{version,batch_seq,session_id,requests:[{correlation_id,url,method,headers,body,timestamp_ms,resource_type,seq_id}],responses:[]}` |
| cookies | `GET /sessions/{id}/cookies` | **410** once closed | only while running, or via a profile |
| script | `GET /sessions/{id}/workflow/code?as_workflow=false` | yes | |

The upload is multipart `POST /sessions/{id}/files` with field `file`: 201 in 195 ms. `download_file{selector}` saved `Images.txt` (1145 B) with `source:"session_download"`.

**Surprise: network logs are not a HAR.** The download session logged 2 XHR requests and no responses. Sessions driven only over CDP had **0 batches**.

## 8. Limits and cost

- **Plan.** `GET /usage`: `plan_type:"startup"`, subscription $100/month with $10 top-up, `is_usage_limit_exceeded:false`.
- **Session limits.** Max session duration is **300 min** (from the 422). Idle is at most 30. Concurrency cap not tested. The docs say 429 `NotteApiMaxActiveResourcesError` for slots and `NotteApiRateLimitExceededError` for request rate, told apart by the `X-Error-Class` header.
- **Usage shape.** `GET /usage` returns `{plan_type, period, session_count, function_count, browser_usage_cost, proxy_usage_cost, llm_usage_cost, function_usage_cost, total_cost, subscription_limit_amount, topup_limit_amount, subscription_balance_amount, topup_balance_amount, balance_amount, is_usage_limit_exceeded}`. `GET /usage/logs` lists `{created_at, duration_ms, endpoint}` per API call (e.g. `page.execute`, `sessions.stop`). `notte usage` works with `NOTTE_API_KEY` in the environment, no login needed.
- **Rates** (docs, consistent with the totals): browser $0.01/h, residential proxy $10/GB, Function $0.05/h. Before this run the month already showed proxy at $8.84 of $9.00.
- **Spend during this run.** The total went from $9.0007 to $9.4380 (+$0.437): proxy +$0.43, browser +$0.0065, LLM +$0.0004, functions +$0.0004. My own proxied traffic was one session of 1.27 MB (about $0.013). The rest of the proxy delta matches the ~27 MB that the 4 sessions I did not start moved (key facts at the top). My share is about $0.03 (estimate).

## 9. Extending it: Functions, MCP, Anything API

**Functions on the wire.** The deployed probe was `explore/notte/fn_probe.py`, created and deleted in this run.

- **Defined as** one Python file with a top-level `def run(**params)` that returns JSON-serializable data. Imports are checked at upload: no `os`, `subprocess` or `socket` by default.
- **Deployed with** multipart `POST /functions` (`file`, `name`, `description`, `shared`, `response_format`, `sdk_generation`, `project`). It took 556 ms and returned `FunctionResponse` `{function_id, latest_version:"v20261221_052129", versions[], variables:[{name:"url",type:"str",default:"\"https://example.com/\""}], status:"active", slug, source:"rest-api", schedule_cron, required_secrets, response_format, self_healing, ...}`. Variables are parsed from the `run()` signature.
- **Invoked by** `POST /functions/{id}/runs/start {function_id, variables, stream, callback_url?, version?, runtime?}`, sent with **both** `Authorization: Bearer` and `x-notte-api-key`. The API 307-redirects to an **AWS Lambda URL in us-west-1**. Node `fetch` follows the redirect, drops Authorization, and keeps the custom header.
  - Blocking (`stream:false`): 1.6 s for a run that started a Notte session, scraped example.com and stopped it. Returns `{function_id, function_run_id, session_id, result:{...}, status:"closed", error}`.
  - Streamed (`stream:true`): 1.7 s, `text/plain` SSE lines `data: {"type":"log"|"session_start"|"result","message":...,"timestamp":...}`.
  - Slug URL: `POST https://functions.notte.cc/<slug>` with the variables as the body also works (1.7 s).
- **Run record.** `GET /functions/{id}/runs/{run_id}` returns `{function_run_id, status, session_id, logs:[ANSI strings], variables, result:<JSON as a string here>, error, function_version, payloads, payload_urls, ...}`. `result` is an object in the run response but a string in this read.
- **Other operations.** Schedules (`/schedules`, cron plus per-schedule variables), secrets (`POST /secrets` in the `function_env` namespace), fork, rollback, self-healing. `DELETE /functions/{id}` returns `{status:"success"}`.
- A Function is the place to run a tool next to the browser: about 1.6 s per call including a session, billed per Function hour plus browser time.

**MCP server** `https://api.notte.cc/mcp` (streamable HTTP, SSE responses) accepts the API key as Bearer. `initialize` took 376 ms and reports server "Notte Browser" 1.10.45. `tools/list` returns 9 tools:

- `manage_browsers` (start, list, inspect, stop; `use_proxy`, `proxy_country`, `profile_id`, `persist_profile`, `allowed_hosts`, ...)
- `browser_action`
- `browser_observe`
- `browser_scrape`
- `browser_screenshot`
- `manage_files`
- `manage_profiles`
- `manage_auth`
- `request_website_access`

There are no vault tools: `browser_action` says it takes "non-sensitive inputs". No tool was called.

**Anything API** (anything.notte.cc, read only, not run): "an API for the rest of the internet". An agent builds a typed endpoint for a site in 2 to 10 minutes and deploys it **as a Notte Function**, which self-heals on failure. It has its own MCP with `search`, `spec`, `run`, `build` and `publish`. Its app needs a separate sign-in. `POST https://api.notte.cc/anything/start {task}` streams an AI SDK UI message stream (SSE). Not run, because it is an open-ended LLM agent build.

## What our data model must hold because of Notte

**Identifiers we must store**

- `notte_session_id` (UUID) per browser session, keyed to our task and run. It is the only handle to replay, steps, files, network logs and the script after the stop. Also stamp our ids into Notte `tags` (<= 20 keys), because `GET /sessions?tags=` and the console filter on them.
- `profile_id` (`notte-profile-{16hex}`) per (user, site or account). Also record its `persisted_domains` and `updated_at`, and the session settings it imposes (`session_config` travels with the profile).
- `vault_id` (UUID) per user. Credentials inside it are keyed by **root domain**, one login per domain per vault.
- `function_id` (UUID) plus `version` (`vYYYYMMDD_HHMMSS`) and `slug` per deployed tool. `function_run_id` and the run's `session_id` per invocation.
- `file id` (UUID) plus `expires_at` per uploaded or downloaded file. Copy anything we need beyond 30 days.

**Lifetimes**

- Session: idle 1..30 min, reset by any REST call or CDP traffic. Max <= 300 min on this plan. Ends with `close_reason` one of `manual | idle_timeout | max_duration | error | unknown`. Status reads lag a stop by a few seconds.
- `viewer_url` JWT: 15 min measured (12 h per docs), and only while the session is active. Re-read it from the status when needed rather than storing it.
- Share token: `expires_in_minutes` (default 1440), revocable.
- Replay: ready about 30 s after stop. Presigned URLs last 1 h, the replay itself at least a week. Network-log URLs last 1 h. Files last 30 days.
- Profiles and vaults: until deleted (soft delete). Deleted ids return 400, not 404.

**Secrets (never persist in plain text, never log, never send to a model)**

- API key: no expiry, full workspace access.
- `cdp_url`, `playwright_url`, `/debug` URLs and tab `ws_url`s: full browser control, signed-in state included.
- `viewer_url`: an interactive capability, plus the power to Close Session. Give it only to the session's owner, and treat `interactive=0` as cosmetic.
- Share token (`nshare_...`): view only.
- Profile and session cookies: readable as plain values via the API.
- Vault credentials: the password is returned in plain text by `GET /vaults/{id}/credentials`. Vault use hides the secret from the model and from Notte's step log, but not from CDP or `run_js`. Login fills must go through Notte `execute` with the decoy placeholders, and `act`/`check` are unavailable (409) on such sessions.
- `evaluate_js` code is stored verbatim in steps, so never put a secret in it.

**Cost fields worth keeping per session:** `proxies`, `network_request_bytes + network_response_bytes`, `duration`. Proxy bytes are where the money goes. Default `proxies:false` and turn it on per site.

## Not tried

- Concurrency cap and rate limits: no burst of sessions was started.
- Typing through the live viewer: blocked by the cross-origin iframe in the test browser and a Vercel bot check on the proxy.
- `pause` / `resume`: 409 "only a session running on a Firecracker sandbox can pause". No setting to get such a sandbox was tried.
- CAPTCHA solving, `advanced_stealth`, `browser_type` variants, `os:"android"`, proxy countries and the cost of a proxied run on a heavy site.
- Personas, Managed Auth, payments, cards in vaults, extensions, mailboxes: excluded by the rules or out of scope.
- Calling MCP tools, running Anything API, Function schedules and secrets, `callback_url`.
- Playwright via `playwright_url`. `record_session:false` / `log_session:false`. A session hitting `max_duration`.
- Whether the first `.env` key belongs to the same workspace.
