/*
 * Injected into every rendered HTML file (see server.py `/render`).
 * Provides `window.fused`:
 *   fused.runPython(pyPath, params, opts?) -> Promise<result>
 *     Stale-request cancellation is ON by default (D114): a new call for a .py
 *     supersedes (aborts) the prior in-flight call for that same file — cancels
 *     stale slider scrubs with no author effort. opts.key regroups the channel;
 *     opts.key:null opts out (fully concurrent); opts.signal is a caller
 *     AbortSignal that composes.
 *   fused.daemon.status() / start() / stop() / restart() / setAutostart(bool) -> Promise
 *     Control surface for a FOLDER's declared background daemon
 *     (server/routers/background_apps.py), not this page's own script — a
 *     folder opts in with a `[tool.fused-render.app]` manifest in its
 *     `pyproject.toml` naming a `daemon` file. Every method sends this page's
 *     own path so the server resolves which app folder it belongs to; none
 *     take a folder path. Run state and autostart are independent (D511):
 *     `status()` resolves {running, autostart, pid, version, engine_id,
 *     protocol} as separate facts — `protocol` is "main" for a folder that
 *     declares `main =`, "daemon" for one that declares `daemon =`, or null
 *     for a folder with no valid manifest at all. `start()` spawns the
 *     daemon now and does NOT touch autostart (409 if its project venv
 *     isn't built yet — open the page once, or `fused.runPython`, to
 *     install it first). `stop()` kills the running daemon, also without
 *     touching autostart — if autostart is on the server's startup
 *     resurrection hook still brings it back next launch; if it's off (the
 *     default) it stays down until an explicit `start()`. `restart()`
 *     respawns it, autostart untouched either way. `setAutostart(bool)` is
 *     the ONLY thing that persists the "bring this back at every launch"
 *     flag — opt-in, never a side effect of `start()`.
 *   fused.daemon.run(params) -> Promise<result>
 *     The `main =` convenience: POSTs `params` to the shipped worker's one
 *     route and unwraps the {ok, result, error, stdout, resolved_py}
 *     envelope, throwing an Error carrying .type/.traceback/.stdout on a
 *     python-side failure — the same shape `fused.runPython` throws.
 *     Rejects, naming `call()` instead, if the folder declares `daemon =`.
 *     Brings the daemon up transparently on the first call and re-warms it
 *     after the idle reaper retires it — no explicit `start()` needed.
 *   fused.daemon.call(path, body?) -> Promise<any>
 *     Reach a `daemon =` folder's own routes directly, proxied through the
 *     same stable-origin /api/engines/<id>/proxy a template daemon's traffic
 *     already rides, and handed back RAW (no envelope — that shape is
 *     entirely up to the author's own server). Resolves the engine_id from
 *     a cached status() first (calling status() itself if none is cached
 *     yet). Rejects, naming `run()` instead, if the folder declares
 *     `main =`. Brings the daemon up transparently exactly like `run()`.
 *     Local-only, like the rest of fused.daemon — not available on
 *     hosted/exported pages (see the file header below).
 *   fused.daemon.watch(callback) -> unsubscribe()
 *     Learn that the daemon's state changed WITHOUT the page having caused
 *     it itself — the case a page's own start()/stop()/restart() calls
 *     cannot cover: another surface (the OpenWhisper tray's Quit, a second
 *     tab, the server's own startup resurrection) changed it instead.
 *     Polls status() only while document.visibilityState is "visible" (a
 *     hidden tab costs nothing), refreshes immediately on visibilitychange
 *     (becoming visible) and on window focus — the case that matters most,
 *     since reaching for the tray implies the page was NOT focused — and
 *     calls `callback(status)` only when {running, autostart, pid, version}
 *     differs from the last-seen status (never on an unchanged tick).
 *     Returns an unsubscribe function. In a preview thumbnail this does one
 *     status() read and returns a no-op unsubscribe — no timer, no
 *     listeners (see the preview note on start()/stop() below; watch()
 *     itself is read-only like status(), so it is not rejected, just kept
 *     inert).
 *   EVERY fused.ai verb resolves with ONE frame (D632) plus its own payload:
 *     {provider, finishReason, warnings, usage, response: {id, modelId,
 *      timestamp}, providerMetadata: {<provider>: {...}}, ...payload}
 *     Learn it once. `response.modelId` is the id that actually ran (there is
 *     no top-level `model`); nothing you passed is echoed back at top level —
 *     what the server snapped, clamped or invented (seed, size, steps, file
 *     paths, seconds) is under providerMetadata[provider].
 *   fused.ai.text({prompt, ...opts})
 *     -> Promise<{text, ...frame}>  usage: {inputTokens, outputTokens, totalTokens}
 *     Text is ONE capability among six (image, video, transcribe, embed,
 *     decide), so
 *     it is a verb like the others and takes ONE options object like the
 *     others — `prompt` is a field, not a positional argument, exactly as
 *     `.image({prompt})` and `.transcribe({path})` already read. `fused.ai`
 *     itself is a namespace, not a function. The old callable
 *     `fused.ai(prompt)` is GONE, not aliased (D631) — a page still calling
 *     it gets "fused.ai is not a function".
 *     opts.provider: "local" | "apple" | "claude" | "copilot" | "codex" |
 *     "gemini" — which tier serves the call. The last three (D1433) are
 *     the agent CLIs, run as tool-less one-shots (text only; `history`,
 *     `raw`, `images` rejected like Claude's tier; no streaming — onChunk
 *     gets the whole text once; 409 `ai_unavailable` with
 *     `reason: "backend_disabled"` while that agent is off in
 *     Preferences; omitted `model` = the agent's catalog default).
 *     Omitted provider: the model decides: the apple tier's PINNED ids
 *     ("afm-text" here, "afm-speech" on .transcribe, "afm-embedding" on
 *     .embed — D700) name their tier outright, then the shape rule applies
 *     (a repo id or .gguf filename is weights on this machine, anything else
 *     is a Claude alias). So `{provider: "apple"}` and `{model: "afm-text"}`
 *     are the same call; a pinned id under a different provider is a 400.
 *     "apple" is the OS's own on-device model (macOS 26+, Apple Silicon,
 *     Apple Intelligence on) — nothing to download, nothing leaves the Mac,
 *     ~4k-token context, `usage` null on macOS 26. The reply's `provider`
 *     names the tier that answered. The SAME option, same meaning, is on
 *     .image/.video/.transcribe/.embed/.decide, and every reply carries
 *     `provider`; omitted means "local" there. "claude" rejects those five
 *     with `unavailable` (the CLI speaks text and nothing else), and "apple"
 *     rejects .image/.video/.decide (Apple ships no programmatic image or
 *     decision model) and, in this build, .embed — a 409, not a 400: the
 *     tier exists, it lacks the verb.
 *     opts.history: prior [{role:"user"|"assistant", content}] turns, for a
 *     caller holding a conversation rather than asking one question.
 *     opts.raw: send the prompt verbatim, with no chat template around it.
 *     opts.images: paths (page-relative or absolute) to pictures for THIS
 *     turn only — a local vision-language model, or Claude (PNG/JPEG/GIF/
 *     WebP under 3.75 MB each, carried as API image blocks).
 *     opts.temperature / opts.maxTokens / opts.topP: sampling.
 *     opts.thinking: boolean, local text models only (mlx and llama.cpp/GGUF)
 *     — tri-state, unset/true/false. Local models default to thinking ON
 *     (D886); set false when a model's own card requires it off. Dropped
 *     with a `warnings[]` entry on Claude and apple (no such flag there).
 *     history/raw are LOCAL-MODEL ONLY and are refused (400) on the
 *     Claude path — dropping them would answer a different question;
 *     `images` IS honoured on Claude. The apple tier honours `history`,
 *     refuses `raw` (the framework owns its template) and refuses `images`
 *     until the OS offers image input
 *     (macOS 27 on the larger model; never on 26). The sampling knobs (and
 *     `effort` on a local model, `effort`/`topP` on apple) are TUNABLES: a
 *     tier that lacks one drops it and says so in the result's `warnings[]`
 *     ({type: "unsupported-setting", setting, message}) instead of failing
 *     the call. `finishReason`: "stop" | "length" (hit maxTokens) |
 *     "cancelled" | "content-filter" (apple only: the on-device guardrail
 *     declined — the text so far is returned, `providerMetadata.apple.
 *     refusal` says why; refusals there can be arbitrary, retry or reword).
 *     opts.abortSignal: a standard AbortSignal. Aborting rejects with
 *     .type === "cancelled" and stops the work server-side (a streaming
 *     call by disconnecting, a local generation via /api/ai/cancel). Every
 *     verb on fused.ai takes it; on the job-backed ones it cancels the job.
 *     fused.ai.cancel() remains the capability-wide form.
 *     Ask an AI model via the shell's /api/ai, which runs the local claude
 *     (Claude Code) CLI or a resident local model. Resolves with the frame
 *     above plus `text`; usage is the AI SDK's {inputTokens, outputTokens,
 *     totalTokens} or null. opts:
 *     systemPrompt, model, effort ("low"|"medium"|"high"|"xhigh"),
 *     onChunk. Local-only — not available on hosted/exported pages.
 *   fused.ai.models.list() / catalog() / load(id) / download(id) / unload(id)
 *     Local inference (SPEC §40): what this machine is holding in memory and
 *     what it costs. load/download return {jobId} — a cold load is a multi-GB
 *     download, so nothing waits on it; watch it with fused.watchJob(jobId). To
 *     GENERATE TEXT with a local model there is no new call: pass its repo id
 *     as fused.ai.text({prompt, model: "org/name"}).
 *   fused.ai.image({prompt, model, provider, width, height, steps, guidance,
 *                   seed, onProgress})
 *     -> Promise<{images: [{path, url, mediaType}], ...frame}>
 *     usage: {imagesGenerated}; providerMetadata.local: {seed, width, height,
 *     steps, guidance, image, prompt, previewPath}; response.id = the job id.
 *     Text to image, locally (SPEC AI-9). Resolves with the PNG's path and a
 *     ready-made /api/fs/raw url to point an <img> at, plus the seed that was
 *     used — invented server-side when you don't pass one, so a render is
 *     always repeatable. Minutes long: onProgress fires per denoising step with
 *     the download-manager record, and that row's ✕ really stops it. Each tick
 *     also carries previewUrl — a ~32x32 thumbnail of the image so far, ready
 *     for an <img> src — so there is a picture to watch rather than a counter.
 *     It can 404 early (the first step writes no frame), so hide it on error;
 *     it is null on the last tick and on resolve, because the preview file is
 *     deleted then — end on url. Rejects with .type "cancelled" | "ai_error" |
 *     "unavailable" (no image runner on this machine — reason in the message).
 *   fused.ai.transcribe({path, model, provider, language, task, diarize,
 *                        speakers, words, onProgress, onChunk})
 *     -> Promise<{text, segments: [{text, startSecond, endSecond, speaker?,
 *                 words?}], language, durationInSeconds, ...frame}>
 *     providerMetadata.local: {path, output, url, outputText, outputPartial,
 *     task, speakers, estimatedSpeakers}; response.id = the job id.
 *     provider "apple" (or model "afm-speech", D700) runs Apple's own speech
 *     model instead of Whisper: same reply, same files; `language` becomes
 *     one of Apple's locales (absent = the system locale, no auto-detect),
 *     `task: "translate"` and `diarize` are refused, initialPrompt/vad are
 *     dropped with a warning, `words` is honoured.
 *     Speech to text, locally (SPEC §40). Takes a path to an audio or video
 *     file on THIS machine — nothing is uploaded — resolved beside this page
 *     when relative, like readFile/rawUrl. Resolves with the
 *     words plus the segments that carry their timestamps, which are most of
 *     the value. task: "transcribe" (same language) | "translate" (into
 *     English); language omitted means auto-detect. Minutes long: onProgress
 *     fires with the download-manager record, whose done/total are SECONDS OF
 *     AUDIO, and that row's ✕ really stops it. The transcript is a file, so
 *     `output` and its `url` outlive the tab.
 *     onChunk(segment) gives the transcript AS IT DECODES — every segment,
 *     in order, exactly once, without the page implementing any of it. It
 *     rides the poll onProgress already costs (no second loop, and no extra
 *     request at all for a caller that does not pass it), reading a
 *     `.partial.jsonl` the worker appends to; whatever that misses is
 *     delivered from the finished transcript, so the promise holds even for a
 *     run that ended before the first poll. Segments arrive in the same shape
 *     `segments` has, `speaker` included when diarizing.
 *     Which engine transcribes depends on the machine and on the user's
 *     preference (SPEC AI-10e) — MLX Whisper on Apple Silicon, CTranslate2
 *     elsewhere — and the reply is the same shape whichever ran, so a page
 *     never has to ask. `vad` (default true) runs the same Silero speech
 *     detector on both, and timestamps are always positions in the ORIGINAL
 *     file even though the silence between them was never transcribed. The
 *     RESOLUTION of the progress does differ: MLX Whisper reports once per
 *     decoded window (up to 30s of audio) rather than per segment, so `done`
 *     can sit still and then jump — it is always a real position in the
 *     recording and never ahead of one.
 *     The MODEL is not interchangeable between them — each engine loads its own
 *     format — so pick a repo from fused.ai.models.catalog() rather than
 *     hardcoding one.
 *     `diarize: true` labels WHO said each segment. `speakers` — the number of
 *     people in the recording — is an OPTIONAL hint: give it and it is obeyed
 *     exactly, leave it out and the count is estimated from the voices, and the
 *     reply then carries `estimatedSpeakers` saying what it decided. An
 *     estimate can be wrong, so pass the count whenever you know it. A count
 *     that is present and unusable (0, 2.5, "2", true, over 100) still rejects
 *     immediately with .type "bad_request" rather than opening a job — it is a
 *     typo, not a request to estimate. Every segment gains `speaker` ("Speaker 1",
 *     "Speaker 2", … — or null where the recording has words but nobody the
 *     segmenter could hear), and the reply gains `speakers`, the list of labels
 *     that actually landed on a segment, ready to build a colour map from.
 *     Default false, so a call without it is unchanged in every byte. Every
 *     engine runs the same two models through the same code, so the labels do
 *     not depend on which one served you. It is a fast pre-pass over the whole
 *     recording and does NOT change what done/total mean: they stay seconds of
 *     audio of the transcript, and diarization reports as its own stage on the
 *     row instead. First use on a machine downloads ~33MB, so it needs a
 *     network that once; after that it works offline.
 *     `words: true` times each WORD inside a segment, which is what a karaoke
 *     highlight or a click-a-word-to-seek player needs — a segment is a whole
 *     sentence or several. Every segment gains `words`, a list of
 *     {start, end, word} in order; `word` keeps its leading space, so the
 *     segment's text is the words concatenated. Timings are positions in the
 *     ORIGINAL file, like a segment's, and always inside their own segment.
 *     Default false, and unlike `diarize` this one is NOT free: an extra pass
 *     per decoded window (+40% on a short clip), a one-time ~1.3s on the first
 *     worded run in a worker, and it changes the decode itself — the library's
 *     hallucination pruning only runs with word timings on — so the SAME file
 *     can come back with a different number of segments than a call without it.
 *     Ask for it when a page needs it, not by default.
 *     BEST-EFFORT, and the only option here that is: asking never fails, and an
 *     engine without word timings simply leaves `words` off its segments. Only
 *     MLX Whisper produces them today, so write `segment.words || []` and a
 *     page works unchanged on every machine — rather than asking which engine
 *     it landed on before it asks for anything. `task: "translate"` also comes
 *     back without them on every engine: a translation's words were never
 *     spoken in the audio, so there is nothing to align them to.
 *     There is no per-word confidence, deliberately — it is a number only some
 *     engines have, and a page must not come to depend on which one ran.
 *   fused.ai.video({prompt, model, provider, width, height, frames, steps, seed,
 *                   image, onProgress})
 *     -> Promise<{videos: [{path, url, mediaType}], ...frame}>
 *     usage: {videosGenerated}; providerMetadata.local: {seed, width, height,
 *     frames, steps, image, prompt}; response.id = the job id.
 *     Text to video, with audio, locally (SPEC §40) — LTX-2.3, Apple
 *     Silicon only (no fallback on other platforms: the first capability
 *     with no "everywhere" runner). Same shape as fused.ai.image minus
 *     guidance (the engine is CFG-distilled and takes no such parameter) and
 *     previewUrl (no live preview in this build), plus frames — snapped
 *     server-side to the engine's own valid grid, so the resolved object may
 *     not echo the number you asked for. Minutes to hours long
 *     (VIDEO_TIMEOUT_S is 2h): onProgress fires per denoising step with the
 *     download-manager record, and that row's ✕ really stops the render —
 *     a real process kill, not merely an abandoned request. The seed comes
 *     back whether or not one was passed. Rejects with .type "cancelled" |
 *     "ai_error" | "unavailable" (no Apple Silicon, or the engine's weights
 *     are not staged — reason in the message, checked BEFORE any
 *     Apple-Silicon-only capability could otherwise look merely broken).
 *     `image`: one reference image to condition on — a path on THIS
 *     machine, resolved beside this page when relative (like
 *     readFile/rawUrl). Conditions the render at frame 0 with strength 1.0;
 *     there is no per-image frame index or strength to set, and no list of
 *     several reference images — the same single-image scope
 *     fused.ai.image's own `image` option uses for an edit (SPEC AI-9f).
 *     Also DERIVES the default width/height from the reference's own
 *     aspect ratio when you do not pass one, the way fused.ai.image derives
 *     an edit's default from its base image — pass width/height explicitly
 *     to override either one. Rejects with .type "bad_request" if `image`
 *     is missing, not a regular file, or anything but a single string.
 *   fused.ai.embed({texts, paths, model, provider, abortSignal})
 *     -> Promise<{embeddings: number[][], values, ...frame}>
 *     providerMetadata.local: {dim, kind}.
 *     Text OR images into one vector space, locally (SPEC §40) — a dual
 *     encoder, not a chat model. Exactly ONE of `texts` (a list of strings) or
 *     `paths` (files on this machine, resolved beside this page when
 *     relative, like readFile/rawUrl) — up to 64 items. Every vector is
 *     UNIT-NORMALIZED, so cosine similarity between two of them is a plain dot
 *     product. Not job-backed: a batch this size is one forward pass, over
 *     before a progress row would have drawn, so the reply IS the result —
 *     no onProgress, no jobId on success. Rejects .type "bad_request" |
 *     "model_loading" (the model is not resident; .jobId is the load this
 *     call just started — watch it and retry, exactly like the first
 *     fused.ai.text(...) on a cold local model) | "model_slot_conflict"
 *     (another model is already fighting this one over the capability's
 *     slot; .capability/.models/.resident/.held name the standoff — this is
 *     TERMINAL, do not retry) | "ai_error" | "unavailable" (no embedding
 *     runner on this machine).
 *   fused.ai.decide({state, questions, model, provider, abortSignal})
 *     -> Promise<{answers, ...frame}>  usage: {inputTokens, outputTokens: 0, totalTokens}
 *     providerMetadata.local: {runner}.
 *     Typed decisions from a small local model (Laya), NOT a chat model: it
 *     reads `state` — a string, a JSON object, or a [{role, content}]
 *     conversation — and answers each question in `questions` with
 *     calibrated probabilities, zero tokens generated. `questions` is
 *     {id: {type, instructions, criteria}} with three types: "choice"
 *     (criteria: labels as a string[] or a {label: description} object;
 *     answer {choice, probabilities}), "score" (criteria: an ordered
 *     string[] of rubric levels; answer {score — the expected zero-based
 *     level, legend, probabilities}), "noul" (no criteria; answer {noul —
 *     P(true)}). Every answer also carries `type`, `confidence` and
 *     `action.actProbability`. Context is SMALL (512 tokens on the English
 *     checkpoint, 1024 multilingual) and shared by instructions, criteria
 *     and state. Not job-backed: one forward pass per question, over in
 *     milliseconds, so the reply IS the result. Rejects .type "bad_request"
 *     (a malformed question, named by id) | "model_loading" (.jobId is the
 *     load this call started — watch it and retry) | "model_slot_conflict"
 *     (another model is already fighting this one over the capability's
 *     slot; .capability/.models/.resident/.held name the standoff — this is
 *     TERMINAL, do not retry) | "ai_error" | "unavailable" (no decision
 *     runner on this machine: Apple Silicon only).
 *   fused.ai.vision({image, task, prompt, length, reasoning, maxObjects, model,
 *                    provider, abortSignal})  (SPEC AI-33)
 *     -> Promise<{task, imageSize, text?, reasoning?, objects?, points?, ...frame}>
 *     `image`: one path (relative = beside this page). `task`: "caption"
 *     (`length`) | "query" (`prompt`, `reasoning`) | "detect" (`prompt`; reply
 *     `objects: [{xMin, yMin, xMax, yMax, label, score}]`) | "point" (reply
 *     `points: [{x, y, label}]`). Coordinates 0–1; `maxObjects` caps
 *     detect/point. A model answers its catalog `tasks`; no `model` = first
 *     that can. Rejects like decide ("bad_request" names a model that can).
 *   fused.capture.* -> record the screen, record the mic, grab a still
 *     screen({display, rect, audio, device, cursor, path, maxSeconds, title})
 *     -> Promise<handle> and audio({source: "mic"|"system"|"both", device, path, maxSeconds,
 *     title}) -> Promise<handle> both RESOLVE WHEN THE
 *     RECORDING IS RUNNING, not when it ends — a recording is a session of
 *     unknown length, so what comes back is a handle: {id, path, url, mode,
 *     jobId, state, stop(), cancel()}. `stop()` resolves with the finished file
 *     ({path, url, mime, seconds, bytes}); `cancel()` stops AND DELETES it,
 *     which is also what the download manager's ✕ does to that row. The path is
 *     decided before the first frame exists, so it is on the handle immediately
 *     — which is what makes `fused.ai.transcribe({path})` the next line rather
 *     than a blob round-trip through JS.
 *     `audio` on a screen recording is false, "mic", "system" or "both", named
 *     rather than boolean and refused rather than coerced. `device` picks a
 *     microphone THERE. `audio({source})` is "mic" (default), "system" or
 *     "both" on macOS; on Linux only "mic" — the other two are
 *     refused, naming the screen recording that does it. macOS audio-only
 *     "mic" records the system's current input and refuses a `device`;
 *     "system" refuses one too; "both" honours it. `stop()` may add a
 *     `warning` sentence ("no system audio was captured …") to the result.
 *     A recording is a JOB ROW, so it survives the page that started it:
 *     `list()` finds live ones (including another page's) and `attach(id)`
 *     hands the handle back. For elapsed seconds read that row —
 *     `fused.watchJob(rec.jobId)` — rather than looking for a callback here.
 *     Nothing ends by itself except `maxSeconds` (default 30 min), and hitting
 *     it is a STOP, not a cancel: the file is kept. That matters because a page
 *     can be closed mid-recording, and then the ✕ is the only control left.
 *     screenshot({display, rect, cursor, path}) -> Promise<{path, url,
 *     width, height, bytes, mime}> is the one call with no handle and no job
 *     row: it is milliseconds. The FILE'S EXTENSION picks png or jpeg (there is
 *     no `format`, so a path and a format cannot disagree). Native on every
 *     platform, so it needs no readable document and raises no share prompt —
 *     a cross-origin pane is shootable.
 *     sources() -> what this machine can capture and what it is waiting for
 *     ({video, audio, systemAudio, screenshot} each {available, granted,
 *     reason}, plus `displays` and `microphones`). It NEVER prompts — the
 *     permission dialog rides the first real capture — so it is safe to call
 *     while drawing a record button. `available: false` always carries a
 *     `reason`, and a start rejects .type "unavailable" with the same sentence.
 *     Local only — not available on hosted/exported pages.
 *     WHAT DIFFERS BY PLATFORM, since one API serves two: on macOS the app
 *     records natively (macOS 15+, 14 for the still) with no picker, and a
 *     recording outlives the page that started it. On Linux the browser
 *     records and the server writes the file, so the share picker opens
 *     when a screen recording starts, `display`/`rect`/`cursor` are REFUSED on
 *     screen() with a sentence saying why, and a full page reload ends a
 *     recording — the file is kept and its row says so. `device` works on audio() there, and does not on
 *     macOS. Ask sources() and read the `reason`s rather than sniffing the
 *     platform: there is deliberately no field naming which one served you.
 *   fused.terminal.open({cwd}?) -> Promise<void> and
 *   fused.terminal.run(command, {cwd}?) -> Promise<void>
 *     Open the status-bar terminal drawer — `open` bare, in a folder, or with
 *     a command already typed in (`run`, which also cds first when `cwd` is
 *     given). Resolves once the request has been handed to the shell that
 *     owns the drawer, not once a shell has actually opened it or run the
 *     command — there is no round trip that would let it mean more. `command`
 *     must be a non-empty string. Rejects with a plain Error when there is no
 *     shell to hand the request to (a standalone /render page, the
 *     hosted/exported runtime, or an embedded pane — the drawer itself
 *     doesn't exist there).
 *   fused.watchJob(id) -> {get, watch, stop, cancel}
 *     Observe a job this page did NOT create — the server-owned work that
 *     fused.ai.models.load() and image generation start. The read side of the
 *     download manager; trackJob below is the write side. TRACK is "I am doing
 *     this and reporting it" (takes a spec, creates a row); WATCH is "someone
 *     else is doing it and I am looking" (takes an id).
 *   fused.trackJob(spec) -> handle {update, finish, fail, cancelled, cancelRequested}
 *     Report a long-running operation THIS PAGE is running to the shell's
 *     download manager, so it stays visible after the page that started it is
 *     navigated away from (SPEC §36, D244). Model downloads are the server's
 *     job (SPEC §40); a page observes them with fused.watchJob() instead of
 *     reporting them. Every
 *     method is fire-and-forget and never rejects — reporting is decoration and
 *     must not be able to break the work it describes. A no-op stub on a
 *     hosted page (there is no manager there), so a view that reports progress
 *     still exports.
 *   fused.fileIndex.* -> the machine-wide file index, without hand-rolling fetch()
 *     search({root, q, limit}) — one folder's indexed corpus, the per-keystroke
 *     path. query({sql, limit}) — one read-only SQL statement over the `files`
 *     and `dirs` views, which is how you get totals, per-extension breakdowns
 *     and path matches too.
 *     TWO methods on purpose. `query` already subsumes what a wrapped
 *     stats call would be, and readiness rides on every response, so a
 *     `status` method was surface without capability. Scanning, editing
 *     roots/ignore and the repos derivation stay raw fetch + `X-Fused: 1`
 *     (documented in skills/fused-render-index) — managing the index is a shell
 *     action, not a render path, and so are /api/index/delete (wipes the whole
 *     store) and /api/index/ask (spends AI credits per call).
 *     Both resolve with the endpoint's own payload PLUS a normalized
 *     `ready: {indexed, scanning, stale, reason}`. That envelope is the point:
 *     an index query answers zero rows both when nothing matches and when no
 *     index was ever built, and rendering the second as the first is a silent
 *     lie. A `ready` field is null only when that response genuinely cannot say
 *     — `search` alone reports `scanning: null`, being the per-keystroke path
 *     that must not double its request count. `reason` is "no-index",
 *     "outdated", "not-covered" or null. Unlike runPython there is no supersede
 *     channel: a per-keystroke caller must guard its own renders against an
 *     earlier reply landing last. LOCAL ONLY — a hosted page has no index.
 *   fused.tasks.* -> Claude tasks (a task is a conversation: running, finished,
 *     or scheduled and not started yet), the same rows the shell's Tasks page
 *     draws. Every verb returns a Promise and never throws synchronously; a
 *     failure rejects with an Error whose message is the server's sentence,
 *     plus `.status` (HTTP) and `.error` (that sentence).
 *     list({scope, status, archived}) -> Task[] — scope "app" (default: tasks
 *       under THIS page's app folder, resolved server-side) or "all";
 *       `status` is a list of statuses to keep; archived rows are dropped
 *       unless `archived: true` or `status` names "archived". Filters run
 *       client-side, scope runs on the server.
 *     get(key, {scope}) -> Task|null — also finds a started task by the
 *       `pending:<entry>` key it wore before its session began. Scoped like
 *       list(): a task outside this app is null unless `scope: "all"`.
 *     create({prompt, target, title, model, effort, backend, permissionMode,
 *       due}) -> TaskHandle (below). `due` is ISO or a Date; omit it to start
 *       now. `backend` is which agent runs it, "claude" or "copilot"; omitted,
 *       the Preferences default at create. An agent switched off, plan mode on
 *       Copilot, or a model from the other agent's list rejects 400. Rows
 *       carry `backend` too.
 *     send(key, text, {model, effort}) -> {queued, key} — a follow-up message;
 *       `queued` means it waits behind the run in flight. A `pending:` key
 *       rejects 409 (no session yet); a handle's send() looks the key up first.
 *     cancel(key) -> void — stop the run in flight (404 when none).
 *     archive(key) / unarchive(key) / delete(key) -> void
 *     markRead(key, messageId?) -> void — one message, or the whole task.
 *     messages(key) -> TaskMessage[] — the full thread, newest first.
 *     transcript(key, {native, file, scope}) -> turns[] — the conversation.
 *     settings(key, {model, effort}, {scope}) -> void — only the fields given
 *       change. Both find the task as get() does, and need a started session
 *       (409 before it; 404 for a key not found in scope).
 *     watch(fn, {scope, status, archived}) -> unsubscribe — fn(rows, change):
 *       `rows` is the current filtered listing; `change` is {full, rows,
 *       gone} — `full` for a whole (re-)read, else the rows that moved and
 *       the keys that left (only keys the feed held). ONE long-poll per
 *       document per scope, shared by
 *       every watcher and handle and refcounted (off with the last one); a
 *       late watcher is replayed what is held. Hidden tabs sit the poll out.
 *     TaskHandle: {key, entryId, get(), send(text, opts), cancel(), archive(),
 *       watch(fn(row, change)) -> unsubscribe, done}. `key` starts as
 *       `pending:<entryId>` and flips to the session id once the session's
 *       row appears. `done` resolves with the row once the status reaches
 *       done or archived (needs_attention and blocked are still live: the
 *       task is waiting on the human, not finished — read `.status`), or
 *       with the last row seen if the task is deleted or drops out of a full
 *       re-read; it never rejects. A quiet row only counts once the handle
 *       has seen the task running (in_progress, needs_attention or blocked)
 *       since its create or its last send(): the listing can still read the
 *       OLD "done" for a few seconds before a new turn shows, so without that
 *       evidence the row is re-read after 15 s and `done` settles only if it
 *       is still quiet. The handle watches this app's tasks, or the target's
 *       folder when `target` is given — never every task — and rides that
 *       shared feed until `done` settles, then lets go (and its watchers go
 *       quiet).
 *         const t = await fused.tasks.create({prompt: "Summarise notes.md"});
 *         t.watch((row) => row && render(row.status));
 *         const row = await t.done;   // t.key is the session id by now
 *         if (row.status === "done") t.send("Now shorten it to 3 bullets");
 *     ui({view, task, scope}) -> Promise<url> — the shell's Tasks UI, shaped
 *       for an <iframe> in your page: chrome-less (no sidebar or docks),
 *       scoped to this app's tasks by default (`scope: "all"` for every
 *       task), `view` one of list (default) | board | cards | calendar, and
 *       `task: <key>` opens that task's detail with its chat beside the list.
 *       Same origin, so the frame follows your page's theme by itself.
 *         const f = document.querySelector("iframe#tasks");
 *         f.src = await fused.tasks.ui({ view: "board" });
 *         t.watch((row) => row && fused.tasks.ui({ task: row.key }).then((u) => (f.src = u)));
 *     LOCAL ONLY — a hosted page has no tasks.
 *   fused.bots.* -> the Bots sub-app (docs/bots.md §13): see the bots on this
 *     Mac and give one a message. Same contract as fused.tasks (Promises,
 *     the server's sentence as the Error with `.status`/`.error`).
 *     list() -> Bot[] — {id, name, kind: "bot"|"super"|"expert", preset,
 *       description, status, busy, task, note, step, waitingOn, model, effort,
 *       face, hidden, pinned, updated}; Super Bot is listed and reachable.
 *       The experts (while Experts is on) are listed too, kind "expert":
 *       `description` is what the expert knows, and get/send/watch and a
 *       BotTurn work on one as on a bot. A message goes into the expert's own
 *       chat, marked as from this app; a busy expert rejects 409 `busy`; a
 *       card or a question it raises reads `blocked {kind: "approval"}` and is
 *       answered at the Mac; files are saved for it to open (no thumbnails).
 *     get(idOrName) -> Bot|null — by id, else exact name (case-insensitive).
 *     send(idOrName, text, {files}) -> BotTurn — starts a task on an idle
 *       bot, stamped as from THIS app (the server names the app from
 *       X-Fused-Page). `files`: File/Blob/{name, blob}, 8 MB each, saved to
 *       the bot's files/ like a composer attachment; an image also goes into
 *       the model turn beside the text (scaled client-side), when the bot's
 *       engine can see (`turn.vision`). A busy bot, a popped-out browser or a
 *       take-over rejects 409 with `.reason` busy | headed | control; watch()
 *       says when it is free. Super Bot runs an app's task under the posture a
 *       text gets: every write and command asks on a card in its chat.
 *     watch(fn) -> unsubscribe — fn(bots) on every poll (1.5 s, shared).
 *     BotTurn: {bot, addr, vision, state, blocked, events, result, done,
 *       watch(fn(event, turn)) -> unsubscribe, send(text, {files}), stop()}.
 *       `state` is working | blocked | done | failed | cancelled, derived
 *       from the bot's own events (a `question`/`approval` blocks it until
 *       the user answers at the Mac; `blocked` says {kind, text}); `done`
 *       resolves {state, text, summary, seq, artifacts, events} and never
 *       rejects. send() is a follow-up: an instruction, or the answer to the
 *       bot's `ask` — never to an approval card. stop() stops this task only.
 *         const t = await fused.bots.send("Researcher", "Top 3 HN posts about Rust today, as a list.");
 *         t.watch((ev) => ev.role === "note" && setStatus(ev.text));
 *         const r = await t.done;  // r.state === "done" ? r.text : t.blocked
 *     LOCAL ONLY — a hosted page has no bots; 403 while Bots is off in Preferences.
 *   fused.experts.* -> the expert(s) THIS app owns (docs/experts.md, app-owned
 *     experts): the entry page names each in a
 *     `<meta name="fused-app-expert" content="<id>">` line, publishing packs
 *     it into the app, and installing or opening the app puts it on this Mac.
 *     Same contract as fused.bots (Promises, the server's sentence as the
 *     Error with `.status`/`.error`).
 *     mine(name?) -> ExpertHandle|null — no name: the first expert the app
 *       declares; a name: the declared expert called that (case-insensitive).
 *       null when the app declares none (or none has that name).
 *     list() -> ExpertHandle[] — every expert the app declares, in order.
 *     While Experts is off only the app's entry page knows what it declares
 *       (its own meta lines; the server answers nothing then): there mine()
 *       is an "off" handle for the first, null with a name (names are not
 *       known while off) and null on a page that declares none.
 *     ExpertHandle: {state, declared, ...row, error?, send(text, {files}),
 *       watch(fn(handle)) -> unsubscribe, stop(), restore()}. `state` is
 *       ready | off (Experts is switched off) | removed (the user deleted it
 *       here) | missing (not on this Mac) | pending (still installing).
 *       `declared` is the id the app names; a ready handle also carries the
 *       expert's fused.bots row (id, name, description, busy, status...), one
 *       not ready only its `name` (from the app's packed file, else null) and,
 *       when the server knows why it is not here, `error` (a failed install).
 *       send() returns the same BotTurn fused.bots.send does; on any other
 *       state it rejects 409 with `.reason` = the state (a missing one's
 *       message is its `error` when it has one). watch() calls fn with a fresh
 *       handle on every poll (1.5 s; one read per poll for every watcher on
 *       the page), never after its unsubscribe. stop() stops the turn that
 *       same handle started with send() (a handle from watch or restore has
 *       started none). restore() brings back a removed expert from the app's
 *       packed copy and resolves the fresh handle. A page outside an app gets
 *       a plain 400 from every call.
 *         const ex = await fused.experts.mine();
 *         if (ex && ex.state === "ready") {
 *           const t = await ex.send("Which layer should this chart read?");
 *           const r = await t.done;
 *         } else if (ex && ex.state === "removed") showRestoreButton(() => ex.restore());
 *     LOCAL ONLY — a hosted page has no experts.
 *   fused.connect.* -> Connections (SPEC-connect-oauth.md §4/§11): the services
 *     a person signed in to at Preferences → Integrations (Notion, GitHub,
 *     Slack...), and their tools, run on the server's side. The token never
 *     reaches the page: it asks, the server calls the vendor, the page gets
 *     the result. Same contract as fused.tasks (Promises, the server's
 *     sentence as the Error with `.status`/`.error`).
 *     list() -> Provider[] — {key, name, icon, privacy, auth: [{kind, label,
 *       available, reason?}], state, account, tools (a count), ...}; `state`
 *       is disconnected | pending | connected | reconnect | error.
 *     status(key) -> {state, kind, account, url, user_code,
 *       verification_uri, error, tools, store}.
 *     login(key, {kind, value, client_id}) -> status — starts (or joins) the
 *       sign-in; opens `status.url` (the vendor's consent page) in a new tab
 *       when there is one. Prefer sending people to Preferences → Integrations.
 *     logout(key) -> status.
 *     tools(key) -> [{name, description, input_schema, read_only,
 *       destructive}] — [] while not connected.
 *     call(key, name, args) -> {ok, text, content, isError} — `text` is the
 *       result's text joined; `isError` a tool that ran and failed. Not
 *       connected rejects with `.code === "not_connected"` (HTTP 409).
 *         const r = await fused.connect.call("notion", "search", { query: "roadmap" });
 *         show(r.isError ? "Notion said: " + r.text : r.text);
 *     LOCAL ONLY — a hosted page has no server to hold the sign-in.
 *   fused.workbench.udf(ref, opts?) -> a handle on one Fused UDF (SPEC §54),
 *     run in Fused with the user's `fused login`, which stays in the server.
 *     ref: {file: "/abs/node.py"} (a canvas node file runs in its canvas and
 *       environment; any other .py needs {file, env}), {canvas, name, env?,
 *       scope?}, "<canvas>/<udf name>", or "team/<canvas>/<udf name>".
 *       opts.env: a key fused.workbench.envs() lists ("prod", or an
 *       on-prem deployment's key). scope (or opts.scope):
 *       "user" (default: the user's own canvas) | "team" (the canvas of that
 *       name in the user's Fused team, always as saved on Fused). A node file
 *       of a team canvas's reference copy (~/Fused/canvas/<env>/team/...)
 *       runs as that team canvas's UDF on Fused, not as the copy's bytes.
 *     handle.run(params?, {format, cache, confirm, signal}) -> run
 *       format: "auto" (Fused's png for a raster, html for the rest; the
 *         default) | "view" (the value as a page draws it: a table as
 *         application/vnd.fused-render.table+json {columns, rows, total},
 *         an HTML string as html, text as text, a raster as png, the rest
 *         as json) | "html" | "png" | "json" (the value: a table as row
 *         objects, geometry as WKT) | "parquet" (a table's Parquet bytes).
 *       cache: "auto" (default: the saved copy at once, then a fresh run) |
 *         "prefer-saved" (a saved copy ends the run) | "fresh" (no saved
 *         copy, and Fused is asked not to answer from its cache).
 *       confirm: false — a batch/map UDF is declined instead of asked about.
 *       run.saved -> Promise<Result|null>: fused-render's saved copy (last
 *         good answer for the same file contents, params, format and login).
 *       run.result -> Promise<Result>: the fresh answer. `await run` is the same.
 *       run.onLog(fn) — fn({stdout, stderr}) when the run's output arrives.
 *       run.cancel()
 *     Result: {url, contentType, size, hash (the bytes' sha256), source
 *       ("saved" | "fused-cache" | "fresh"), savedAt, seconds, fusedCached,
 *       stdout, stderr,
 *       arrayBuffer(), blob(), text(), json()}. `url` serves the bytes (an
 *       <img src>, a fetch); HTML there runs sandboxed, never as this app.
 *     handle.schema() -> Promise<the UDF's parameters (an OpenAPI operation)>
 *     The runtime asks the user itself before a batch job / batch work / map
 *     UDF runs, and before taking a result over 50 MB; the page cannot
 *     answer for them. Rejections carry `.code`: bad_ref, bad_env,
 *     env_locked, signed_out, unavailable, udf_error (with .line, .stdout,
 *     .stderr), declined, too_large, timeout, cancelled, preview, failed.
 *         const udf = fused.workbench.udf("my_canvas/load_points", { env: "prod" });
 *         const rows = await (await udf.run({ limit: 100 }, { format: "json" })).json();
 *         const team = fused.workbench.udf("team/Shared_Canvas/load_points");
 *     LOCAL ONLY, like fused.connect.
 *   fused.workbench.envs() -> Promise<[{key, label, kind, host, available,
 *     signedIn, default}]>: the Fused environments turned on in Preferences
 *     (empty while Fused Workbench is off). `key` is what `env` takes; kind
 *     "hosted" (Fused prod, …) or "deployment" (an on-prem one); `available`:
 *     a run can use it now; `signedIn`: the user has signed in to it;
 *     `default`: the one a ref without `env` uses. Rejects "unavailable".
 *         const envs = await fused.workbench.envs();
 *         const onprem = envs.find((e) => e.kind === "deployment" && e.signedIn);
 *     LOCAL ONLY.
 *   fused.params.get(key) / getAll() / onChange(cb) -> unsubscribe
 *   fused.params.set(key, value, opts?)   opts: { history: "replace", default: d }
 *                                         value === null REMOVES the key
 *   fused.env -> "local" — the runtime identity. This is the local fused-render app;
 *                the hosted/exported runtime (fused wheel) sets "hosted" instead, so a
 *                page can branch on where it runs and gate any local-only behaviour
 *                when deployed. See docs/EXPORT.md.
 *
 * `window.fused` is the DOCUMENTED public bridge (docs/EXPORT.md's portable-subset
 * table) — every user-authored template writes against it, so anything added here
 * is a contract kept forever, mirrored by the separate hosted stub (the `fused`
 * wheel's own copy of this file). App-internal plumbing (the underscore-prefixed
 * `_fused*` globals below) is deliberately NOT on `fused`: built-in templates
 * reach it as plain globals because they run in the same window this script is
 * injected into; it is not present in the hosted runtime and is not meant to be.
 *
 * Same-origin iframe model: this script talks to an ancestor window's URL
 * directly (no postMessage bridge — see DECISIONS.md D3/D4). The param target
 * is the TOPMOST same-origin ancestor (D46), stopping BELOW any ancestor
 * marked as a param boundary (`_fusedParamBoundary` — both layout shells set
 * one, LM-3/TM-3/D72): it climbs window.parent while the next ancestor is
 * same-origin, reachable, and not a boundary. In normal view/embed mode the
 * direct parent is already the top, so this is unchanged; inside a layout mode
 * (panel or tab) the shell is a boundary, so the climb stops at each pane's/
 * tab's own embed shell — params stay pane-local, captured segment-local
 * inside `_layout` by the shell's ordinary URL sync.
 *
 * Global params still exist but only by hand (D72): top-level params a user
 * types on a layout shell URL are READABLE from every pane (get/getAll merge
 * the same-origin ancestor chain above the boundary; nearer wins, pane-local
 * wins over all), but set() never writes them — writes always land on the
 * pane's own URL. When loaded as a top-level
 * page (target === window, e.g. visiting /render?path=... directly, or a
 * cross-origin ancestor) it falls back to reading/writing its own URL, treating
 * the `path` query key as reserved alongside any `_`-prefixed key.
 *
 * It also carries the appearance theme into view documents — as `data-theme`
 * for the ones that opt in, and as `color-scheme` (browser defaults only) for
 * the ones that don't — see the theme block at the top of the IIFE
 * (SPEC §30, D134).
 */
(function () {
  "use strict";

  // --- Appearance (SPEC §30, D134) -----------------------------------------
  //
  // A built-in template that authored a light palette marks its <html> with
  // `data-fused-theme`; this then keeps `data-theme` on that same element in
  // step with the shell's appearance setting, which is all its
  // `:root[data-theme="light"]` block needs. Everything else — every
  // user-authored .html view, and every built-in view not yet converted — is
  // left completely alone: no attribute, no signal, CSS stays theirs.
  //
  // The opt-in has to be an ATTRIBUTE ON <html>, not a <meta>: this script is
  // injected at the very top of <head> (server.py `/render`) and is
  // parser-blocking, so it runs before anything further down the head has been
  // parsed. That ordering is also why there is no flash — the attribute lands
  // before the document's own stylesheet, let alone its first paint.
  //
  // The theme is READ here rather than pushed in from the shell: reading the
  // same localStorage key (same origin), a same-origin ancestor's resolved
  // theme, or failing both this document's own matchMedia
  // means the shell never has to reach into a view, so a theme change is never
  // a re-render and can never remount or reload a live iframe. Cross-window
  // convergence rides the `storage` event, which fires in every other
  // same-origin browsing context — including this iframe — when the shell
  // writes the key.
  //
  // Must stay in sync with frontend/src/lib/theme.ts and frontend/index.html;
  // tests/test_theme.py pins the three spellings of the key together.
  //
  // Colour presets (D1335) reach opted-in views as TOKENS (D1342, reversing
  // D1335's "the runtime never learns about presets"): the shell's live palette
  // is copied, by its computed style, into the fixed `--fused-*` set below on
  // the view's <html>. There is deliberately no palette table here — the shell
  // stays the only copy — and a standalone view (no shell above it) gets none,
  // so the author's `var(--fused-x, fallback)` fallbacks apply.
  var THEME_KEY = "fused-render:theme";
  // A palette preset dictates light/dark itself (the palette's mode), so the
  // saved appearance preference does not apply under it. Same spellings as
  // frontend/src/platform/lib/theme.ts and omarchyStore.ts.
  var PRESET_KEY = "fused-render:theme-preset";
  var OMARCHY_CACHE_KEY = "fused-render:omarchy-theme";
  // The bundled palette presets and their modes (frontend/src/platform/lib/
  // bundledPalettes.ts; tests/test_theme.py pins them together).
  var BUNDLED_PRESET_MODES = { nord: "dark", gruvbox: "dark" };
  var DARK_QUERY = "(prefers-color-scheme: dark)";

  // With the preference on System, only a TOP-LEVEL document may ask
  // matchMedia. Inside an iframe, `prefers-color-scheme` is not the OS: the
  // browser derives it from the computed `color-scheme` of the parent's
  // <iframe> element (CSS Color Adjust §"preferred color scheme"). This
  // script is parser-blocking at the very top of the child's <head>, so in a
  // nested chain (embed shell → fusedapp template → entry page) it can run
  // before an ancestor's own color-scheme has been applied — the query then
  // answers with a transient default, and Chrome does not fire the matchMedia
  // `change` event when the inherited value settles, so the wrong answer
  // froze until the next refresh, winning or losing the race at random.
  // Instead a framed document INHERITS the nearest same-origin ancestor's
  // already-resolved theme (they run this same script, or are the shell whose
  // index.html bootstrap sets `data-theme` pre-paint), and the mutation
  // observer in startTheme keeps it following later flips.
  // The inherit is race-free where matchMedia was not: an ancestor's copy of
  // this script is parser-blocking at the top of ITS <head>, and its iframes
  // are created by content that parses after it — so by the time this child
  // document exists, every same-origin ancestor already carries `data-theme`
  // or `style.colorScheme` (the embed shell sets `data-theme` in index.html's
  // pre-paint bootstrap, likewise before any iframe mounts).
  //
  // Returns { theme, win } — `win` is the ancestor the value came from, so
  // startTheme can observe THAT document for later flips (observing a nearer
  // non-participating ancestor would freeze the theme on an OS flip).
  function inheritedTheme() {
    var w = window;
    try {
      while (w.parent !== w) {
        w = w.parent;
        var el = w.document.documentElement;
        var t = el.getAttribute("data-theme") || el.style.colorScheme;
        if (t === "light" || t === "dark") return { theme: t, win: w };
      }
    } catch (e) {
      /* cross-origin ancestor — stop climbing, resolve on our own */
    }
    return null;
  }

  // PUBLIC CONTRACT (SPEC §30, skills/fused-render-theming): the custom
  // properties an opted-in view may read, each [view token, shell token]. Adding
  // one is additive; renaming or removing one breaks every generated app.
  var VIEW_TOKENS = [
    ["--fused-bg", "--bg"],
    ["--fused-bg-alt", "--bg-alt"],
    ["--fused-bg-panel", "--bg-panel"],
    ["--fused-fg", "--fg"],
    ["--fused-fg-muted", "--fg-muted"],
    ["--fused-fg-faint", "--fg-faint"],
    ["--fused-border", "--border"],
    ["--fused-sel", "--sel"],
    ["--fused-accent", "--accent"],
    ["--fused-on-accent", "--on-accent"],
    ["--fused-error", "--error"],
    ["--fused-success", "--success"],
    ["--fused-warning", "--warning"],
  ];

  // The nearest same-origin ancestor to copy tokens from: either an opted-in
  // view that already carries its own (the fusedapp template framing an app's
  // entry page — it has the shell's values, so copy those), or the shell itself
  // (a `data-theme` root that is not an opted-in view — read its computed
  // style). Same climb shape as inheritedTheme: stop at a cross-origin ancestor.
  function tokenSource() {
    var w = window;
    try {
      while (w.parent !== w) {
        w = w.parent;
        var el = w.document.documentElement;
        if (el.hasAttribute("data-fused-theme")) {
          if (el.style.getPropertyValue("--fused-bg")) return { win: w, el: el, view: true };
        } else if (el.hasAttribute("data-theme")) {
          return { win: w, el: el, view: false };
        }
      }
    } catch (e) {
      /* cross-origin ancestor — no tokens, the author's fallbacks apply */
    }
    return null;
  }

  // Copy the source's tokens and preset name onto `root`. An empty value is
  // REMOVED (not set empty) so `var(--fused-x, fallback)` falls back.
  function applyTokens(root) {
    var src = tokenSource();
    if (!src) return;
    var name = src.view
      ? src.el.getAttribute("data-fused-theme-name")
      : src.el.getAttribute("data-theme-name");
    if (name) root.setAttribute("data-fused-theme-name", name);
    else root.removeAttribute("data-fused-theme-name");
    var cs = src.view ? null : src.win.getComputedStyle(src.el);
    for (var i = 0; i < VIEW_TOKENS.length; i++) {
      var v = src.view
        ? src.el.style.getPropertyValue(VIEW_TOKENS[i][0])
        : cs.getPropertyValue(VIEW_TOKENS[i][1]);
      v = (v || "").trim();
      if (v) root.style.setProperty(VIEW_TOKENS[i][0], v);
      else root.style.removeProperty(VIEW_TOKENS[i][0]);
    }
  }

  function presetMode() {
    try {
      var preset = localStorage.getItem(PRESET_KEY);
      if (Object.prototype.hasOwnProperty.call(BUNDLED_PRESET_MODES, preset)) {
        return BUNDLED_PRESET_MODES[preset];
      }
      if (preset !== "omarchy") return null;
      var inherited = inheritedTheme();
      if (inherited) return inherited.theme;
      var cached = JSON.parse(localStorage.getItem(OMARCHY_CACHE_KEY) || "null");
      if (cached && (cached.mode === "light" || cached.mode === "dark")) return cached.mode;
    } catch (e) {
      /* blocked storage or a malformed cache — resolve as for any preset */
    }
    return null;
  }

  function resolvedTheme() {
    var paletteMode = presetMode();
    if (paletteMode) return paletteMode;
    var pref = null;
    try {
      pref = localStorage.getItem(THEME_KEY);
    } catch (e) {
      /* private mode / blocked storage — fall through to the OS preference */
    }
    if (pref === "light" || pref === "dark") return pref;
    // Nothing saved (first launch, or storage blocked): a TOP-LEVEL document
    // starts Dark, like the shell's loadThemePref(). A framed one keeps
    // inheriting below, so it always matches whatever framed it. Only an
    // explicit System choice follows the OS.
    if (pref !== "system" && window.parent === window) return "dark";
    var inherited = inheritedTheme();
    if (inherited) return inherited.theme;
    try {
      return window.matchMedia(DARK_QUERY).matches ? "dark" : "light";
    } catch (e) {
      return "dark"; // no matchMedia — keep today's appearance
    }
  }

  function startTheme() {
    var root = document.documentElement;
    if (!root) return;
    // Two kinds of document, one resolved theme:
    //
    //   OPTED IN (`data-fused-theme`) — the attribute goes on, its own
    //   `:root[data-theme="light"]` block does the rest. Its CSS owns every
    //   colour it paints.
    //
    //   NOT OPTED IN — a user-authored view, or a built-in not yet converted.
    //   Its CSS still stays entirely its own; what it gets is `color-scheme`,
    //   which changes no author colour at all — it only tells the browser
    //   which set of DEFAULTS to use. That matters because the shell paints
    //   its frames on its own backdrop (styles/base.css), so a document that
    //   sets no background of its own is transparent over a dark surface while
    //   its unstyled text stays UA black. Canvas and default text colour are a
    //   pair and have to flip together: with color-scheme set, the browser
    //   supplies a dark canvas AND light text, and the page reads exactly as
    //   it does standalone in a dark-mode browser. A page that DOES set its
    //   own background is unaffected — author colours always win.
    // `color-scheme` goes on EVERY document, opted in or not. It changes no
    // author colour — it only picks which set of browser defaults applies —
    // and it is the only thing that can paint the canvas correctly before the
    // document's own stylesheet has been parsed, which is exactly the window
    // the white flash lived in. (This script is parser-blocking at the top of
    // <head>, so "before" here means before anything else in the document.)
    var optedIn = root.hasAttribute("data-fused-theme");
    var apply = function () {
      var theme = resolvedTheme();
      root.style.colorScheme = theme;
      if (optedIn) {
        root.setAttribute("data-theme", theme);
        applyTokens(root);
      }
    };
    apply();
    // Another window changed the setting (a `clear()` reports key === null).
    window.addEventListener("storage", function (event) {
      if (
        event.key === null ||
        event.key === THEME_KEY ||
        event.key === PRESET_KEY ||
        event.key === OMARCHY_CACHE_KEY
      ) apply();
    });
    // The OS flipped while the setting is System — including macOS's automatic
    // sunset switch. Harmless when the setting is pinned: apply() re-reads the
    // preference, which still wins.
    try {
      window.matchMedia(DARK_QUERY).addEventListener("change", apply);
    } catch (e) {
      /* no matchMedia — a pinned Light/Dark still works */
    }
    // Framed documents inherit their theme (see inheritedTheme) — but a
    // System-mode OS flip only reaches the top-level document's matchMedia,
    // and no `storage` event fires for it. Follow the resolving ancestor's
    // theme by observing the attributes it writes; each frame does this, so
    // the flip cascades down a nested chain one document at a time.
    try {
      var source = inheritedTheme();
      if (source) {
        new MutationObserver(apply).observe(source.win.document.documentElement, {
          attributes: true,
          attributeFilter: ["data-theme", "data-theme-name", "data-theme-gen", "data-fused-theme-name", "style"],
        });
      }
      // The token source can be a different window than the theme source (a
      // preset change lands as an attribute write on the shell / framing view).
      var tokens = optedIn ? tokenSource() : null;
      if (tokens && (!source || tokens.win !== source.win)) {
        new MutationObserver(apply).observe(tokens.win.document.documentElement, {
          attributes: true,
          attributeFilter: ["data-theme", "data-theme-name", "data-theme-gen", "data-fused-theme-name", "style"],
        });
      }
    } catch (e) {
      /* cross-origin parent — matchMedia above is all we have */
    }
  }

  startTheme();

  // --- Scrollbars -----------------------------------------------------------
  //
  // Every view gets the shell's quiet scrollbar (frontend/src/styles/
  // scrollbars.css): a 10px classic bar, transparent track, and a thumb that
  // shows only while the pointer is over the element that scrolls. Without
  // this a view's bars are whatever the engine draws by default, and some
  // engines draw a light track in a dark frame however `color-scheme` is set,
  // which is why apps kept pasting their own `::-webkit-scrollbar` block.
  //
  // The thumb's ink is `currentColor`, so it reads against whatever the view
  // paints, opted into theming or not, with no palette here.
  //
  // The sheet goes in now, while this parser-blocking script is the only thing
  // in <head>, so it lands ahead of every stylesheet the view has. Each rule is
  // `*`-level specificity, so the view's own rules at the same specificity win
  // by order, and anything more specific wins outright. An element with a
  // non-`auto` `scrollbar-width`/`scrollbar-color` makes Chromium ignore the
  // pseudo rules, so standard scrollbar CSS still wins too. A view that wants
  // the engine's native bars puts `data-fused-scrollbars="native"` on <html>.
  //
  // The custom property is set on EVERY element (as in scrollbars.css): it
  // inherits, and every ancestor of the pointer is `:hover`, so without a value
  // of its own each scroller under the pointer would light up together.
  //
  // The VIEWPORT scrollbar's track is the exception to "transparent": that bar
  // sits outside the canvas, so a transparent track shows the parent document
  // through the frame (a dark stripe down a white page). It is painted with
  // the document's own canvas colour, which syncScrollbarCanvas keeps in
  // `--fused-sb-canvas` on <html>. WebKit matches the viewport bar only with
  // an unqualified `::-webkit-scrollbar-*` selector (`html::…` and `:root::…`
  // never apply), but it does inherit <html>'s custom properties, so every
  // track reads the variable and everything inside <body> resets it.
  var SCROLLBAR_CSS =
    ":where(*){--fused-sb-thumb:transparent}" +
    ":where(*:hover){--fused-sb-thumb:color-mix(in srgb,currentColor 25%,transparent)}" +
    ":where(body *){--fused-sb-canvas:transparent}" +
    "::-webkit-scrollbar{width:10px;height:10px}" +
    "::-webkit-scrollbar-track,::-webkit-scrollbar-corner" +
    "{background:var(--fused-sb-canvas,transparent)}" +
    "::-webkit-scrollbar-thumb{background:var(--fused-sb-thumb);" +
    "background-clip:padding-box;border:3px solid transparent;border-radius:999px}";

  function isTransparent(color) {
    return !color || color === "transparent" || /^rgba\(.*,\s*0\)$/.test(color);
  }

  // The canvas colour, by the CSS background propagation rule: <html>'s
  // background if it has one, else <body>'s. Neither means the document paints
  // no canvas, and the track stays transparent like the rest of it.
  function syncScrollbarCanvas() {
    var root = document.documentElement;
    var color = getComputedStyle(root).backgroundColor;
    if (isTransparent(color) && document.body) color = getComputedStyle(document.body).backgroundColor;
    var next = isTransparent(color) ? "" : color;
    // Only on a change: the root observer below watches `style`, and an
    // unconditional write would wake it again every frame.
    if (root.style.getPropertyValue("--fused-sb-canvas") === next) return;
    if (next) root.style.setProperty("--fused-sb-canvas", next);
    else root.style.removeProperty("--fused-sb-canvas");
  }

  function startScrollbars() {
    var root = document.documentElement;
    var head = document.head;
    if (!root || !head) return;
    if (root.getAttribute("data-fused-scrollbars") === "native") return;
    var style = document.createElement("style");
    style.setAttribute("data-fused-scrollbars", "");
    style.textContent = SCROLLBAR_CSS;
    head.insertBefore(style, head.firstChild);
    // The canvas colour is only known once the view's stylesheets and <body>
    // exist, and it moves when the view re-themes: a class or attribute flip
    // on <html>/<body>, a preset's tokens landing in <html>'s style, or a
    // `prefers-color-scheme` block.
    var sync = function () {
      requestAnimationFrame(syncScrollbarCanvas);
    };
    var observeBody = function () {
      if (document.body) {
        new MutationObserver(sync).observe(document.body, { attributes: true });
      }
    };
    document.addEventListener("DOMContentLoaded", function () {
      observeBody();
      sync();
    });
    window.addEventListener("load", sync);
    new MutationObserver(sync).observe(root, {
      attributes: true,
      attributeFilter: ["class", "style", "data-theme", "data-fused-theme-name"],
    });
    try {
      window.matchMedia(DARK_QUERY).addEventListener("change", sync);
    } catch (e) {
      /* no matchMedia — the observers above still follow a re-theme */
    }
  }

  startScrollbars();

  // --- The pane focus contract (`_nofocus=1`) -------------------------------
  //
  // A page rendered in the explorer's PREVIEW PANE must not take the keyboard.
  // The pane is a same-origin iframe, so an `autofocus` attribute — or any
  // el.focus() in a boot path — pulls document focus out of the shell, and the
  // listing's arrow keys stand down the moment focus leaves it: opening a
  // preview stopped you browsing file to file from the keyboard.
  //
  // This lives HERE, in the script injected into every rendered page, rather
  // than in the one template that happened to surface the bug — that template
  // was not special, and the next one with an input would have re-broken it.
  // The shell marks the frame's URL and every page gets the behaviour for free:
  //
  //   • a focus that lands anyway is bounced straight back out — the case
  //     `autofocus` falls into, since the browser queues its candidate when the
  //     element is inserted and no cooperation in here can dequeue it;
  //   • el.focus() and select() are DROPPED until the reader actually interacts
  //     with the page — the whole boot path, however long its async tail,
  //     rather than some guessed settle window;
  //   • scrollIntoView keeps its scroll inside this document;
  //   • the first real user gesture in the document lifts all of it,
  //     permanently: from then on everything works exactly as written. Clicking
  //     into the pane is a deliberate act and the page owns itself after it.
  //
  // NOTHING IS PUBLISHED FOR PAGES TO CONSULT. A per-page flag would let a
  // page gate its own boot focus instead of being corrected, and every page
  // that has not been written yet would need to opt in correctly. One
  // mechanism, applied to every page including the ones nobody has written
  // yet, beats two that have to agree.
  //
  // The param name is mirrored in frontend/src/platform/lib/frame-focus.ts,
  // which is where the contract is written down; the shell-side guard there is
  // what covers frames this suppression cannot reach.
  var NO_FOCUS_PARAM = "_nofocus";
  // The other half of what a shell-mounted frame is told: this render is a
  // PICTURE of a page, not a use of one (D301 records opens off its absence).
  // Read here as well as by the shell, because two of the containments below
  // are about being a thumbnail rather than about focus.
  var PREVIEW_PARAM = "_preview";

  // One reader for both: an affirmative `=1` and nothing else, so a `_nofocus=0`
  // is a "no" rather than "the key is present, therefore yes".
  function flagRequested(search, param) {
    try {
      return new URLSearchParams(String(search).replace(/^\?/, "")).get(param) === "1";
    } catch (e) {
      return false;
    }
  }

  function noFocusRequested(search) {
    return flagRequested(search, NO_FOCUS_PARAM);
  }

  // INHERITED, not just requested. A page the shell mounts as a picture may
  // frame a page of its own, and that inner URL is the app author's — it carries
  // none of the shell's stamps, so asking only about `location.search` left
  // every nested frame free to take focus (and to write the shell's URL) while
  // its scroll chain still reached the card grid. The thumbnail flag has had
  // this inheritance on the shell side all along (router.ancestorIsPreview);
  // this is the same climb, for either flag: up while same-origin, stopping
  // where a cross-origin read throws, since nothing above that boundary is ours
  // to read anyway.
  function selfOrAncestorHasFlag(param) {
    if (flagRequested(location.search, param)) return true;
    try {
      var w = window;
      while (w.parent && w.parent !== w) {
        w = w.parent;
        if (flagRequested(w.location.search, param)) return true;
      }
    } catch (e) {
      /* cross-origin ancestor: the climb ends here */
    }
    return false;
  }

  // --- end of the flag readers ---

  // Is this render a card thumbnail — mine or an ancestor's? One containment
  // hangs off it: a thumbnail writes no URL but its own (findTarget below).
  var IS_THUMBNAIL = selfOrAncestorHasFlag(PREVIEW_PARAM);

  function startNoFocus() {
    if (!selfOrAncestorHasFlag(NO_FOCUS_PARAM)) return;

    // Anything that manages to take focus anyway gives it straight back. This
    // is the one that catches `autofocus`, which cannot be beaten by stripping
    // the attribute: the browser queues the CANDIDATE when the element is
    // inserted, so removing the attribute afterwards does not dequeue it.
    // Capture, so it runs before the page's own focus handlers.
    //
    // The shell blurs the FRAME as well (its focus guard) — that is what
    // actually returns the keyboard to the listing, since focus on an element
    // in here leaves the embedder's activeElement on the iframe either way.
    // This half is what stops the caret sitting in a composer the reader never
    // put it in.
    var bounceFocus = function (e) {
      var el = e.target;
      if (el && typeof el.blur === "function") el.blur();
    };
    document.addEventListener("focusin", bounceFocus, true);

    // `select()` joins the focus gate. It is the escape nobody expects, because
    // it reads as a selection call: `input.select()` FOCUSES the input on the
    // way (Blink, WebKit), and it does it natively — so the patched
    // `HTMLElement.prototype.focus` below never sees it and the suppression it
    // is under does not apply. Suppressed outright rather than reduced to
    // "select without focusing": a thumbnail is a picture, and a selection
    // highlight on a control nobody clicked says nothing about the app.
    var selectOwners = [window.HTMLInputElement, window.HTMLTextAreaElement];
    var realSelects = [];
    for (var si = 0; si < selectOwners.length; si++) {
      if (!selectOwners[si]) continue;
      realSelects.push([selectOwners[si], selectOwners[si].prototype.select]);
      selectOwners[si].prototype.select = function () {
        /* embedded and unasked: no selection, and so no focus with it */
      };
    }

    // scrollIntoView, CONTAINED. Same jump as a stolen focus with no focus in
    // it at all: the native call scrolls every scroll container up the chain,
    // and the chain does not stop at this frame — it walks out into the
    // embedder's own scroller, so a thumbnail whose app scrolls a chat log to
    // the bottom on boot drags the card grid to its own row. There is no native
    // way to stop that from either side (w3c/csswg-drafts#7134 is the open
    // request for one; WebKit blocks cross-origin bubbling, Blink does not), and
    // a thumbnail is same-origin with the shell by design (THUMB_SEAL).
    //
    // So the native call is not made. What the author meant — bring this element
    // into view INSIDE this page — is done here instead, walking this document's
    // own scrollable ancestors and stopping at its own viewport. Nothing crosses
    // the frame boundary, and the shell needs to know nothing about it: an app
    // that scrolls its own log to the bottom still shows its bottom in the
    // thumbnail.
    //
    // Instant, always: an animated scroll inside a picture is frames of work for
    // something nobody is watching, and it is the reason this cannot be done by
    // measuring afterwards.
    var realScrollIntoView = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = function (arg) {
      // The three argument shapes, kept faithful: `false` aligns to the end,
      // `true`/nothing to the start, an options object keeps its own alignment.
      var block = arg === false ? "end" : "start";
      var inline = "nearest";
      if (arg && typeof arg === "object") {
        if (arg.block) block = arg.block;
        if (arg.inline) inline = arg.inline;
      }
      containScroll(this, block, inline);
    };

    // How far a container must move to satisfy one axis of an alignment. Reads
    // as the spec does: start/end/center are absolute, `nearest` is the smallest
    // move that makes the element visible and nothing at all if it already is.
    function alignDelta(tStart, tEnd, cStart, cEnd, mode) {
      if (mode === "start") return tStart - cStart;
      if (mode === "end") return tEnd - cEnd;
      if (mode === "center") return (tStart + tEnd) / 2 - (cStart + cEnd) / 2;
      if (tStart >= cStart && tEnd <= cEnd) return 0; // already in view
      if (tEnd - tStart > cEnd - cStart) return tStart - cStart; // taller than the box
      return Math.abs(tStart - cStart) < Math.abs(tEnd - cEnd) ? tStart - cStart : tEnd - cEnd;
    }

    function containScroll(el, block, inline) {
      if (!el || typeof el.getBoundingClientRect !== "function") return;
      var node = el.parentElement;
      var guard = 0;
      while (node && guard++ < 100) {
        var canY = node.scrollHeight > node.clientHeight;
        var canX = node.scrollWidth > node.clientWidth;
        if (canY || canX) {
          // Re-measured per container: moving an outer one moves the element.
          var t = el.getBoundingClientRect();
          var box = node.getBoundingClientRect();
          if (canY) node.scrollTop += alignDelta(t.top, t.bottom, box.top, box.bottom, block);
          if (canX) node.scrollLeft += alignDelta(t.left, t.right, box.left, box.right, inline);
        }
        node = node.parentElement;
      }
      // This frame's own viewport, and the walk ENDS here — scrolling it moves
      // nothing outside the frame, which is the whole point.
      try {
        var f = el.getBoundingClientRect();
        var dy = alignDelta(f.top, f.bottom, 0, window.innerHeight, block);
        var dx = alignDelta(f.left, f.right, 0, window.innerWidth, inline);
        if (dx || dy) window.scrollBy(dx, dy);
      } catch (e) {
        /* no layout to scroll (a detached element): nothing to do */
      }
    }

    // `autofocus` IS NOT TOUCHED HERE: stripping the attribute would not work on
    // its own — the browser queues the candidate when the element is inserted,
    // so removing the attribute afterwards does not dequeue it — the blur
    // above already carries that case, and for a card thumbnail the
    // attribute does not apply at all (`sandbox` sets the sandboxed automatic
    // features flag, which has no re-enabling token — THUMB_SEAL). What is left
    // is one focus flicker in a pane preview before the bounce lands, against
    // an observer running over every mutation of every previewed document.
    //
    // Suppress programmatic focus until the reader touches the page. Patched on
    // the prototype rather than per element because the point is to cover code
    // that has not been written yet; restored — not left wrapped — on the first
    // gesture, so nothing keeps paying for this once it stops applying.
    var realFocus = HTMLElement.prototype.focus;
    HTMLElement.prototype.focus = function () {
      /* embedded in the preview pane, and the reader hasn't asked: ignore */
    };
    var released = false;
    var release = function () {
      if (released) return;
      released = true;
      HTMLElement.prototype.focus = realFocus;
      // Restored with the rest of it: after a deliberate gesture the page owns
      // itself, and a reader who has clicked into a preview is entitled to have
      // `select()` select and `scrollIntoView` scroll exactly as written —
      // including out into the pane, which is now their scroll to ask for.
      Element.prototype.scrollIntoView = realScrollIntoView;
      for (var ri = 0; ri < realSelects.length; ri++) {
        realSelects[ri][0].prototype.select = realSelects[ri][1];
      }
      // Every part of the suppression lifts at once, this one included — a
      // focusin bounce left installed would make the page permanently
      // unfocusable for the reader who just clicked into it.
      document.removeEventListener("focusin", bounceFocus, true);
      document.removeEventListener("pointerdown", release, true);
    };
    // POINTER only, and deliberately not keydown: a key reaching an embedded
    // preview means focus LEAKED into it, not that the reader aimed at it, and
    // lifting the suppression there let the page take the keyboard for good on
    // that very keystroke.
    document.addEventListener("pointerdown", release, true);
  }

  startNoFocus();

  // Climb to the topmost same-origin ancestor (D46). Reading .location.href on
  // a cross-origin window throws, so a try/catch marks the boundary.
  function findTarget() {
    let t = window;
    // A THUMBNAIL DOES NOT CLIMB. Params reaching the ancestor URL is the point
    // of D46 for a pane preview — the reader's state belongs in the address bar
    // — and it is a leak for a card: `fused.params.set` in an app that scrubs a
    // slider on boot was rewriting the /apps URL from inside a picture, one
    // `history.replaceState` on the shell per card. Its own window instead, so
    // the page's own reads still answer (`standalone` below) and nothing outside
    // the frame moves. Only replaceState can be reached from in here anyway: the
    // push path needs a gesture, and a thumbnail's pointer shield means it never
    // sees one — so this cannot add joint history entries and break Back either.
    if (IS_THUMBNAIL) return t;
    try {
      while (t.parent && t.parent !== t) {
        // Probe: throws if t.parent is cross-origin — stop at the last
        // same-origin ancestor. Probe first so cross-origin catch semantics are
        // unchanged, then honor a param boundary (tab shell, TM-3): stop below
        // it so the page targets its own pane's URL, not the shared tab URL.
        void t.parent.location.href;
        if (t.parent._fusedParamBoundary) break;
        t = t.parent;
      }
    } catch (e) {
      /* hit a cross-origin ancestor; t is the topmost same-origin one */
    }
    return t;
  }

  const target = findTarget();
  const standalone = target === window;

  // Tell every same-origin ancestor that this page just changed the filesystem.
  //
  // WHY THE SHELL CANNOT SEE IT OTHERWISE. writeFile/uploadFile/mkdir below, and
  // any file a runPython script writes, are fetches issued from INSIDE this
  // frame. The frame is its own JS realm with its own copy of the shell's api
  // module, so nothing the shell caches about a directory hears about them — and
  // the shell's directory watcher only ever watches the ONE folder a mounted
  // listing is showing, of which there is none at all in a template view of a
  // file. Its listing prefetch cache would then answer a navigation made seconds
  // later with the pre-write contents of the folder.
  //
  // A global on the ancestor, not a postMessage: same-origin iframe model
  // (D3/D4), which is how params already reach the ancestor URL (D46).
  // Deliberately NOT on `fused` and underscore-prefixed: it is plumbing between this script and the shell that ships with it,
  // not a documented contract a template may rely on.
  //
  // The WHOLE chain is walked, not just findTarget()'s result: that climb stops
  // below a param boundary (a layout shell), and every shell in the chain has its
  // own realm and so its own cache to invalidate. A window with no hook is simply
  // not a shell (a standalone /render page, the hosted stub).
  function noteFsChanged() {
    let t = window;
    try {
      for (;;) {
        if (typeof t._fusedFsChanged === "function") t._fusedFsChanged();
        if (!t.parent || t.parent === t) break;
        void t.parent.location.href; // throws when cross-origin — chain ends
        t = t.parent;
      }
    } catch (e) {
      /* hit a cross-origin ancestor; the same-origin chain is done */
    }
  }

  // Same-origin ancestors ABOVE the target, nearest first (non-empty only when
  // a param boundary stopped the climb). Their top-level queries hold
  // hand-typed global params (D72): read-only from here — set() never touches
  // them. Computed per read: an ancestor's URL changes over time.
  // An OPAQUE window ends the climb, unread (`_fusedParamOpaque`, a workspace
  // host, D1514): its URL mirrors whichever of its tabs is active, so its
  // params belong to some other page, never globals for this one.
  function ancestorWindows() {
    const out = [];
    let t = target;
    try {
      while (t.parent && t.parent !== t) {
        void t.parent.location.href; // throws when cross-origin
        if (t.parent._fusedParamOpaque) break;
        t = t.parent;
        out.push(t);
      }
    } catch (e) {
      /* hit a cross-origin ancestor — chain ends */
    }
    return out;
  }

  function isReserved(key) {
    if (key.startsWith("_")) return true;
    if (standalone && key === "path") return true;
    return false;
  }

  // In layout mode the target URL carries the reserved `_layout` param, which
  // is parenthesized and may contain LITERAL `&` (D51 — see the shell's
  // layout-codec.js, whose balanced-paren scan this duplicates: the runtime is
  // injected standalone and imports nothing). Raw URLSearchParams would split
  // inside the parens and leak layout fragments as visible params, so every
  // read/write splits the search string first: `layoutSpan` is the raw
  // `_layout=(...)` span (preserved byte-for-byte, reinserted last on write —
  // never decoded here; only the layout shells parse it), `rest` is the
  // remainder. Literal parens in the span are structural and balanced by
  // construction (codec-escaped otherwise); an unbalanced span (truncated URL)
  // runs to end-of-string so it still can't pollute `rest`.
  function splitSearch(search) {
    const s = (search || "").replace(/^\?/, "");
    const m = /(^|&)_layout=\(/.exec(s);
    if (!m) return { layoutSpan: null, rest: s };
    const start = m.index + m[1].length;
    let i = start + "_layout=(".length;
    let depth = 1;
    while (i < s.length && depth > 0) {
      if (s[i] === "(") depth++;
      else if (s[i] === ")") depth--;
      i++;
    }
    return {
      layoutSpan: s.slice(start, i),
      rest: (s.slice(0, m.index) + s.slice(i)).replace(/^&|&$/g, ""),
    };
  }

  // ---- coalesced history writes (D99) ---------------------------------------
  // WebKit (Safari, and the WKWebView the menu-bar popover uses, §25) hard-
  // limits history.replaceState/pushState to 100 calls per 30 s — past that it
  // THROWS SecurityError, which would kill the caller mid-scrub. Chrome has no
  // such limit, so this only ever bit inside the popover. Params therefore
  // take effect immediately through a pending-search overlay (targetSearch()),
  // while the actual history write is rate-limited to one per
  // HISTORY_MIN_INTERVAL_MS with a trailing flush — a scrub burst costs ~75
  // writes/30 s, safely under the cap, and the URL still lands on the final
  // value.
  const HISTORY_MIN_INTERVAL_MS = 400;
  // What this runtime has written but not yet landed in history, as a KEY→VALUE
  // delta — never a formed URL.
  //
  // A formed URL is a snapshot of somewhere the browser was up to 400 ms ago,
  // and the location can move underneath it in that window: the shell navigates
  // (a breadcrumb click tears this iframe down and `pagehide` flushes), the user
  // presses Back, or another writer — the shell's own `sel`/`_mode`
  // replaceState — edits the very entry we are about to write. Replaying a
  // captured URL then does not "land late", it OVERWRITES: it moves a fresh
  // entry's path back to the old view, resurrects the params the traversal just
  // dropped, and silently reverts every key someone else changed meanwhile.
  //
  // So the flush is a MERGE, not a replay. Only the keys `set()` actually
  // touched are remembered; the URL is recomputed at flush time from the LIVE
  // `target.location.search` (with the `_layout` span preserved, D51), so
  // everything the runtime did not touch survives by construction. The pending
  // VALUE is real user intent and is kept; only the stale surroundings are
  // dropped. The one thing that does invalidate the intent is a history
  // TRAVERSAL (see onPopState): the entry the write was meant for is no longer
  // the one we are standing on, and the user asked for the old state instead.
  let pendingDelta = null; // Map<key, value> | null
  // The pathname the pending delta was aimed at. A merge fixes the case where
  // the SEARCH moved underneath us, but not the case where the whole PAGE did:
  // if the shell navigated (breadcrumb click, tab open, a link) the current
  // entry is a different view, and folding `zz=8` into it does not land late,
  // it INVENTS a param on a page that never had one — visible in the address
  // bar, bookmarkable, and carried by every subsequent write. So a pending
  // write whose pathname no longer matches is dropped, exactly as a traversal
  // drops it: the entry it was meant for is gone.
  let pendingPath = null;
  let historyTimer = null;
  let lastHistoryWrite = 0;

  // True when the queued write no longer belongs to the entry we are standing
  // on. Read by BOTH the overlay and the flush so the two never disagree.
  function pendingIsStale() {
    return pendingPath !== null && pendingPath !== target.location.pathname;
  }

  // The live target search with the pending delta applied — what
  // target.location.search WILL be once the flush lands. Computed per read (not
  // cached as a string) for exactly the reason above: the base can move.
  function applyDelta(search, delta) {
    if (!delta || delta.size === 0) return search;
    const { layoutSpan, rest } = splitSearch(search);
    const params = new URLSearchParams(rest);
    // `null` is the delta's spelling for "this key is gone" — see set(). It has
    // to travel THROUGH the pending map rather than being applied eagerly,
    // because a queued removal and a queued write are the same kind of thing to
    // everything downstream (the overlay, the flush, the staleness check) and
    // the one that arrives last must win.
    for (const [key, value] of delta) {
      if (value === null) params.delete(key);
      else params.set(key, value);
    }
    // Rebuild with the raw `_layout=(...)` span untouched and LAST (D51): the
    // layout stays readable (no URLSearchParams.toString() percent-soup) and
    // the global/local boundary stays visually stable.
    let out = params.toString();
    if (layoutSpan) out += (out ? "&" : "") + layoutSpan;
    return out ? "?" + out : "";
  }

  function targetSearch() {
    if (pendingIsStale()) return target.location.search;
    return applyDelta(target.location.search, pendingDelta);
  }

  // Drop a pending coalesced write without landing it. Used when a history
  // traversal makes the write's target entry the wrong one.
  function cancelPending() {
    pendingDelta = null;
    pendingPath = null;
    if (historyTimer !== null) {
      try {
        clearTimeout(historyTimer);
      } catch (e) {
        /* timer already gone */
      }
      historyTimer = null;
    }
  }

  function flushHistory() {
    historyTimer = null;
    if (pendingDelta === null) return;
    const delta = pendingDelta;
    const stale = pendingIsStale();
    pendingDelta = null;
    pendingPath = null;
    if (stale) return; // the page moved on; this write has no entry to land on
    const search = applyDelta(target.location.search, delta);
    if (search === target.location.search) return; // the URL already means this
    const url = target.location.pathname + search;
    lastHistoryWrite = Date.now();
    try {
      target.history.replaceState(target.history.state, "", url);
    } catch (e) {
      // WebKit throttle hit anyway (e.g. another writer burned the budget).
      // The overlay already served readers; losing one URL write is benign.
      console.warn("[fused] history write throttled:", e);
    }
  }

  function currentParams() {
    return new URLSearchParams(splitSearch(targetSearch()).rest);
  }

  // ---- user-gesture gate for the once-per-visit push (D268) -----------------
  // The first-change-push below may only be spent on a write the USER caused.
  // A page that seeds a param during initialization (computing a default and
  // writing it into the URL from its boot path) is describing the state it
  // ALREADY loaded in — that is not a navigation step anyone took, so it must
  // not cost a history entry, and re-seeding it after a Back must never push
  // again. Without this gate a seeding view is a Back trap: entry A (pristine)
  // → boot seeds the param → push entry B → user presses Back → lands on A →
  // the view remounts → boot seeds again → push B again, truncating the
  // forward branch. Back could never leave the view.
  //
  // Detection is our OWN capture-phase listeners, not navigator.userActivation:
  // WKWebView is a supported host (§25) and cross-frame activation semantics
  // are subtle, while a sticky flag set by a real pointerdown/keydown is the
  // same answer everywhere. Capture phase so a template that stops propagation
  // on its own controls still counts as a gesture; sticky because the point is
  // "this document has been interacted with at all", not "within N ms".
  let sawGesture = false;
  function markGesture() {
    sawGesture = true;
  }
  // The runtime's own document, plus the target's when the target is an
  // ancestor shell (a click landing in the shell's chrome is still the user).
  const gestureDocs = [document];
  try {
    if (target !== window && target.document && target.document !== document) {
      gestureDocs.push(target.document);
    }
  } catch (e) {
    /* ancestor became unreachable — our own document is enough */
  }
  for (const doc of gestureDocs) {
    try {
      doc.addEventListener("pointerdown", markGesture, true);
      doc.addEventListener("keydown", markGesture, true);
    } catch (e) {
      /* document gone; the gate just stays closed for this frame */
    }
  }

  const listeners = new Set();

  // Only the visible (non-reserved) params matter to onChange; snapshotting
  // that lets notifyIfChanged() skip no-op fires and notification loops (D46).
  let lastSnapshot = null;

  function fire(snapshot) {
    for (const cb of listeners) {
      try {
        cb(snapshot);
      } catch (e) {
        console.error("[fused] params.onChange listener threw:", e);
      }
    }
  }

  // Fire onChange only when the visible param snapshot actually changed. This
  // is the single notification channel — set() and any ancestor URL change
  // both route through the fused:urlchange event, and the diff guard kills the
  // duplicate a self-set would otherwise produce.
  function notifyIfChanged() {
    const snapshot = getAll();
    const serialized = JSON.stringify(snapshot);
    if (serialized === lastSnapshot) return;
    lastSnapshot = serialized;
    fire(snapshot);
  }

  function get(key) {
    if (key === "_file") {
      // _file normally rides on this frame's own URL (set by the shell on the
      // iframe src). Fall back to the shell URL for manually-opened views like
      // /view/<template>.html?_file=<target>.
      const own = new URLSearchParams(window.location.search);
      if (own.has("_file")) return own.get("_file");
      const outer = currentParams();
      return outer.has("_file") ? outer.get("_file") : undefined;
    }
    if (isReserved(key)) return undefined;
    const params = currentParams();
    if (params.has(key)) return params.get(key);
    // Hand-typed global fallback (D72): nearest ancestor above the boundary
    // that carries the key wins.
    for (const win of ancestorWindows()) {
      const p = new URLSearchParams(splitSearch(win.location.search).rest);
      if (p.has(key)) return p.get(key);
    }
    return undefined;
  }

  function getAll() {
    const result = {};
    // Farthest ancestor first, then nearer, then the target's own params —
    // later writes overwrite, so pane-local wins over hand-typed globals (D72).
    const chain = ancestorWindows().reverse();
    chain.push(target);
    for (const win of chain) {
      const search = win === target ? targetSearch() : win.location.search;
      const params = new URLSearchParams(splitSearch(search).rest);
      for (const [key, value] of params) {
        if (isReserved(key)) continue;
        result[key] = value;
      }
    }
    const file = get("_file");
    if (file !== undefined) result._file = file;
    return result;
  }

  // set(key, value, opts?) — opts is two independent knobs, and they compose:
  //
  //   { history: "replace" }  Never spend the visit's push on this write, and
  //     leave the entry PRISTINE (`fusedParamEntry` unset) so the user's first
  //     real change still gets its one entry. Two callers need it and neither
  //     can be served by a value guard, because both genuinely change the URL:
  //       * STAMPING A TRUE DEFAULT. A value the user could have chosen and
  //         that the URL is the record of (`mode`, `sheet`, `offset`, `sort`,
  //         `panel`, …) belongs IN the URL even at its default, so the address
  //         bar shows the whole state and a copied link carries it — but the
  //         stamp is a description of the state the page already loaded in, not
  //         a step anyone took, so it must cost nothing.
  //       * A LOAD-TIME WRITE BEHIND AN `await`. The gesture gate (D268) is
  //         read when the write LANDS, not when boot started, so a click during
  //         a Python round trip opens it before the seed arrives and the seed
  //         takes a real pushState. Asking for a replace at the call site is
  //         the only thing that can see the difference.
  //
  //   { default: d }  An ABSENT param MEANS d, so writing d over an absence
  //     moves nothing and is dropped. set() can only short-circuit on a
  //     byte-identical search string; which absence means which default is
  //     per-key knowledge only the caller has (absent `mode` is `edit`, absent
  //     `offset` is page 0, absent anything-else is often ""). Without this the
  //     comparison is re-implemented per template — there were four private
  //     copies of `clearParam` and ~10 of `setParam` before it existed.
  //
  // Composed, `{ history: "replace", default: d }` is the load-time write that
  // may or may not change anything: drop it when the URL already means the
  // value, and when it does change something, change it without an entry.
  //
  // A `null` VALUE is the third thing, and it is not one of those knobs: it
  // REMOVES the key. `set(k, "")` cannot express this — it writes `k=`, which
  // is a URL that says the param is present and empty, and for the keys that
  // spell "none" as an absence (`msg`, `session_id`, `run` — identifiers and
  // in-flight bookkeeping, none of them a value anyone chose) that is a dangling
  // fragment on every link the reader copies. `{default: ""}` does not reach it
  // either: it can only DROP a write that would have changed nothing, so it
  // covers the already-absent case and leaves the present one writing `k=`.
  //
  // Deliberately a null value rather than a fourth option or a `remove()` of its
  // own: removal is a WRITE of the same key that has to coalesce, queue and
  // survive a traversal exactly like every other write (see applyDelta), and
  // every path that already does that work takes a key and a value. It is also
  // free of any existing caller — a non-string value threw until now.
  function set(key, value, options) {
    if (isReserved(key)) {
      throw new Error(`fused.params.set: '${key}' is a reserved param name and cannot be set`);
    }
    const removing = value === null;
    if (!removing && typeof value !== "string") {
      throw new Error(
        `fused.params.set: value for '${key}' must be a string or null, got ${typeof value}`
      );
    }
    const opts = options || {};
    // Reject a misspelled knob loudly. Silently ignoring `{history: "replce"}`
    // would hand back the push it was passed to avoid — a history bug that
    // shows up as a dead Back press three templates away from the typo.
    if (opts.history !== undefined && opts.history !== "replace") {
      throw new Error(
        `fused.params.set: options.history must be "replace", got ${JSON.stringify(opts.history)}`
      );
    }
    if (opts.default !== undefined && typeof opts.default !== "string") {
      throw new Error(
        `fused.params.set: options.default for '${key}' must be a string, got ${typeof opts.default}`
      );
    }
    // Same loudness as the history knob above, for the same reason: `default`
    // says what an ABSENCE means, and a removal is how you produce one — asking
    // for both is a caller who thinks one of the two does something it does not,
    // and the silent version of that is a param that quietly stays behind.
    if (removing && opts.default !== undefined) {
      throw new Error(
        `fused.params.set: options.default is meaningless when removing '${key}'`
      );
    }
    // `get()` rather than a raw params lookup, so a hand-typed global (D72)
    // counts as present: an ancestor that carries the key is the effective
    // value, and writing our own copy over it is a real change.
    const meansDefault =
      opts.default !== undefined && value === opts.default && get(key) === undefined;
    const newSearch = applyDelta(targetSearch(), new Map([[key, value]]));
    const newUrl = target.location.pathname + newSearch;
    // First-change-push: the first USER-CAUSED param write on a pristine
    // history entry pushes a new entry (preserving the as-loaded state for
    // Back), every later write replaces on top of it — so param churn costs at
    // most one entry per visit. "Pristine" is tracked via a flag on
    // history.state, not a JS variable: the flag travels with the entry, so
    // after Back to the pristine entry the next user-caused write correctly
    // pushes again (truncating the old forward branch), and it survives
    // reloads. Existing state (e.g. the tab shell's fusedActiveTab) is merged,
    // not clobbered.
    //
    // A write made before any gesture in this document (D268) takes the
    // coalesced replace path instead AND leaves the entry pristine: a param
    // the page computed for itself at load IS the as-loaded state, so it is
    // folded into the entry the user is standing on rather than costing one —
    // and the entry stays unflagged, so the user's first REAL interaction
    // still gets its one entry, with Back restoring the seeded default.
    const prevState = target.history.state;
    // Two ways a write is a no-op: the URL already says this byte-for-byte, or
    // (opts.default) it already MEANS this by saying nothing.
    const unchanged = meansDefault || newSearch === targetSearch();
    if (unchanged) {
      // Nothing to write; fall through to the notification below.
    } else if (opts.history === "replace" || !sawGesture || (prevState && prevState.fusedParamEntry)) {
      // Replace-on-top writes, pre-gesture seeds and explicit
      // `{history:"replace"}` stamps are the scrub-hot path:
      // coalesce them (D99). replaceState keeps history.state as-is, so a
      // pre-gesture seed leaves the entry pristine for the real first change.
      // Readers see the new value immediately via the overlay; the history
      // write happens now if the budget allows, else on the trailing timer.
      // Only the KEY is queued — the URL is recomputed from the live location
      // at flush time (see pendingDelta).
      if (pendingDelta === null || pendingIsStale()) {
        pendingDelta = new Map();
        pendingPath = target.location.pathname;
      }
      pendingDelta.set(key, value);
      if (!historyTimer) {
        const wait = Math.max(
          0,
          HISTORY_MIN_INTERVAL_MS - (Date.now() - lastHistoryWrite)
        );
        if (wait === 0) flushHistory();
        else historyTimer = setTimeout(flushHistory, wait);
      }
    } else {
      // The once-per-visit push: immediate, so Back gets its entry even if
      // the page dies within the debounce window.
      const nextState = Object.assign({}, prevState, { fusedParamEntry: true });
      // The push lands the whole state including anything queued, so the queue
      // is spent, not abandoned.
      cancelPending();
      lastHistoryWrite = Date.now();
      try {
        target.history.pushState(nextState, "", newUrl);
      } catch (e) {
        console.warn("[fused] history write throttled:", e);
      }
    }
    // Notify via the event path only (no direct notify(), D46). When the shell
    // wrapper exists it also fires fused:urlchange on the history write — the
    // snapshot diff in notifyIfChanged() makes the duplicate harmless; this
    // explicit dispatch covers standalone /render pages that have no wrapper.
    target.dispatchEvent(new Event("fused:urlchange"));
  }

  function onChange(cb) {
    listeners.add(cb);
    return () => listeners.delete(cb);
  }

  // Baseline the snapshot at load so the first no-op fused:urlchange doesn't
  // fire, while a real set() (which changes a param) still does.
  lastSnapshot = JSON.stringify(getAll());

  // Single notification channel: any change to the target window's URL — our
  // own set() or the shell's own history writes — arrives as fused:urlchange
  // (D46/LM-8). Ancestor shells above a boundary are watched too, so an edit
  // to a hand-typed global (D72) also notifies; the snapshot diff guard makes
  // the layout shell's frequent `_layout` re-syncs no-ops here.
  // Target and ancestor shells outlive this document (they survive pane
  // reloads/navigation), so detach on pagehide — otherwise every reload
  // stacks another stale notifyIfChanged on the shared shell windows.
  const hookedWindows = [target, ...ancestorWindows()];
  for (const win of hookedWindows) {
    win.addEventListener("fused:urlchange", notifyIfChanged);
  }

  // ---- history traversal is the OTHER way params change (PR-4) --------------
  // `fused:urlchange` covers writes — ours and the shell's wrapped
  // push/replaceState. It cannot cover Back/Forward: a traversal writes
  // nothing, it fires `popstate`. In the browser shell that was masked because
  // App's nav epoch remounts the view wholesale, so the page re-read its params
  // on a fresh document; on a standalone /render page, the hosted stub and the
  // WKWebView popover — the hosts D99/PR-4 exist for — nothing remounts, so the
  // URL and `params.getAll()` were correct while onChange never fired and the
  // template's UI stayed stale forever.
  //
  // Order matters: the pending write is cancelled BEFORE notifying, so a
  // listener reading getAll() sees settled state rather than the value the user
  // just navigated away from. Cancelling is the right answer and dropping the
  // value is not a loss of intent: a traversal is a LATER and stronger user
  // action than the param write it interrupts, and the write was aimed at the
  // entry we just left. Without this, a Back inside the 400 ms window inverts
  // history — the flush lands the abandoned value on the entry just traversed
  // TO, so Back appears to do nothing, Forward moves backwards, and the
  // pristine as-loaded entry is destroyed with no way to get it back.
  //
  // Listened for on this window AND the target/ancestor chain: which window a
  // traversal fires `popstate` in depends on which browsing context's entry
  // moved, and any of them moving invalidates a write aimed at the old one.
  function onPopState() {
    cancelPending();
    notifyIfChanged();
  }
  const popstateWindows = [window];
  for (const win of hookedWindows) {
    if (popstateWindows.indexOf(win) === -1) popstateWindows.push(win);
  }
  for (const win of popstateWindows) {
    win.addEventListener("popstate", onPopState);
  }

  window.addEventListener("pagehide", () => {
    // A pending coalesced write (D99) must not die with this document — the
    // URL is the bookmarkable truth.
    flushHistory();
    // Likewise a queued supersession report: without it the abandoned calls a
    // closing page had in flight get recorded as ordinary successes.
    flushSuperseded();
    for (const win of hookedWindows) {
      try {
        win.removeEventListener("fused:urlchange", notifyIfChanged);
      } catch (e) {
        /* window already gone */
      }
    }
    for (const win of popstateWindows) {
      try {
        win.removeEventListener("popstate", onPopState);
      } catch (e) {
        /* window already gone */
      }
    }
  });

  // ---- stale-request cancellation (RH-9 / D114) -----------------------------
  // Every runPython call belongs to a "latest-wins channel". By DEFAULT the
  // channel is the .py path, so firing a new call for a file ABORTS the prior
  // in-flight call for that same file — the slider primitive, on by default:
  // scrubbing through values leaves only the last one's request alive (each
  // superseded fetch is cancelled, freeing the browser connection and letting
  // the server drop the now-irrelevant subprocess when it sees the closed
  // socket). Callers that genuinely need several concurrent calls to the SAME
  // file — polling loops, per-tile fetches, writes that must finish — pass
  // `opts.key: null` to opt OUT (fully concurrent, D113's old default), or a
  // distinct `opts.key` string to group differently. `opts.signal` (a standard
  // AbortSignal) composes — the fetch aborts on whichever fires first.
  //
  // A call SUPERSEDED by a newer same-channel call is stale by definition: its
  // result would only be overwritten, so its promise NEVER settles and the
  // caller's continuation (its await / .then — even inside a try/catch) simply
  // stops, drawing nothing. That keeps a scrub silent for every page shape: no
  // AbortError surfaces through the page's own catch (which would otherwise
  // flash a stale error while the latest value is still computing). An abort
  // from the caller's OWN signal instead rejects with a standard AbortError,
  // which the unhandledrejection handler below treats as benign.
  const inflightByKey = new Map();

  // ---- call-log attribution (docs/CALL_LOG_DESIGN.md §4.3) ------------------
  // The server logs one record per API call a page makes, but the middleware
  // sees only the route — not WHICH page called it. These headers carry that:
  // X-Fused-Page is the page's own absolute path (the `path` query param of
  // this iframe's /render URL), X-Fused-Target the file it is previewing
  // (`_file`, set when this page is a template), X-Fused-Call a per-call id.
  //
  // The paths ride percent-encoded (calls.py decodes them): a header value is
  // ISO-8859-1 only, and fetch() throws rather than sending one that is not.
  //
  // Only this runtime sends them, so the shell's own requests (/api/fs/list,
  // the conditions probe) carry no attribution and are excluded from the app
  // log by construction — no endpoint blocklist to keep in sync. A custom
  // header forces a CORS preflight exactly as X-Fused does; this is not auth
  // (D3/D36 stand), it is attribution.
  function ownQuery(key) {
    try {
      return new URLSearchParams(window.location.search).get(key);
    } catch (e) {
      return null;
    }
  }

  // ---- browser request wait time (Monitor > Network) ----------------------
  // WebKit allows 6 HTTP/1.1 connections per host:port across ALL windows, so
  // a request can sit in the browser's queue where the server never sees it.
  // This document measures its own: per resource-timing entry for a same-origin
  // /api/ URL, queue = requestStart - startTime. Only entries whose response
  // carried `Server-Timing: fr-watch` (the server adds it while a dashboard is
  // open) are collected, and a beacon goes out at most every 10 s while such an
  // entry is under 15 s old, so an idle page pays one cheap observer callback
  // and nothing else. MIRRORS frontend/src/platform/lib/netTiming.ts (this file
  // has no bundler) and fused_render/netlog.py's route rule; the block between
  // the markers is extracted and executed by netTiming-runtime.test.ts.
  // <net-timing>
  var NET_BEACON = "/api/system/net/client";
  var NET_WATCH_MS = 15000;
  var NET_FLUSH_MS = 10000;
  function netNormalizeRoute(path) {
    var bare = String(path).split("?")[0].split("#")[0];
    return bare
      .split("/")
      .map(function (s) {
        return s &&
          (s.length > 40 ||
            /^\d+$/.test(s) ||
            /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(s) ||
            /^[0-9a-fA-F]{8,}$/.test(s))
          ? "{id}"
          : s;
      })
      .join("/");
  }
  function netQueueMs(e) {
    var sent = e.requestStart || e.connectStart || e.fetchStart || e.startTime;
    return Math.max(0, sent - e.startTime);
  }
  function netHasWatch(e) {
    var st = e.serverTiming || [];
    for (var i = 0; i < st.length; i++) if (st[i].name === "fr-watch") return true;
    return false;
  }
  function netCreateCollector(o) {
    var routes = {};
    var count = 0;
    var lastWatch = -Infinity;
    var lastFlush = -Infinity;
    var timer = null;
    function flush() {
      var now = o.now();
      if (now - lastWatch > NET_WATCH_MS) {
        routes = {};
        count = 0;
        return false;
      }
      if (!count || now - lastFlush < NET_FLUSH_MS) return false;
      var body = JSON.stringify({ page: o.page(), routes: routes });
      routes = {};
      count = 0;
      lastFlush = now;
      o.send(body);
      return true;
    }
    function schedule() {
      if (timer !== null) return;
      timer = o.setTimer(function () {
        timer = null;
        flush();
      }, Math.max(0, NET_FLUSH_MS - (o.now() - lastFlush)));
    }
    return {
      flush: flush,
      add: function (e) {
        var u;
        try {
          u = new URL(e.name, o.origin);
        } catch (err) {
          return;
        }
        if (u.origin !== o.origin || u.pathname.indexOf("/api/") !== 0) return;
        if (u.pathname === NET_BEACON || !netHasWatch(e)) return;
        lastWatch = o.now();
        var route = netNormalizeRoute(u.pathname);
        var st = routes[route];
        if (!st) {
          if (count >= 200) return;
          st = routes[route] = { count: 0, sum: 0, max: 0, samples: [] };
          count++;
        }
        var q = Math.round(netQueueMs(e) * 10) / 10;
        st.count++;
        st.sum += q;
        if (q > st.max) st.max = q;
        if (st.samples.length >= 64) st.samples.shift();
        st.samples.push(q);
        schedule();
      },
    };
  }
  // </net-timing>
  (function installNetTiming() {
    if (typeof PerformanceObserver === "undefined" || !navigator.sendBeacon) return;
    try {
      var collector = netCreateCollector({
        page: function () {
          var p = ownQuery("path");
          return p ? encodeURIComponent(p) : encodeURIComponent(window.location.pathname);
        },
        now: function () {
          return performance.now();
        },
        send: function (body) {
          try {
            navigator.sendBeacon(NET_BEACON, body);
          } catch (e) {
            /* a beacon is best effort */
          }
        },
        origin: window.location.origin,
        setTimer: function (fn, ms) {
          return setTimeout(fn, ms);
        },
      });
      new PerformanceObserver(function (list) {
        var es = list.getEntries();
        for (var i = 0; i < es.length; i++) collector.add(es[i]);
      }).observe({ type: "resource", buffered: true });
    } catch (e) {
      /* no resource timing here: no queue stats, nothing else changes */
    }
  })();

  function newCallId() {
    try {
      if (window.crypto && window.crypto.randomUUID) return window.crypto.randomUUID();
    } catch (e) {
      /* fall through to the Math.random id below */
    }
    return "c" + Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
  }

  // Merge the attribution headers into a call's own headers. Callers pass the
  // headers they need (Content-Type, X-Fused) and get those plus attribution.
  function callHeaders(extra, callId) {
    const headers = Object.assign({}, extra || {});
    const page = ownQuery("path");
    if (page) headers["X-Fused-Page"] = encodeURIComponent(page);
    const target = ownQuery("_file");
    if (target) headers["X-Fused-Target"] = encodeURIComponent(target);
    // A caller-supplied id lets the abort path name the call it cancelled
    // (see reportSuperseded); anything else gets a fresh one.
    headers["X-Fused-Call"] = callId || newCallId();
    // Supersessions ride the request that CAUSED them, when there is one — see
    // takePendingSupersedes.
    const abandoned = takePendingSupersedes();
    if (abandoned) headers["X-Fused-Supersedes"] = abandoned;
    return headers;
  }

  // ---- AI requester identity ---------------
  // Every call this runtime makes into the shared model supervisor — text,
  // image, video, speech, transcribe, embed, decide, and the load/unload
  // lifecycle calls — carries WHO is asking, so two pages fighting over one
  // capability's slot can be told apart from one page retrying its own call.
  // This is always the calling page's own identity: a sandboxed page is never
  // the user settling a conflict with their own hands, no matter which of
  // these it calls — only the shell's own ModelsDock row, its notification
  // actions, and the AI Models page's own load/unload buttons (none of which
  // run through this runtime) ever send `X-Fused-Requester: user`. A page with
  // no resolvable path (an inline preview with no `path` query param) sends no
  // header at all, which the server reads as anonymous — not a reason to fail
  // the call.
  //
  // Takes `callHeaders`' own OUTPUT rather than deriving the page itself —
  // `callHeaders` already reads `ownQuery("path")` and percent-encodes it
  // into `X-Fused-Page`, so this reuses that exact encoded string instead of
  // querying `window.location.search` and re-encoding a second time for the
  // same value.
  function aiRequesterHeaders(headers) {
    const page = headers["X-Fused-Page"];
    if (!page) return headers;
    return Object.assign({}, headers, { "X-Fused-Requester": page, "X-Fused-Requester-Label": page });
  }

  // ---- superseded reporting (docs/CALL_LOG_DESIGN.md §6.2, SPEC CL-5) -------
  // The server CANNOT infer that a call was abandoned: aborting the fetch does
  // not raise into the handler, so it runs to completion and gets recorded as an
  // ordinary success — which would make one slider drag look like a dozen real
  // requests and put their durations into the latency percentiles. Only the page
  // knows, so it says so, keyed by the X-Fused-Call id it already sent.
  //
  // The mark has to reach the server BEFORE the superseded call's record is
  // written, because the store is append-only and finish() stamps the outcome in
  // place rather than patching a line after the fact.
  //
  // So it rides the request that caused it. A supersession only ever happens
  // because the page is issuing a NEW call on the same channel, and that request
  // leaves in the same synchronous task as the abort — so `X-Fused-Supersedes`
  // on it reaches the server as early as anything can, with no extra round trip.
  //
  // A separate POST, deferred by setTimeout(0) to batch, would arrive too late:
  // measured in Chromium against a local server, an abort's POST lands ~19 ms
  // after the abort, and any superseded call whose handler finishes inside that
  // window is written as `ok` and counted in the latency percentiles — the
  // exact failure CL-5 exists to prevent. In-process helpers (D72) routinely
  // finish that fast, so a template re-querying per keystroke hits it often.
  // The header closes the gap for every supersession that has a causing
  // request, which is all of them.
  //
  // The POST survives as the unload backstop: pagehide has ids with no request
  // left to carry them.
  const supersededIds = [];
  let supersededQueued = false;

  function reportSuperseded(callId) {
    if (!callId || !ownQuery("path")) return;
    supersededIds.push(callId);
    if (supersededQueued) return;
    supersededQueued = true;
    // Backstop only — the header normally drains this first (see
    // takePendingSupersedes), leaving the flush a no-op.
    setTimeout(flushSuperseded, 0);
  }

  // Hand the pending ids to the outgoing request, and take them out of the
  // queue so the backstop POST does not re-send what the server already has.
  // Re-sending is not harmless: `finish()` CONSUMES a mark, so a duplicate
  // arriving after the record was written would sit in the server's map until
  // its TTL instead of matching anything.
  function takePendingSupersedes() {
    if (!supersededIds.length) return "";
    return supersededIds.splice(0, supersededIds.length).join(",");
  }

  function flushSuperseded() {
    supersededQueued = false;
    const ids = supersededIds.splice(0, supersededIds.length);
    if (!ids.length) return;
    try {
      // keepalive, NOT navigator.sendBeacon: a beacon cannot set the X-Fused
      // header this endpoint requires, so it would simply 403. keepalive gives
      // the same survives-unload property with headers intact.
      fetch("/api/calls/event", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Fused": "1" },
        body: JSON.stringify({ kind: "superseded", call_ids: ids }),
        keepalive: true,
      }).catch(() => {});
    } catch (e) {
      /* reporting is best-effort; never let it break a run */
    }
  }

  // ---- git snapshot reads (`_snapshot`) -------------------------------------
  //
  // A frame whose OWN url carries `_snapshot=<sha>` sits inside an app folder
  // materialised at that commit (`/api/git/snapshot`, `git archive` to
  // ~/.fused-render/app-versions/<key>/<sha>/). Rather than routing reads
  // through a special endpoint (the deleted `_rev` design's `/api/git/show`),
  // every read helper below REWRITES a path at or under the live app folder to
  // the same relative path under the EXTRACTED tree, so the plain, ordinary
  // filesystem read that follows is reading a real file that happens to be a
  // past commit's — which is what makes `runPython` no exception any more
  // (the removed KNOWN GAP: a `.py` reader now opens the commit's own file,
  // because its path argument was rewritten before the request left this
  // script). The server backstops writes unconditionally regardless of any
  // of this (`fs_stat.py::_is_under_snapshot_root` refuses a mutation under
  // ~/.fused-render/app-versions/ no matter how it got there); the
  // client-side refusal below (`snapshotWritable`/`snapshotRefusal`) exists
  // only to give a friendlier, sha-naming message instead of a bare
  // `readonly`.
  //
  // RESOLVED SYNCHRONOUSLY in the common case: this frame's own src carries
  // `_snapshot_dir`/`_snapshot_app` alongside `_snapshot` — the exact answer
  // Preview.tsx already got from `/api/git/snapshot` while building this
  // frame's src in the first place, handed straight down rather than
  // re-fetched. A `fetch`-based FALLBACK still exists for a frame whose src
  // did not carry those two params (a manually-typed url, an embedding
  // context outside Preview.tsx); see `snapshotReady`'s own comment.
  //
  // Declared up HERE, beside the other ancestor-hop plumbing and above the
  // install loader, rather than next to the helpers it serves: the loader
  // block down there is lifted verbatim into a node harness by
  // tests/test_server_env_install.py, and a module-level read of `ownQuery`
  // inside that slice is a ReferenceError under node (the same trap
  // noteFsChanged fell into — see that file's prelude comment). The git
  // sidebar puts a page into this state by telling the shell which commit was
  // clicked (window._fusedSelectSnapshot); the shell writes `_snapshot=<sha>`
  // onto its own URL and forwards it onto every frame's src (Preview.tsx).
  // Reading it HERE is what makes the whole feature cost templates zero
  // lines: a template still calls fused.readFile(fused.params.get("_file")),
  // and which bytes that means is decided by the frame's url.
  //
  // Read once, not per call: `_snapshot` rides the frame's own URL, and a
  // change to that url is a navigation — a new document with a fresh copy of
  // this script.
  //
  // Hex only, and validated here as well as server-side: the value goes into a
  // query string this script builds, and a junk `_snapshot` must read as "no
  // snapshot" rather than produce a broken read on every file the page
  // touches.
  const snapshotSha = (function () {
    const raw = ownQuery("_snapshot");
    return raw && /^[0-9a-fA-F]{4,64}$/.test(raw) ? raw : null;
  })();

  // Resolved SYNCHRONOUSLY, in the common case, off two more params this
  // frame's OWN src carries alongside `_snapshot` — `_snapshot_dir` and
  // `_snapshot_app`, the exact `dir`/`app_dir` a `/api/git/snapshot` call
  // already produced. Preview.tsx resolves that call itself (to build the
  // frame's src in the first place — it needs `dir` for the `_render`
  // sentinel's own `path`, see below) and hands the answer down instead of
  // making this frame re-resolve it over the network: there is then no
  // fetch, hence no window in which `readFile`/`stat`/`runPython`/`rawUrl`
  // can run before a resolve lands (code review finding B1 — the previous
  // shape started this same fetch here, eagerly, and hoped it usually beat a
  // template's synchronous boot-time `readFile`; it did not always, and a
  // template has no way to await it).
  //
  // Trusting these two params costs nothing security-wise: every read helper
  // below (`readFile`, `rawUrl`, `stat`, `runPython`) already accepts ANY
  // absolute path a page's own script hands it — that is the whole premise
  // of this local, single-user tool. `_snapshot_dir`/`_snapshot_app` only
  // decide which of two absolute paths a given read is redirected to; they
  // grant no capability a page did not already have.
  const querySnapshotDir = ownQuery("_snapshot_dir");
  const querySnapshotApp = ownQuery("_snapshot_app");
  const _isAbsPath = (p) => typeof p === "string" && p.length > 0 && p[0] === "/";

  let resolvedSnapshot = (snapshotSha !== null &&
                           _isAbsPath(querySnapshotDir) && _isAbsPath(querySnapshotApp))
    ? { sha: snapshotSha, dir: querySnapshotDir, app_dir: querySnapshotApp }
    : null;

  // FALLBACK ONLY: reached when `_snapshot` rides this frame's src with no
  // precomputed `_snapshot_dir`/`_snapshot_app` — a manually-typed url, or an
  // embedding context that does not go through Preview.tsx. Resolves the
  // same `/api/git/snapshot` call itself, same as the previous design, but
  // every caller below now CHAINS off this promise (`snapshotReady`) rather
  // than reading `resolvedSnapshot` synchronously, so even this fallback path
  // can no longer race a template's boot-time read.
  //
  // `snapshotAnchor` records the path this fallback resolve is climbing from
  // (`_file`/`path`), for as long as the resolve is unsettled or has settled
  // to nothing — the ONLY thing `snapshotWritable` (below) has to reason
  // about a write's plausibility with before `resolvedSnapshot` exists. Left
  // `null` once a resolve actually lands (`resolvedSnapshot` speaks for
  // itself then) or never had an anchor to begin with.
  let snapshotAnchor = null;
  // Bounded so this promise ALWAYS settles. Previously an unbounded `fetch`
  // with no timeout: the server's own `git archive` can legitimately run for
  // the length of ITS OWN `TIMEOUT_S` (20s) on a cold, large app, and a
  // request that genuinely never answers (a dropped connection, a server
  // wedged mid-restart) would never even REJECT — every read helper below
  // chains off this exact promise, so a stuck fetch here hung
  // `readFile`/`stat`/`runPython` forever for this frame, not just for 20
  // seconds (finding, round 2 review). `SNAPSHOT_FALLBACK_TIMEOUT_MS` sits
  // comfortably past the server's own budget so an in-progress extraction is
  // never aborted out from under itself for no reason; past it, this frame
  // simply falls back to live the same way any other failed resolve does.
  const SNAPSHOT_FALLBACK_TIMEOUT_MS = 25000;
  const snapshotReady = (function () {
    if (resolvedSnapshot !== null) return Promise.resolve(resolvedSnapshot);
    if (snapshotSha === null) return Promise.resolve(null);
    // The anchor this frame resolves the enclosing app folder from: the
    // target file when this page is previewing one (`_file`, set on content
    // templates), else this page's own location (`path` — an app rendering
    // itself under a snapshot, with no wrapping template in between).
    const anchor = ownQuery("_file") || ownQuery("path");
    if (!anchor) return Promise.resolve(null);
    snapshotAnchor = anchor;
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), SNAPSHOT_FALLBACK_TIMEOUT_MS);
    return fetch("/api/git/snapshot?path=" + encodeURIComponent(anchor) +
                 "&sha=" + encodeURIComponent(snapshotSha),
                 { headers: callHeaders(), signal: controller.signal })
      .then((res) => res.ok ? res.json() : null)
      .then((data) => {
        if (!data || !data.ok) return null;
        const snap = { sha: snapshotSha, dir: data.dir, app_dir: data.app_dir };
        resolvedSnapshot = snap;
        snapshotAnchor = null;
        return snap;
      })
      .catch(() => null) // includes the timeout's own abort
      .then((snap) => {
        clearTimeout(timeoutId);
        return snap;
      });
  })();

  // The one rewrite rule, applied identically by readFile (through rawUrl),
  // rawUrl, stat and runPython's params: a path at or under the live app
  // folder maps to the same relative path under the extracted tree; anything
  // else — a relative path (resolved against the PAGE's own directory, SPEC
  // RH-1 — the template's own install-tree assets, never the target repo) or
  // an absolute path outside the app folder — is left alone.
  //
  // Safe to call synchronously in the PRIMARY path (resolvedSnapshot is
  // already populated by the time this script's first line runs); a caller
  // in the fallback path that cannot await `snapshotReady` first (`rawUrl`,
  // used synchronously for <img>/<embed> src attributes) keeps the same
  // narrow window the previous design had — now provably rare, since it is
  // reached only when the frame's own src did not carry the precomputed
  // dir/app_dir at all.
  function rewritePath(path) {
    if (!resolvedSnapshot || typeof path !== "string" || path[0] !== "/") return path;
    const appDir = resolvedSnapshot.app_dir;
    if (path === appDir) return resolvedSnapshot.dir;
    if (path.indexOf(appDir + "/") === 0) {
      return resolvedSnapshot.dir + path.slice(appDir.length);
    }
    return path;
  }

  function _dirname(p) {
    const i = p.lastIndexOf("/");
    return i <= 0 ? "/" : p.slice(0, i);
  }

  function snapshotWritable(path) {
    // Finding B2 (reopened at round 2 review): a write must be refused for
    // the length of an UNRESOLVED fallback window — pending, or settled to
    // nothing (no app folder here, a 404, git trouble, the timeout above) —
    // not only before it has been TRIED. The previous shape read a separate
    // `snapshotFallbackPending` flag that the resolve chain reset to `false`
    // unconditionally once the fallback promise SETTLED, including on
    // failure, where `resolvedSnapshot` stays `null` forever; `!(null && …)`
    // is `true`, so every write after that point went through to the LIVE
    // file for the rest of this frame's life while its own URL — and the
    // shell's read-only pill — still claimed `_snapshot=<sha>`, silently, no
    // refusal, nothing surfaced to the caller. Checking `resolvedSnapshot`
    // together with `snapshotSha` collapses "still resolving" and
    // "resolved to nothing" onto the same, permanently-refused answer, with
    // no separate flag to keep in sync.
    if (snapshotSha !== null && !resolvedSnapshot) {
      // Narrowed to paths that could plausibly BE the eventual app folder,
      // not literally every absolute path (finding, round 2): the server's
      // own `_resolve_app_dir` only ever answers with an app folder found by
      // climbing UP from `snapshotAnchor`, so refusing a write anywhere else
      // — a template's own scratch file, an unrelated app's folder — serves
      // no purpose beyond a confusing message. This is a narrower, honest
      // heuristic, not an exact one: it catches the anchor itself, any
      // ancestor of it (every directory the climb could stop at), and a
      // sibling living in the anchor's own immediate directory (the
      // INNERMOST candidate app_dir's own contents) — it does NOT catch a
      // sibling of the anchor sitting under an OUTER ancestor candidate,
      // which would need `snapshotAnchor` resolved to rule in or out and so
      // is refused only once the real answer lands.
      if (!snapshotAnchor || typeof path !== "string" || path[0] !== "/") return true;
      if (path === snapshotAnchor) return false;
      if (snapshotAnchor.indexOf(path + "/") === 0) return false;
      if (_dirname(path) === _dirname(snapshotAnchor)) return false;
      return true;
    }
    // Finding: once resolved, a `_render` frame's OWN `path` is already the
    // extracted file (Preview.tsx rewrites it itself before ever building
    // this frame's src — see that file's own comment on the `_render`
    // sentinel), so it never again matches `resolvedSnapshot.app_dir` here.
    // Without also checking `resolvedSnapshot.dir`, the client-side gate
    // silently stopped applying to exactly the one frame shape (`_render`)
    // that most needs its friendlier, sha-naming message — the server still
    // refuses (`fs_stat.py::_is_under_snapshot_root`), so nothing was ever
    // actually AT RISK, but the user saw a bare `readonly` instead.
    return !(resolvedSnapshot && typeof path === "string" &&
             (path === resolvedSnapshot.app_dir ||
              path.indexOf(resolvedSnapshot.app_dir + "/") === 0 ||
              path === resolvedSnapshot.dir ||
              path.indexOf(resolvedSnapshot.dir + "/") === 0));
  }

  // THE WRITE GATE, AND WHAT IT IS NOT.
  //
  // This is a RUNTIME-LEVEL refusal, giving a friendlier message than the
  // server's own — /api/fs/write and friends refuse a path under
  // ~/.fused-render/app-versions/ unconditionally already
  // (`fs_stat.py::_is_under_snapshot_root`), because the rewrite above sends a
  // write there the same as a read. Checked here too so a template's error
  // handling sees the sha and the word "snapshot" rather than a bare
  // `readonly` with no context.
  function snapshotRefusal(what) {
    // `snapshotSha` (off this frame's own query), not `resolvedSnapshot.sha`:
    // this can fire while `resolvedSnapshot` is still null (the fallback's
    // pending, or permanently-unresolved, window), and `resolvedSnapshot.sha`
    // would throw rather than reject cleanly in exactly that case.
    const err = new Error(
      what + " is not possible here: this pane is showing the app as of commit " +
      (snapshotSha || "").slice(0, 7) + ", which is read-only. Close the " +
      "snapshot to edit the current files.");
    // `readonly` is the type the helpers already reject with for a file the
    // filesystem refuses (see writeFile), and a template's existing
    // `err.type === "readonly"` branch is the right handler for this too.
    err.type = "readonly";
    return Promise.reject(err);
  }

  // Tell every same-origin ancestor which commit the user just selected (or, with
  // null, that the selection is gone). Same shape and the same climbing/try-catch
  // discipline as noteFsChanged above, for the same reasons (D3/D4: a global on
  // the ancestor, not a postMessage) — and underscore-prefixed because
  // it is plumbing between the built-in git template
  // and the shell that ships with it, NOT a documented `fused.*` contract.
  //
  // Deliberately not a param ON THIS FRAME's OWN url — a template cannot write
  // the shell's top-level address bar from inside an iframe, so the hop stays;
  // what it carries changed. It used to be answered with in-memory component
  // state (a sha the content pane held only as long as the same file stayed
  // open); the shell's response is now a URL WRITE — `_snapshot=<sha>` on the
  // shell's own address bar, which is what lets every OTHER frame under it (the
  // file explorer's listing included, not only one content pane) see the same
  // commit.
  function noteSnapshotSelected(sha) {
    const value = typeof sha === "string" && sha ? sha : null;
    let t = window;
    try {
      for (;;) {
        if (typeof t._fusedSnapshotSelected === "function") t._fusedSnapshotSelected(value);
        if (!t.parent || t.parent === t) break;
        void t.parent.location.href; // throws when cross-origin — chain ends
        t = t.parent;
      }
    } catch (e) {
      /* hit a cross-origin ancestor; the same-origin chain is done */
    }
  }

  // Tell the NEAREST same-origin ancestor that owns a Claude sidebar that a
  // prompt is waiting for it, and switch it to Claude. The climbing/try-catch
  // discipline is noteSnapshotSelected's (D3/D4: a global on the ancestor, not a
  // postMessage) — underscore-prefixed for the same reason too, plumbing
  // between the built-in git template and the shell that ships with it, NOT a
  // documented `fused.*` contract — but the DELIVERY is deliberately NOT the
  // same: noteSnapshotSelected calls the hook on EVERY same-origin ancestor that has
  // it, because "which commit is previewed" is idempotent to repeat — two
  // listeners agreeing is harmless. Sending a prompt is not that: each
  // delivery STARTS A REAL AGENT RUN with write access to the repository, so
  // two listeners in one chain would mean one click launches two concurrent,
  // uncoordinated sessions against the same working tree. So this STOPS at the
  // first match, and RETURNS WHATEVER THAT ANCESTOR'S OWN CALLBACK RETURNS —
  // NOT a hardcoded `true` the instant one is found. A callback existing is
  // not the same fact as "claude will actually be shown": the host's own
  // `_fusedClaudeAsk` (Preview.tsx/Listing.tsx) can find claude gate-denied or
  // still pending for this exact file/folder and answer `false` — this
  // function is a transparent conduit for that answer, not a source of its
  // own opinion. The caller (the git template's `askClaudeOnError`) uses the
  // result to tell "delivered, and about to be shown" from "nobody is
  // listening OR nobody can show it right now" — a distinction that whether
  // this export merely EXISTS could never make (it always does — every framed
  // template gets it, whether or not any ancestor is around to act on it, or
  // able to).
  //
  // THE PROMPT ITSELF DOES NOT RIDE THE ANCESTOR'S IFRAME SRC, unlike `_snapshot`.
  // A `_fused_ask` query param baked into the claude iframe's URL, one-shot by
  // construction, has a hole no amount of caching fixes: ANY remount of that
  // iframe for ANY reason — toggling the sidebar away and back, closing and
  // reopening the folder pane, a panel/tab
  // reattaching — rebuilds the src from the same cached value and replays the
  // ask into a brand new conversation. A src is not a message; it is a
  // document's ADDRESS, and an address that is only supposed to be visited
  // once is a contradiction; nothing about "build a URL" can express
  // "and only follow it the first time." So the prompt is handed to the host
  // as plain in-memory state (see `_fusedClaudeAsk` below), and the host's own
  // chat reads it once (apps/explorer/lib/claude-ask.ts) — consumption is a
  // property of WHEN that read happens rather than something a cache has to
  // reconstruct.
  //
  // Deliberately not a param either way: the git view has no chat of its own,
  // only a working tree, so fixing an error it hit means handing the ask to
  // whichever ancestor is showing (or can show) the Claude sidebar — a
  // different iframe entirely, on a different template, with its own
  // transcript and its own file/shell access. `fused.params.set` would write
  // the ancestor's URL, and the address bar is the one place this text must
  // never appear: it is one failed command's error message, not a page's
  // identity, and a bookmark of it would replay a stale error at whoever
  // opened it later.
  function noteAskClaude(text) {
    const value = typeof text === "string" && text ? text : null;
    if (!value) return false;
    let t = window;
    try {
      for (;;) {
        if (typeof t._fusedClaudeAsk === "function") { return !!t._fusedClaudeAsk(value); }
        if (!t.parent || t.parent === t) break;
        void t.parent.location.href; // throws when cross-origin — chain ends
        t = t.parent;
      }
    } catch (e) {
      /* hit a cross-origin ancestor; the same-origin chain is done */
    }
    return false;
  }

  // Tell the NEAREST same-origin ancestor that owns the status-bar terminal
  // drawer to open it, optionally in a given `cwd` and/or typing a `command`
  // into it — `fused.terminal.open`/`.run`'s delivery half. Climbing/try-catch
  // discipline and underscore-prefixed-plumbing-not-`fused`-contract reasoning
  // are noteAskClaude's (D3/D4); the DELIVERY shape is noteAskClaude's too, not
  // noteSnapshotSelected's broadcast-to-everyone one — opening a terminal
  // starts (or types into) a real shell, so exactly one ancestor should act on
  // it, not every shell in a nested-layout chain. Returns whether an ancestor
  // with the hook was found — a page needs that to reject cleanly rather than
  // resolving as if a drawer opened somewhere nobody can see (standalone
  // /render, the hosted stub, or an embedded pane, none of which install the
  // hook — `App.tsx` only mounts `TerminalDrawer` outside `IS_EMBED`).
  function noteOpenTerminal(req) {
    let t = window;
    try {
      for (;;) {
        if (typeof t._fusedOpenTerminal === "function") { t._fusedOpenTerminal(req); return true; }
        if (!t.parent || t.parent === t) break;
        void t.parent.location.href; // throws when cross-origin — chain ends
        t = t.parent;
      }
    } catch (e) {
      /* hit a cross-origin ancestor; the same-origin chain is done */
    }
    return false;
  }

  // Shared by terminalOpen/terminalRun: reject if there's no drawer to hand
  // the request to, otherwise note it and resolve.
  function noteTerminalRequestOrReject(req) {
    if (!noteOpenTerminal(req)) {
      return Promise.reject(new Error(
        "no terminal drawer to open here (standalone page, hosted export, or an embedded pane)"));
    }
    return Promise.resolve();
  }

  // fused.terminal.open({cwd}?) / fused.terminal.run(command, {cwd, execute}?)
  //
  // Open the status-bar terminal drawer, in a given folder and/or with a
  // command already typed in — the explorer's "Open in Terminal" menu item
  // and any page that wants the same are both built on this. `run`'s
  // `execute` defaults to true (the command runs immediately); pass
  // `execute: false` to have it typed at the prompt without the trailing
  // Enter, for a command the page wants the person to read before it runs.
  // Neither call
  // waits for a session to actually exist: `openTerminal()` on the shell side
  // (terminalDockStore.ts) just records the request and opens the drawer;
  // TerminalDrawer's own create-or-reattach effect (already running, or about
  // to) is what turns it into a real pty and types the request in, once a
  // session id exists. So the promise here resolves once the request has been
  // HANDED to a shell that can act on it, not once a shell has actually acted
  // on it — there is no round trip that would let it mean more than that.
  function terminalOpen(opts) {
    opts = opts || {};
    const req = {};
    if (typeof opts.cwd === "string" && opts.cwd) req.cwd = opts.cwd;
    return noteTerminalRequestOrReject(req);
  }

  function terminalRun(command, opts) {
    if (typeof command !== "string" || !command) {
      return Promise.reject(new Error("fused.terminal.run(command, ...): command must be a non-empty string"));
    }
    opts = opts || {};
    const req = { command };
    if (typeof opts.cwd === "string" && opts.cwd) req.cwd = opts.cwd;
    if (typeof opts.execute === "boolean") req.execute = opts.execute;
    return noteTerminalRequestOrReject(req);
  }

  const terminal = { open: terminalOpen, run: terminalRun };

  // ---- the project-venv install loader (SPEC PY-16, PY-18) ------------------
  //
  // Most .py files run on the app's own interpreter and install nothing. A file
  // whose FOLDER declares dependencies the app doesn't ship (geotiff's
  // imagecodecs, pano's py360convert…) needs a one-time download, and /api/run
  // answers `needs_install` rather than blocking past runPython's ~30s budget.
  // Handled HERE, in the shell, so every template gets it without a line of its
  // own code.
  //
  // Shape follows the docs template's typst install (a detached worker writing
  // progress.json, polled) — one pattern in this app, not two.
  const INSTALL_POLL_MS = 500;
  // The first second is polled faster. A fixed 500ms grid is invisible next to a
  // four-minute download but dominates a short one: a ~540ms install lands
  // mid-grid, so it is not noticed until the SECOND poll, turning ~0.5s of work
  // into ~1.5s of blocked page. The window is bounded rather than adaptive because
  // the only installs it can help are the ones that finish inside it, and a long
  // download must not end up polled harder than it was before.
  const INSTALL_POLL_FAST_MS = 100;
  const INSTALL_FAST_POLL_WINDOW_MS = 1000;

  // How long an install may run before the overlay appears at all.
  //
  // The overlay must not mount synchronously: an install that finishes in tens
  // of milliseconds would still throw a full-screen modal over the page and
  // tear it down again, which reads as a flicker/flash rather than as progress.
  // A declaration the app interpreter already satisfies installs NOTHING (see
  // engine.py's `app_satisfies`), so the installs that remain are either
  // genuinely long (a real download, where 600ms of delay is imperceptible) or
  // genuinely short (a warm uv cache, where the modal would be pure noise).
  // Delay separates the two without having to predict which one this is.
  const INSTALL_MOUNT_DELAY_MS = 600;

  let installUi = null;
  // Live installs, as key -> { row, count }.
  //
  // One ROW per key — its own title, detail, bar and Cancel. Concurrent installs
  // with DISTINCT keys are real: a page can call scripts from two different
  // projects, and the D214 interpreter round reports under its own key. One
  // shared set of nodes made those illegible: the title named whichever install
  // started last, N pollers rewrote one detail line at 2Hz, and one Cancel button
  // carried N listeners, so a single click cancelled every install.
  //
  // The count is what lets the row outlive an individual waiter. It is normally 1
  // now, because `installEnv` dedups by key before `ensureInstallRow` is ever
  // reached (SPEC PY-16 makes five scripts in one folder ONE key, and they join
  // one promise rather than each opening a row). It is kept rather than removed
  // because the invariant it encodes — the row goes when the LAST waiter settles,
  // never when the first does — is the one that has to hold if anything ever
  // reaches `ensureInstallRow` twice for a key, and it costs a single integer.
  // Living inside the entry means "which row" and "how many waiters" are one
  // piece of state that cannot disagree with itself.
  const installing = new Map();

  // The indeterminate bar (D213). The worker parks at pct 25 for the WHOLE download
  // — `uv sync` runs behind captured output, so there is no
  // per-package progress to report — and a bar sitting at 25% for four minutes reads
  // as frozen, which is what users reported. An indeterminate bar says the true
  // thing: this is alive, and its remaining time is unknown.
  //
  // Keyframes need a stylesheet (the overlay is otherwise built from inline styles,
  // which cannot express an animation), so one <style> is injected on first use and
  // found by id afterwards — a per-install copy would pile up in `head` over a
  // session. Injected here rather than at module load because a page that never
  // installs anything should not carry it.
  const INSTALL_BAR_STYLE_ID = "fused-install-bar-style";
  const INSTALL_BAR_ANIM = "fused-install-sweep";

  function ensureInstallBarStyle() {
    if (document.getElementById(INSTALL_BAR_STYLE_ID)) return;
    const style = document.createElement("style");
    style.id = INSTALL_BAR_STYLE_ID;
    style.textContent =
      "@keyframes " + INSTALL_BAR_ANIM + "{" +
      "0%{transform:translateX(-110%)}100%{transform:translateX(410%)}}";
    document.head.appendChild(style);
  }

  // `dataset.indeterminate` is the DOM-observable contract: the tests assert on it,
  // because no headless test can see whether an animation LOOKS right. Takes a ROW
  // (one install's nodes), not the overlay: with several installs live, "the bar" is
  // not a thing there is one of.
  function installBarIndeterminate(row, on) {
    const bar = row.bar;
    if (on) {
      if (bar.dataset.indeterminate === "1") return; // never restart the sweep
      ensureInstallBarStyle();
      bar.dataset.indeterminate = "1";
      // A narrow fill that travels, rather than a width that grows: `transition` is
      // turned off first, or the jump to 30% animates as if it were progress.
      bar.style.transition = "none";
      bar.style.width = "30%";
      bar.style.animation = INSTALL_BAR_ANIM + " 1.1s ease-in-out infinite";
    } else {
      if (bar.dataset.indeterminate !== "1") return;
      delete bar.dataset.indeterminate;
      bar.style.animation = "";
      bar.style.transition = "width 0.3s ease";
    }
  }

  // Paint one progress record. Module-scope (not a closure inside installEnv) so the
  // stage-to-bar rule has exactly one definition and can be driven directly by a
  // test; `notice` is installEnv's sticky message, which must outrank the record's
  // own detail (see the `notice` comment there).
  function paintInstall(row, prog, notice) {
    if (!prog) return;
    row.detail.textContent = notice || prog.detail || prog.stage || "";
    // Both long steps are indeterminate, for the same reason: `install` runs uv
    // behind captured output, and `python` (D214, the interpreter download) captures
    // it too, so neither has a percentage to report. Listed rather than inferred from
    // pct, because a stage that legitimately sits at one number is exactly what an
    // indeterminate bar is for — and a stage added later without a decision here
    // should render as a plain bar, not silently inherit the sweep.
    if ((prog.stage === "install" || prog.stage === "python") && !prog.done) {
      installBarIndeterminate(row, true);
      return;
    }
    installBarIndeterminate(row, false);
    if (typeof prog.pct === "number") row.bar.style.width = prog.pct + "%";
  }

  // Act on this needs_install, or fail? The rule is PROGRESS, not a count: a key we
  // have not installed yet is a new thing to install, and the same key coming back
  // after we installed it means nothing changed — the real loop, and one clear
  // failure beats installing forever.
  //
  // A boolean "already installed once" is what this replaces, and it was wrong as
  // soon as a run could legitimately need two rounds: with no pinned Python on this
  // machine the first install is the interpreter and the packages follow, each under
  // its own key (D214), so the second — correct — round died as "something disagrees
  // about the venv key". Named and at module scope for the same reason `paintInstall`
  // is: one definition of a subtle rule, directly testable, rather than a condition
  // buried in a promise chain.
  //
  // `installed` belongs to ONE `runPython` call, and that lifetime is the whole
  // correctness argument — a page-scoped set was tried and broke the case this
  // flow exists for. The question here is "did THIS chain already install that key
  // and get told to install it again", which is a loop. Widened to the page it
  // answers a different question badly, because the key is now the project folder
  // (PY-16) and every script in the folder shares it:
  //
  //   * FIVE CONCURRENT SCRIPTS. All five /api/run's are answered from the same
  //     pre-install snapshot. The first response installs and records the key; the
  //     other four then read it as already-attempted, fall through to the
  //     `!data.ok` branch, and reject with the raw "declares dependencies that are
  //     not installed yet" text. The multi-script case failed precisely because it
  //     was multi-script.
  //   * A LATE RESPONSE. A call answered before the install began but delivered
  //     after it finished is not a loop — it has not run at all yet — and must
  //     re-attempt rather than report a stale snapshot as a failure.
  //   * A MANIFEST EDIT. The key is stable per project, not derived from the
  //     requirement set, so editing dependencies does not mint a new key — a
  //     page-scoped set would refuse the install for a user who had just fixed
  //     their `pyproject.toml`.
  //
  // Deduplication — the actual "one install per page, not one per script" — lives
  // in `installEnv`'s `installInFlight` registry instead, which is the right
  // mechanism for it: concurrent callers JOIN one promise, so there is one POST,
  // one poller, one row and one download however many scripts wait. What a
  // page-scoped set bought on top of that was only collapsing N error messages
  // into one for a genuinely stuck install, and that is not worth failing the
  // healthy path for.
  function shouldInstall(need, installed) {
    return Boolean(need && need.key) && !installed.has(need.key);
  }

  // The backdrop, and the container every install's row is appended to. It owns
  // no title/detail/bar of its own — those belong to a row, since multiple
  // installs can run concurrently, each needing its own to describe.
  function installOverlay() {
    if (installUi) return installUi;
    const el = document.createElement("div");
    el.style.cssText = [
      "position:fixed", "inset:0", "z-index:2147483646",
      "background:rgba(12,14,18,0.94)", "color:#e6edf3",
      "font-family:ui-sans-serif,system-ui,-apple-system,sans-serif",
      "font-size:14px", "padding:32px", "box-sizing:border-box",
      "display:flex", "flex-direction:column", "gap:14px",
      "align-items:center", "justify-content:center", "text-align:center",
    ].join(";");
    const rows = document.createElement("div");
    rows.style.cssText = [
      "display:flex", "flex-direction:column", "gap:26px",
      "align-items:center", "width:100%",
    ].join(";");
    el.appendChild(rows);
    // `mountTimer` is part of the state, not a local in `ensureInstallRow`: the
    // delay has to be cancellable from `hideInstall` (an install that finishes
    // inside the window must not mount an overlay afterwards) and must not be
    // restarted by a second install arriving while it is still pending.
    installUi = { el, rows, mounted: false, mountTimer: null };
    return installUi;
  }

  // One install's nodes. Built per key, and — deliberately — built SYNCHRONOUSLY
  // in `ensureInstallRow` even though mounting is delayed: `installEnv` registers
  // its cancel handler and paints its first record immediately, so the nodes have
  // to exist before the overlay does. A row that is never mounted is simply never
  // seen.
  function installRow() {
    const el = document.createElement("div");
    el.style.cssText = [
      "display:flex", "flex-direction:column", "gap:10px",
      "align-items:center", "text-align:center",
    ].join(";");
    const title = document.createElement("div");
    title.style.cssText = "font-size:17px;font-weight:600;";
    // Monospace by DEFAULT — this line's original job is uv's own verbatim
    // resolver error, which is code-shaped output a monospace face makes easier
    // to scan. `askRow` (the consent question, and its "install anyway" retry)
    // overrides this to a proportional face for its own use: that text is prose
    // a non-technical user reads, not output to parse, and monospace under a
    // proportional bold title reads as a debug dump. `askRow`'s own `settle`
    // restores the monospace default once the question is answered, since
    // whatever paints next (the "preparing…" line, the resolver's own error) is
    // squarely this line's original job again.
    const detail = document.createElement("div");
    detail.style.cssText =
      "opacity:0.8;max-width:60ch;white-space:pre-wrap;word-break:break-word;" +
      "font-family:ui-monospace,Menlo,Consolas,monospace;font-size:12px;";
    const track = document.createElement("div");
    track.style.cssText =
      "width:min(420px,80vw);height:6px;border-radius:3px;background:#2b313b;overflow:hidden;";
    const bar = document.createElement("div");
    bar.style.cssText =
      "height:100%;width:0%;background:#4c8eda;transition:width 0.3s ease;";
    track.appendChild(bar);
    const cancel = document.createElement("button");
    cancel.textContent = "Cancel";
    cancel.style.cssText = [
      "margin-top:6px", "padding:6px 16px", "border-radius:6px",
      "border:1px solid #3a424e", "background:#1d222a", "color:#e6edf3",
      "font-size:13px", "cursor:pointer",
    ].join(";");
    // The consent question's other button. Built here rather than as a
    // separate element the confirm step creates on demand, so the row's
    // structure (and therefore `installing.get(key).row`, which tests reach
    // into directly) is the same object whether or not this project has ever
    // needed a confirm — hidden until `confirmAsk` shows it, and hidden again
    // the moment a decision is made.
    const install = document.createElement("button");
    install.textContent = "Install";
    install.style.cssText = [
      "margin-top:6px", "padding:6px 16px", "border-radius:6px",
      "border:1px solid #3a6ea8", "background:#2f5f9e", "color:#e6edf3",
      "font-size:13px", "cursor:pointer", "display:none",
    ].join(";");
    const buttons = document.createElement("div");
    buttons.style.cssText = "display:flex;gap:10px;";
    buttons.append(cancel, install);
    el.append(title, track, detail, buttons);
    return { el, title, detail, bar, track, cancel, install };
  }

  // Mount after INSTALL_MOUNT_DELAY_MS, at most one timer at a time.
  //
  // The `installing.size` re-check inside the callback is the point of the whole
  // mechanism, not a precaution: between scheduling and firing, every install can
  // have finished and called `hideInstall`, and mounting then would put a modal over
  // the page with nothing running behind it and no live Cancel to dismiss it.
  function mountInstallSoon(ui) {
    if (ui.mounted || ui.mountTimer !== null) return;
    ui.mountTimer = setTimeout(function () {
      ui.mountTimer = null;
      if (!installing.size) return;
      document.body.appendChild(ui.el);
      ui.mounted = true;
    }, INSTALL_MOUNT_DELAY_MS);
  }

  // Get-or-create this key's { row, count } entry, incrementing count exactly
  // once. Its own function (rather than inlined into `startInstall`) because
  // the confirm step needs the row BEFORE anything is known about whether this
  // call ends up preparing or asking a question first — the one place entry
  // bookkeeping happens, so two increments for one call can never leave
  // `hideInstall` decrementing past zero for whichever call never matched.
  function ensureInstallRow(need) {
    const ui = installOverlay();
    let entry = installing.get(need.key);
    if (!entry) {
      entry = { row: installRow(), count: 0 };
      installing.set(need.key, entry);
      ui.rows.appendChild(entry.row.el);
    }
    entry.count += 1;
    return { ui, row: entry.row };
  }

  // Name what is actually being prepared. The environment belongs to the
  // PROJECT (SPEC PY-16), and every script in it waits on this one row, so the
  // row is titled with the project — "Preparing my-app" — rather than with a
  // joined package list that would (a) grow unbounded as a folder gains
  // dependencies and (b) imply the row belongs to one script. The packages are
  // demoted to the detail line, where the poller's own text takes over a beat
  // later anyway.
  //
  // On the interpreter round (D214) the packages are NOT downloading yet, and
  // titling that round with them is the kind of small lie that makes a
  // four-minute wait feel broken — the user watches "Installing tensorflow"
  // and nothing about tensorflow is happening. So that round keeps its own
  // distinct title.
  function paintPreparing(row, need) {
    const requirements = (need.requirements || []).join(", ");
    row.title.textContent = need.python
      ? "Installing Python " + need.python
      : "Preparing " + (need.name || "the environment");
    // Deliberately NOT "starting…" at 0%. `/api/env/install` JOINS an install
    // already in flight rather than duplicating it, so re-opening a page whose
    // download is four minutes old would otherwise paint 0% and then jump to
    // 25% on the first poll — a user switching between apps would see
    // 0% → 25% → freeze over and over and read it as looping. The initial
    // state therefore asserts no percentage at all: indeterminate until the
    // server's own record arrives (installEnv paints the POST response, which
    // carries it), so the first honest paint is the only paint.
    row.detail.textContent = requirements && !need.python
      ? "contacting the installer… (" + requirements + ")"
      : "contacting the installer…";
    installBarIndeterminate(row, true);
  }

  function hideInstall(key) {
    const entry = installing.get(key);
    if (entry) {
      entry.count -= 1;
      if (entry.count > 0) return; // another call is still waiting on this key
      entry.row.el.remove();
      installing.delete(key);
    }
    if (installing.size) return; // another install is still running
    const ui = installUi;
    if (!ui) return;
    // A pending mount is cancelled, not left to fire: this is the path a fast
    // install takes, and without the clear the overlay would appear ~600ms AFTER
    // everything finished and stay there (the callback's own size check would also
    // catch it, but leaving a timer armed to do nothing is how the next person
    // reading this concludes the delay is unreliable).
    if (ui.mountTimer !== null) {
      clearTimeout(ui.mountTimer);
      ui.mountTimer = null;
    }
    if (ui.mounted) {
      ui.el.remove();
      ui.mounted = false;
    }
  }

  function envPost(path, body) {
    return fetch(path, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Fused": "1" },
      body: JSON.stringify(body),
    }).then((res) => res.json().then((data) => ({ res, data })));
  }

  // Installs this page has in flight, as key -> Promise. See `installEnv`.
  const installInFlight = new Map();

  // Run the install to completion. Resolves when the venv is ready; rejects with
  // the installer's VERBATIM message otherwise — a resolver failure ("no wheels
  // with a matching platform tag for imagecodecs") is the actual answer the user
  // needs, and rewriting it into something friendlier is what made this opaque
  // in the first place.
  //
  // Deduplicated per key: a page calling five scripts from one project resolves
  // to ONE key (SPEC PY-16), and every caller after the first joins the promise
  // already running instead of starting its own chain. Without this each caller
  // built its own `activeKey`, its own poller and its own cancel listener against
  // a SHARED row — five POSTs to /api/env/install, five pollers hitting
  // /api/env/progress at 2Hz apiece, and five listeners on one Cancel button, so
  // one click fired five cancels and each chain's message overwrote the others'.
  //
  // The server was never at risk of doing the work twice — `start()` claims the
  // key atomically and joins an install already in flight — which is exactly why
  // the fix belongs here: the duplication is N requests and N timers originating
  // on the client, not N `uv sync` runs. A second locking layer server-side would
  // duplicate a mechanism that already works.
  //
  // The entry is removed when the promise SETTLES, not when a caller consumes it,
  // so a later run (a retry after a fixed pyproject.toml, a `watchPath` reload)
  // starts a fresh install rather than replaying a stale result. Rejections are
  // shared too: every waiter gets the installer's verbatim error, and each one's
  // `.catch` attaches before the promise can reject unhandled because the
  // registry is written synchronously with the chain that fills it.
  function installEnv(need, pyPath, ownPath) {
    const joined = installInFlight.get(need.key);
    if (joined) return joined;
    const promise = startInstall(need, pyPath, ownPath);
    installInFlight.set(need.key, promise);
    const forget = () => {
      if (installInFlight.get(need.key) === promise) installInFlight.delete(need.key);
    };
    // `.then(f, f)` rather than `.finally`: `finally` returns a NEW promise that
    // re-raises, and if nothing were attached to that one a shared rejection
    // would surface as an unhandled rejection in the console on top of the error
    // the caller is already showing. This variant settles the bookkeeping without
    // creating a second chain for anyone to have to handle.
    promise.then(forget, forget);
    return promise;
  }

  // Projects a user has already said yes to, THIS PAGE LOAD. No trust store and
  // nothing persisted (see install-consent-plan.html's "no trust store"
  // decision): the venv's READY_MARKER is already the real once-per-folder
  // record, so `needs_install` simply stops firing once a folder is built, and
  // this set only has to survive one page's lifetime.
  //
  // What it buys, narrowly: the D214 two-round Python bootstrap reports the
  // SAME project under two DIFFERENT keys (the interpreter round, then the
  // packages round), so `installEnv`'s per-key dedup cannot collapse them —
  // without this, a user who had just clicked Install would be asked again,
  // for the install they had already approved, before the first one had even
  // reached the network.
  //
  // Keyed by `need.project` PLUS a fingerprint of what was actually
  // DISCLOSED (`nonstandardFingerprint`, below) — not by project alone.
  // Project-alone was a real disclosure gap: approve an all-PyPI install for
  // project X, then add `foolib @ git+https://…` to its pyproject.toml —
  // editing the manifest and letting live-reload re-run it is this app's own
  // core workflow (see `startInstall`'s `activeKey` comment) — and the SAME
  // project key would still read as approved, so `confirmInstall` would be
  // skipped and the git source fetched with the user never having seen it.
  // Folding the disclosure into the key makes a changed disclosure re-ask
  // while an unrelated version bump (which never touches `nonstandard`)
  // still reuses the earlier approval — the nagging this Set exists to
  // avoid. Falls back to `need.key` when a caller has no `project` — a
  // defensive floor, not the expected path, since every server-built
  // `needs_install` carries one — so two genuinely different projects can
  // never be conflated into one approval.
  const approvedInstalls = new Set();

  // A stable string naming exactly what the confirm dialog told the user —
  // the same information `confirmInstall` renders, just serialized instead
  // of joined into prose. Order-independent (sorted) so two reports of the
  // same set in a different order do not read as a changed disclosure: nothing
  // about `nonstandard_dependencies_of` promises a stable order (see its own
  // docstring — "Order and duplicates are not contracts callers rely on").
  function nonstandardFingerprint(need) {
    const nonstandard = need.nonstandard || [];
    return nonstandard
      .map((d) => (d && d.name) + " " + (d && d.reason))
      .sort()
      .join("");
  }

  // The shared shape behind every yes/no this loader ever asks on a row:
  // hide the progress track (there is no progress yet — or not yet AGAIN —
  // to show), paint the question into the same title/detail nodes the
  // eventual progress paint will reuse, reveal Install beside Cancel, and
  // resolve/reject on whichever is clicked. One element identity throughout
  // an install, never a modal swapped out from under the page.
  //
  // `installLabel` lets a caller relabel the affirmative button for its own
  // question (`confirmBuildRetry`'s "Install anyway" reads very differently
  // from the ordinary "Install") while still driving the exact same
  // resolve/reject/mount plumbing.
  function askRow(row, ui, title, detail, installLabel) {
    return new Promise((resolve, reject) => {
      row.track.style.display = "none";
      row.title.textContent = title;
      // Prose, not output: `detail` defaults to the monospace face its ORIGINAL
      // job (uv's verbatim resolver error) wants, but a question is a sentence a
      // non-technical user reads, not text to parse — rendered monospace under
      // the proportional bold title, it looks like a debug dump landed in the
      // middle of a plain-English question.
      row.detail.style.fontFamily = "ui-sans-serif,system-ui,-apple-system,sans-serif";
      row.detail.textContent = detail;
      row.install.textContent = installLabel;
      row.install.style.display = "";

      const settle = (approved) => {
        row.install.removeEventListener("click", onInstall);
        row.cancel.removeEventListener("click", onCancel);
        row.install.style.display = "none";
        row.install.textContent = "Install";
        row.track.style.display = "";
        // Back to the monospace default: whatever paints `detail` next —
        // `paintPreparing`'s "contacting the installer…", the resolver's own
        // verbatim error — is this line's original job again.
        row.detail.style.fontFamily = "ui-monospace,Menlo,Consolas,monospace";
        if (approved) resolve();
        else reject();
      };
      const onInstall = () => settle(true);
      const onCancel = () => settle(false);
      row.install.addEventListener("click", onInstall);
      row.cancel.addEventListener("click", onCancel);

      // A QUESTION must appear at once — `mountInstallSoon`'s delay exists to
      // keep a merely-FAST install from flashing a modal open and shut (D213),
      // which only makes sense once something is actually running. Nothing is
      // running yet: the user has taken no action, so there is no "it might
      // finish before anyone notices" case here to protect, and a delayed
      // question would just read as a stuck page.
      if (!ui.mounted) {
        if (ui.mountTimer !== null) {
          clearTimeout(ui.mountTimer);
          ui.mountTimer = null;
        }
        document.body.appendChild(ui.el);
        ui.mounted = true;
      }
    });
  }

  // "Install dependencies for X?" Resolves on Install, rejects on Cancel.
  //
  // Only ever called with a non-empty `need.nonstandard` — `startInstall`
  // runs an all-PyPI install straight through with no prompt, since naming
  // every ordinary PyPI dependency trains a reflexive click and there is
  // nothing to disclose. The detail here is that disclosure: each entry
  // names what did NOT classify as an ordinary released version and why.
  function confirmInstall(need, row, ui) {
    const nonstandard = need.nonstandard || [];
    const detail = nonstandard.map((d) => d.name + " — " + d.reason).join("\n");
    return askRow(
      row, ui,
      "Install dependencies for " + (need.name || "the environment") + "?",
      detail, "Install"
    );
  }

  // "`foolib` has to be compiled on this computer." The one dependency
  // Task 1's static classification cannot see coming — whether a plain
  // `foo>=1.0` publishes a wheel is a fact about the index, not the
  // declaration — so it is caught here instead, at the resolver's own
  // failure, and named individually rather than folded into the earlier
  // question (which had already been answered by the time this exists to
  // ask). Declining leaves the ORIGINAL resolver error standing — nothing
  // about declining a build is itself a cancellation of the install.
  //
  // `pkg` comes from `needs_build` on the polled progress record — set by
  // the worker (`_env_install_worker.py`'s `install`), the process that
  // actually knows `--no-build` was passed and can tell this refusal apart
  // from a genuine resolver failure. There is a single detector, and it
  // lives where the fact actually originates.
  //
  // `appName` is `need.name` (same fallback `confirmInstall` uses): a
  // non-expert reading this dialog cannot act on "no ready-to-use package"
  // sitting next to a bare package name without knowing which app wants the
  // dependency or what continuing costs.
  function confirmBuildRetry(row, ui, pkg, appName) {
    return askRow(
      row, ui,
      pkg + " has to be compiled on this computer",
      appName + " needs it, but there's no prebuilt version for this system. " +
        "Compiling runs code from " + pkg + " and can take several minutes or fail. " +
        "Only continue if you trust it.",
      "Install anyway"
    );
  }

  function startInstall(need, pyPath, ownPath) {
    const { ui, row } = ensureInstallRow(need);
    let cancelled = false;
    // The key to poll and to cancel is the INSTALLER's, not the pre-flight's.
    // /api/env/install re-derives the project from the .py on disk and returns its
    // own key, and editing a folder's pyproject.toml and letting live-reload
    // re-run it is this app's core workflow — so the answer really can change
    // between /api/run's needs_install and this POST. Polling the stale key then reads a null
    // progress record and fails an install that is running fine; cancelling the
    // stale key leaves the real download running. Mutable because the cancel
    // handler is registered BEFORE the POST resolves and must see the update.
    let activeKey = need.key;
    // A message that must survive the next poll's paint(). `cancel()` reports
    // False when there is nothing to kill YET — inside the spawn window the claim
    // exists but `Popen` has not returned, so no pid is recorded. That answer used
    // to vanish: "cancelling…" was overwritten by the installer's own detail on
    // the very next poll, the install ran to completion, and the script the user
    // had just cancelled executed with nothing anywhere admitting the cancel was
    // dropped. Held in a variable rather than written straight to the element
    // because paint() runs on a timer and would win.
    let notice = "";
    const onCancel = () => {
      cancelled = true;
      notice = "";
      row.detail.textContent = "cancelling…";
      envPost("/api/env/cancel", { key: activeKey })
        .then(({ data }) => {
          if (data && data.cancelled === false) {
            // Not a failure of the request — the server had no installer to
            // signal. Said out loud, and the button stays live (its listener is
            // never removed on click) so a second press reaches the pid once the
            // record carries one.
            notice =
              "the installer could not be stopped — it had not started yet, or " +
              "had already finished. Press Cancel again if it is still running.";
            row.detail.textContent = notice;
          }
        })
        .catch(() => {});
    };

    const paint = (prog) => paintInstall(row, prog, notice);

    const poll = () => {
      // Measured from the first poll, not from `startInstall`'s own call, so the
      // fast window is a property of the DOWNLOAD's age rather than of how long
      // the consent question happened to sit unanswered — a user who takes ten
      // seconds to click Install must not spend the fast-poll budget on nothing
      // having downloaded yet.
      const startedAt = Date.now();
      const pollDelay = () =>
        Date.now() - startedAt < INSTALL_FAST_POLL_WINDOW_MS
          ? INSTALL_POLL_FAST_MS
          : INSTALL_POLL_MS;
      const step = () =>
        fetch("/api/env/progress?key=" + encodeURIComponent(activeKey), {
          headers: { "X-Fused": "1" },
        })
          .then((res) => res.json())
          .then((body) => {
            const prog = body && body.progress;
            paint(prog);
            if (!prog) {
              // The record vanished (or never landed). Treat as failure rather
              // than polling forever — a silent loader is the failure mode this
              // whole flow exists to remove.
              throw new Error("the installer left no progress record");
            }
            if (!prog.done) {
              return new Promise((r) => setTimeout(r, pollDelay())).then(step);
            }
            if (prog.error) {
              const e = new Error(prog.error);
              // Carried on the Error object rather than re-derived from its
              // message: `needs_build` is the worker's own classification of
              // this failure (`_env_install_worker.py`'s `install`), and the
              // catch below reads it as-is instead of regexing `e.message`.
              e.needsBuild = prog.needs_build || null;
              // Mutually exclusive with `needsBuild` on the worker's own side
              // (`_env_install_worker.py`'s `install`): a `--no-build` refusal
              // is EITHER a question worth asking (`needsBuild`, no wheels
              // published anywhere) OR a platform this app can never run on
              // (wheels exist, just not for this machine) — never both. Carried
              // the same way, as a field on the Error rather than re-derived
              // from `e.message`, since `e.message` stays uv's raw stderr
              // verbatim (SPEC PY-18).
              e.platformIncompatible = prog.platform_incompatible || null;
              throw e;
            }
            return prog;
          });
      return step();
    };

    // One POST + poll cycle. Split out of `runInstall` so the no-wheel retry
    // below (Task 5) can run a SECOND cycle — with `allowBuild: true` — off
    // the same row, the same `activeKey` handling and the same cancel
    // handler, rather than a parallel copy of all three.
    const tryInstall = (allowBuild) =>
      envPost("/api/env/install", {
        py: pyPath, html: ownPath, app: need.app, allow_build: allowBuild,
      })
        .then(({ res, data }) => {
          if (!res.ok) throw new Error((data && data.error) || "HTTP " + res.status);
          // The installer's key wins over the pre-flight's from here on (see
          // `activeKey`). `hideInstall` still gets need.key — that is the entry
          // `ensureInstallRow` counted.
          if (data && typeof data.key === "string" && data.key) activeKey = data.key;
          // Wake the jobs dock now, not before the POST: `envinstall.start()`
          // creates the row SYNCHRONOUSLY, before this response comes back, so
          // by the time this line runs the row is already there for the dock's
          // resulting poll to find. A ping fired before the POST would have the
          // dock poll, see nothing yet, and go back to sleep for a full idle
          // interval — strictly worse than no ping. Covers every real start
          // through this one call site: the plain first attempt, the
          // `allow_build` "install anyway" retry, and each round of the D214
          // two-round Python bootstrap (each round is its own `tryInstall` off
          // its own key).
          pingJobs();
          paint(data && data.progress);
          return poll();
        })
        .then(
          (prog) => {
            if (cancelled) {
              // The install finished anyway — a cancel the server could not honour,
              // or one that lost a race with the last poll. The user's intent still
              // decides whether the SCRIPT runs: resolving here ran it, which is the
              // one outcome pressing Cancel must never produce. The venv is built
              // and stays built; only the run is abandoned.
              const e = new Error("the install was cancelled");
              e.type = "EnvInstallCancelled";
              throw e;
            }
            return prog;
          },
          (err) => {
            if (cancelled) {
              const e = new Error("the install was cancelled");
              e.type = "EnvInstallCancelled";
              throw e;
            }
            // A resolver failure this run itself chose NOT to allow — never on
            // the retry attempt, or a package with a genuinely missing wheel
            // (not merely one this run refused to build) would loop forever
            // offering the same question. `needsBuild` (set on the Error
            // above from the worker's own `needs_build` field) is null for
            // every other failure (bad pin, no network, a nonexistent name),
            // which falls straight through to the ordinary error below.
            // A platform-incompatible refusal is never a question — no retry,
            // allowed or not, can ever satisfy it (the wheels this app needs
            // simply are not published for this machine) — so it must not
            // reach `confirmBuildRetry` at all. Falls straight through to the
            // ordinary terminal-error path below, with `err.message` replaced
            // by a plain-language sentence naming the app, the package and
            // the platforms involved (uv's raw stderr is still what
            // `envinstall._mirror_into_jobs` shows the jobs dock — this only
            // changes what THIS caller's rejected promise carries).
            if (err.platformIncompatible) {
              const info = err.platformIncompatible;
              const appName = need.name || "This app";
              err.message =
                appName +
                " needs " +
                info.package +
                ", which only runs on " +
                info.platform +
                ". This app can't run on " +
                info.current_platform +
                ".";
              err.type = "EnvInstallError";
              err.traceback = err.message;
              throw err;
            }
            const pkg = !allowBuild && err.needsBuild;
            if (pkg) {
              // The mid-install Cancel handler is unregistered for the
              // question's duration — same reasoning as the very first
              // confirm above: while this question is on screen nothing is
              // running for `onCancel` to reach, and leaving it attached
              // would fire both it and this question's own Cancel off one
              // click.
              row.cancel.removeEventListener("click", onCancel);
              return confirmBuildRetry(row, ui, pkg, need.name || "the environment").then(
                () => {
                  row.cancel.addEventListener("click", onCancel);
                  paintPreparing(row, need);
                  return tryInstall(true);
                },
                () => {
                  row.cancel.addEventListener("click", onCancel);
                  // Declining a source build is not cancelling the install —
                  // it is standing by the resolver's original answer, which is
                  // what the client still needs to see.
                  err.type = "EnvInstallError";
                  err.traceback = err.message;
                  throw err;
                }
              );
            }
            // Verbatim, and tagged so a page can tell an install failure from its
            // script's own error.
            err.type = "EnvInstallError";
            err.traceback = err.message;
            throw err;
          }
        );

    // The actual install, run only once the question above (if any) is
    // answered Install. Registers the REAL cancel handler here rather than
    // for the whole of `startInstall`: while the question is still on screen
    // nothing has started for `onCancel` to reach, and attaching it earlier
    // would fire both it and the confirm's own Cancel off a single click.
    const runInstall = () => {
      row.cancel.addEventListener("click", onCancel);
      mountInstallSoon(ui);
      paintPreparing(row, need);
      return tryInstall(false).then(
        (prog) => {
          row.cancel.removeEventListener("click", onCancel);
          hideInstall(need.key);
          return prog;
        },
        (err) => {
          row.cancel.removeEventListener("click", onCancel);
          hideInstall(need.key);
          throw err;
        }
      );
    };

    // Nothing to disclose (an all-PyPI manifest) means no prompt at all: a
    // confirmation screen carrying no decision content only trains reflexive
    // clicking. This never records an approval — there was no question to
    // have approved — so if the manifest is later edited to add a
    // non-standard dependency, `nonstandard` is no longer empty and the
    // checks below run for real, with an `approvalKey` this silent install
    // never added.
    if ((need.nonstandard || []).length === 0) return runInstall();

    const approvalKey = (need.project || need.key) + " " + nonstandardFingerprint(need);
    if (approvedInstalls.has(approvalKey)) return runInstall();

    return confirmInstall(need, row, ui).then(
      () => {
        approvedInstalls.add(approvalKey);
        return runInstall();
      },
      () => {
        hideInstall(need.key);
        const e = new Error("the install was cancelled");
        e.type = "EnvInstallCancelled";
        throw e;
      }
    );
  }

  // ---- runPython transport: one WebSocket per page (/api/run/ws) -----------
  // WebKit allows 6 HTTP/1.1 connections per host:port, and that pool is
  // shared by EVERY native WKWebView window of the app (measured 2026-10-08).
  // A POST /api/run holds a slot for the whole run — up to 60 s — so a couple
  // of slow scripts plus the long-polls stalled every window. WebSockets do
  // not count toward that cap (the same reason /api/fs/events is one, D74),
  // so runs ride one lazily opened socket per page, id-matched so concurrent
  // runPythons stay concurrent. The server answers each message with exactly
  // the body the POST would (server/routers/run.py, api_run_ws).
  //
  // The POST stays as the fallback, chosen per PAGE, not per call: if the
  // socket never opens (a LAN peer — LanApp refuses it — a sandboxed preview
  // whose Origin is "null", an older server), or opens but closes before
  // ever answering — and no socket on this page has EVER answered — then
  // `runTransport` flips to "http" for the page's lifetime.
  // Only a run that was never SENT is re-routed; a run in flight when the
  // socket drops may already have executed, so it rejects (a TypeError, the
  // shape a failed fetch rejects with) and is never silently run twice. A
  // socket that drops after having worked is just reopened on the next call.
  //
  // "Worked" is page-level (`runProven`), not per-socket: once any socket has
  // answered, a later one that fails to open or closes before replying is a
  // server restart/blip, not a page that cannot have sockets — so it never
  // demotes the page to POST. Instead the dead socket is forgotten and the
  // next call redials after a doubling backoff (as the tasks socket does,
  // tasksWsBackoff); calls made inside the backoff window take the POST,
  // which is safe because nothing was sent over the socket.
  let runTransport = "ws";
  let runSock = null;
  let runSeq = 0;
  let runProven = false;
  let runRetryAt = 0;
  let runRetryMs = 0;
  const RUN_WS_RETRY_MIN_MS = 1000;
  const RUN_WS_RETRY_MAX_MS = 30000;

  function runWsBackoff() {
    runRetryMs = Math.min(RUN_WS_RETRY_MAX_MS, runRetryMs ? runRetryMs * 2 : RUN_WS_RETRY_MIN_MS);
    runRetryAt = Date.now() + runRetryMs;
  }
  // uvicorn caps INBOUND socket messages at ws_max_size (16 MiB, in bytes);
  // a UTF-16 code unit is at most 3 UTF-8 bytes, so 5 Mi chars stays under it.
  // A larger request (huge params) takes the POST, which has no such cap —
  // decided BEFORE sending, never by retrying. Replies are uncapped.
  const RUN_WS_MAX_CHARS = 5 * 1024 * 1024;

  function abortError() {
    // What fetch rejects an aborted request with.
    return new DOMException("The operation was aborted.", "AbortError");
  }

  function openRunSocket() {
    if (runSock) return runSock;
    const s = { ws: null, pending: new Map(), opened: false, replied: false, ready: null };
    let settleReady;
    s.ready = new Promise((resolve) => {
      settleReady = resolve;
    });
    try {
      const proto = window.location.protocol === "https:" ? "wss://" : "ws://";
      s.ws = new WebSocket(proto + window.location.host + "/api/run/ws");
    } catch (e) {
      if (runProven) runWsBackoff();
      else runTransport = "http";
      return null;
    }
    s.ws.onopen = () => {
      s.opened = true;
      settleReady(true);
    };
    s.ws.onmessage = (ev) => {
      let data;
      try {
        data = JSON.parse(ev.data);
      } catch (e) {
        return;
      }
      if (!data || data.id === undefined) return;
      // Any reply proves the transport, including one for a run the page has
      // since aborted — else rapid supersession then a drop reads as "never
      // answered" and pins the page to POST.
      s.replied = true;
      runProven = true;
      runRetryMs = 0;
      runRetryAt = 0;
      const entry = s.pending.get(data.id);
      if (!entry) return; // aborted client-side; the server ran it anyway
      s.pending.delete(data.id);
      // Strip the envelope so the page sees the POST's body, byte for byte.
      delete data.id;
      delete data.status;
      entry.resolve(data);
    };
    // `error` is always followed by `close`; everything is decided there.
    s.ws.onclose = () => {
      if (runSock === s) runSock = null;
      // Never opened, or never answered anything, on a page where no socket
      // ever has: this page cannot use the socket (refused handshake, a proxy
      // that eats frames) — POST from now on. Once proven, any close is a
      // restart/blip: back off, and the next call after it redials.
      if (!runProven) {
        if (!s.opened || !s.replied) runTransport = "http";
      } else {
        runWsBackoff();
      }
      settleReady(false);
      const lost = Array.from(s.pending.values());
      s.pending.clear();
      for (const entry of lost) {
        entry.reject(
          new TypeError(
            "runPython: the connection to fused-render closed while the script " +
              "was running — it may or may not have completed, and was not re-run"
          )
        );
      }
    };
    runSock = s;
    return s;
  }

  // Resolve with the run's body, or with null to mean "use the POST" (decided
  // before anything was sent). `body` is the POST's JSON body string;
  // `headers` the POST's headers, carried in the message because a browser
  // WebSocket cannot set any (calls.py reads the same names off either).
  function runViaSocket(body, headers, signal) {
    if (runTransport === "http") return Promise.resolve(null);
    // Reconnecting after a proven socket dropped: POST until the backoff ends.
    if (!runSock && Date.now() < runRetryAt) return Promise.resolve(null);
    const s = openRunSocket();
    if (!s) return Promise.resolve(null);
    if (signal.aborted) return Promise.reject(abortError());
    // Race the open against the abort: a socket still CONNECTING would
    // otherwise hold an aborted call until the handshake settles. Rejecting
    // here means nothing is sent afterwards (the .then below never runs).
    const ready = new Promise((resolve, reject) => {
      const onAbort = () => reject(abortError());
      signal.addEventListener("abort", onAbort, { once: true });
      s.ready.then((ok) => {
        signal.removeEventListener("abort", onAbort);
        resolve(ok);
      });
    });
    return ready.then((ok) => {
      if (!ok) return null;
      if (signal.aborted) throw abortError();
      // Closing/closed between opening and now: forget it (its `close` may not
      // have fired yet — without this the retry would get the same socket
      // back) and reopen, or fall back, via the top.
      if (s.ws.readyState !== WebSocket.OPEN) {
        if (runSock === s) runSock = null;
        return runViaSocket(body, headers, signal);
      }
      const id = ++runSeq;
      // Splice rather than re-stringify: `body` already holds the params.
      const msg = '{"id":' + id + ',"headers":' + JSON.stringify(headers) + "," + body.slice(1);
      if (msg.length > RUN_WS_MAX_CHARS) return null;
      return new Promise((resolve, reject) => {
        // An abort (supersession or the caller's own signal) only drops the
        // id here; the server finishes the run, exactly as with an aborted
        // fetch, and the supersession reaches the call log the usual way.
        const onAbort = () => {
          s.pending.delete(id);
          reject(abortError());
        };
        signal.addEventListener("abort", onAbort, { once: true });
        const done = (fn) => (value) => {
          signal.removeEventListener("abort", onAbort);
          fn(value);
        };
        s.pending.set(id, { resolve: done(resolve), reject: done(reject) });
        try {
          s.ws.send(msg);
        } catch (e) {
          s.pending.delete(id);
          signal.removeEventListener("abort", onAbort);
          reject(e);
        }
      });
    });
  }

  // A `.py` READER IS NO LONGER THE EXCEPTION. This used to be a KNOWN GAP:
  // the read helpers above resolved a revision (readFile/rawUrl/stat) while a
  // reader script's `main()` still received the LIVE absolute path and
  // `open()`d today's file, so a parquet/xlsx/notebook pane showed CURRENT
  // content under a heading that said otherwise. Closing it needed a change to
  // the `main()` contract under the deleted `_rev` design (bytes or a
  // file-like shim over `/api/git/show`), which is why it was deferred rather
  // than patched.
  //
  // The snapshot design needs no such change: a snapshot is `git archive`d to
  // a REAL directory, so rewriting `params`' absolute-path values here — the
  // same `rewritePath` rawUrl/stat apply — is enough. Every value, not a named
  // key or two: a reader's own param shape is whatever it chose (`file`,
  // `dir`, `path`, one per template), and `rewritePath` is a no-op on anything
  // that is not an absolute string under the app folder, so applying it
  // uniformly costs nothing on a value it does not apply to.
  function runPython(pyPath, params, opts) {
    opts = opts || {};
    // Default channel = the .py path; opts.key === null opts out, a string regroups.
    const key = opts.key === undefined ? pyPath : opts.key;
    const keyed = key !== null;
    const controller = new AbortController();
    controller._callId = newCallId();
    if (keyed) {
      const prev = inflightByKey.get(key);
      if (prev) {
        prev._supersededByKey = true; // its impending abort is supersession, not an error
        reportSuperseded(prev._callId); // so the log doesn't count it as a real call
        prev.abort();
      }
      inflightByKey.set(key, controller);
    }
    let detachSignal = null;
    if (opts.signal) {
      if (opts.signal.aborted) controller.abort();
      else {
        const onAbort = () => controller.abort();
        opts.signal.addEventListener("abort", onAbort);
        detachSignal = () => opts.signal.removeEventListener("abort", onAbort);
      }
    }
    // Detach the caller's abort listener (reusing one long-lived signal across
    // many calls must not accumulate listeners / pin controllers) and free the
    // channel slot — the latter only if it is still ours (a newer same-key call
    // may have already replaced us in the map).
    const cleanup = () => {
      if (detachSignal) detachSignal();
      if (keyed && inflightByKey.get(key) === controller) inflightByKey.delete(key);
    };
    const ownPath = new URLSearchParams(window.location.search).get("path");
    // `pyPath` (the reader SCRIPT) is never rewritten — it is always the
    // template's own install-tree file, addressed relative to `ownPath`
    // (SPEC RH-1), and never a path under the target app folder. Only the
    // DATA it is asked to read, carried in `params`' values, can be.
    //
    // Computed INSIDE `attempt` (chained off `snapshotReady`), not once here
    // synchronously: the fallback resolve path (see `snapshotReady`'s own
    // comment) can still be in flight at the moment `runPython` is called, so
    // rewriting `params` before it settles would send today's file under an
    // active `_snapshot` (code review finding B1). In the ordinary, primary
    // path `snapshotReady` is already resolved, so this costs nothing beyond
    // one microtask.
    const attempt = () =>
      snapshotReady.then(() => {
        const rewrittenParams = {};
        if (params) {
          for (const key of Object.keys(params)) rewrittenParams[key] = rewritePath(params[key]);
        }
        // Built ONCE per attempt, whichever transport carries it: callHeaders
        // drains the pending supersessions, which must ride this request.
        // X-Fused forces a CORS preflight so a foreign page can't fire the
        // execute endpoint blind (see server.py _require_fused); the socket's
        // equivalent is the server's Origin check (ws_origin_ok).
        const headers = callHeaders({ "Content-Type": "application/json", "X-Fused": "1" },
                                    controller._callId);
        const body = JSON.stringify({ py: pyPath, html: ownPath, params: rewrittenParams });
        return runViaSocket(body, headers, controller.signal).then((data) =>
          data !== null
            ? data
            : fetch("/api/run", {
                method: "POST",
                headers: headers,
                body: body,
                signal: controller.signal,
              }).then((res) => res.json())
        );
      })
        .then((data) => {
          // A script that ran may have written anything, anywhere — and unlike
          // writeFile below there is no way to know what, so the shell is told
          // unconditionally once the run comes back. Also on a FAILED run: a
          // script that wrote three files and then raised still changed the disk.
          noteFsChanged();
          return data;
        });

    // `installed` guards against a loop, and holds the KEYS already installed
    // rather than a boolean because a run can legitimately need two rounds: with no
    // pinned Python on this machine the first install is the interpreter and the
    // packages follow (D214), each under its own key. A boolean would fail that
    // second, correct round with "something disagrees about the venv key".
    //
    // The rule is progress, not a count: a needs_install naming a key we have not
    // installed yet is a new thing to install, and the SAME key coming back after we
    // installed it means nothing changed — which is the real loop, and still one
    // clear failure rather than installing forever.
    //
    // The set is created per call, not per page — see `shouldInstall` for the
    // three ways a page-scoped one failed the healthy multi-script path.
    const handle = (data, installed) =>
      settleRun(data, installed, pyPath, ownPath, () =>
        attempt().then((next) => handle(next, installed))
      );

    return attempt()
      .then((data) => handle(data, new Set()))
      .then(
        (result) => {
          cleanup();
          // A newer same-channel call superseded us after the response arrived
          // but before this ran — honor never-settle so the stale continuation
          // still doesn't run.
          if (controller._supersededByKey) return new Promise(() => {});
          return result;
        },
        (err) => {
          cleanup();
          // The caller's OWN signal aborting takes precedence: they asked to
          // cancel, so reject with the standard AbortError (their catch/finally
          // must run) — even in the common abort-then-new-call idiom where a
          // newer same-channel call also marked us superseded.
          if (opts.signal && opts.signal.aborted) throw err;
          // Otherwise, superseded by a newer same-channel call → hang forever so
          // the stale continuation never runs. Real errors propagate.
          if (controller._supersededByKey) return new Promise(() => {});
          throw err;
        }
      );
  }

  // ---- background apps (fused.daemon, server/routers/background_apps.py) ---
  // fused.daemon is the browser control surface for a FOLDER's declared
  // long-running daemon, not this page's own script — every method sends the
  // page's own path as `html`, and the server resolves which app folder that
  // page belongs to, exactly like resolve_py does for runPython. `run` and
  // `call` both reach the daemon itself, through the SAME stable-origin
  // /api/engines/<id>/proxy path a template daemon's traffic already rides
  // (engine_forward is engine-kind-agnostic), using the engine_id a `status()`
  // call cached — a page never computes that id itself. `run(params)` is the
  // `main =` convenience: POST /call with `params` as the body, unwrapping
  // the {ok, result, error, stdout, resolved_py} envelope the shipped worker
  // answers with. `call(path, body)` is for a `daemon =` folder's own routes,
  // proxied and handed back raw — a `main =` folder's single route would
  // just be `call("/call", ...)` minus the unwrap, which is why `call()`
  // refuses a `main =` folder outright (use `run()`) and `run()` refuses a
  // `daemon =` folder outright (use `call()`), each naming the folder's
  // actual declared protocol and the method to use instead. Both bring the
  // daemon up transparently — on a page's first call, and to re-warm it
  // after the idle reaper retires it — rather than requiring an explicit
  // `start()` first: the preview guard below (D507/D508), not a start-first
  // gate, is what actually stops a card thumbnail or hover peek from
  // spawning a daemon, and `engine_forward._forward` already heals a
  // dead-but-running child on any proxied call regardless of which of the
  // two methods reaches it.
  //
  // Run state and autostart are deliberately independent (D511): `stop`
  // kills the running daemon but never touches the persisted autostart flag
  // — if it's on, the server's startup hook (or a later `start`/`restart`)
  // brings it back; if it's off (the default), it stays down until an
  // explicit `start`. `setAutostart` is the ONLY thing that flips that flag,
  // and it never starts or stops anything itself.
  // `_daemonEngineId` is a hash of the FOLDER, so `status()` always resolves one
  // whether or not the app is running — it names WHICH app, not whether one is
  // running. `_daemonKnownRunning` is the separate, actually-gating fact
  // (bring-up reads this, never engine_id's presence, which is always
  // truthy and so cannot tell "not running" from "running"). `_daemonProtocol`
  // is the folder's declared bring-up shape from that same status() payload
  // ("main" | "daemon" | null for a folder with no valid manifest) — it is
  // what lets `run()`/`call()` catch an author calling the wrong one of the
  // two for their folder instead of silently 404ing (a `daemon =` folder
  // under `run()`) or handing back a raw, unwrapped envelope (a `main =`
  // folder under `call()`).
  let _daemonEngineId = null;
  let _daemonKnownRunning = false;
  let _daemonProtocol = null;

  function _noteDaemonPayload(data, marksRunning) {
    if (data && data.engine_id) _daemonEngineId = data.engine_id;
    if (data && "protocol" in data) _daemonProtocol = data.protocol;
    if (marksRunning !== undefined) {
      // start()/restart() succeeding means ensure_background returned a live
      // child (both 502 on any spawn failure, so a 200 here IS "running");
      // stop() succeeding means the daemon is now definitely down.
      _daemonKnownRunning = marksRunning;
    } else if (data && typeof data.running === "boolean") {
      // status()'s own report of the live-child boolean.
      _daemonKnownRunning = data.running;
    }
  }

  // A page must not START a background daemon merely by being rendered
  // (D507, SPEC.md §46) — a card thumbnail or hover peek mounts `entry_html`
  // live in a sandboxed iframe with scripts running (AppPreviewCard.tsx), and
  // a `start()` in a page's boot path would install a live daemon on a
  // scroll-by or a hover, no click required. This is checkable HERE because
  // the flag reaches this exact frame reliably: `thumbFrame`/`withPreviewFlag`
  // stamp `_preview=1` onto the `/render?path=...` URL that IS this frame's
  // own `src` (fused_render/server/routers/render.py echoes it straight back
  // as the served document's own location), and `IS_THUMBNAIL` above already
  // climbs same-origin ancestors for the nested case. `start()`/`restart()`
  // obviously spawn; `call()` and `run()` are in scope too — both bring the
  // daemon up transparently when not known running, and even set aside
  // that, engine_forward.py's `_forward` heals a dead-but-running child back
  // to life on ANY proxied call, so a preview render that calls either
  // against an app some other session already started can resurrect its
  // daemon exactly like `start()` would. `stop()` and `setAutostart()` are
  // gated the same way, NOT left
  // open (D508): a card thumbnail mounts `entry_html` live in a sandboxed
  // iframe with `allow-scripts`, so an app whose init path calls
  // `fused.daemon.stop()` (or flips autostart) would change a real user's
  // daemon state just because its card scrolled past or was hovered —
  // `setAutostart(true)` is worse than the old enable bug this guard exists
  // for in the first place, because it survives a server restart. `status()`
  // is the one method deliberately left open (read-only — and the pattern
  // the rejection below points authors at).
  function _daemonRejectPreview(method) {
    return Promise.reject(new Error(
      `fused.daemon.${method}: refused — this page is rendering as a preview ` +
      "thumbnail (a card peek or hover, not a real open), and a page must " +
      "never start a background daemon just by being displayed or hovered. " +
      "Call fused.daemon.status() on load to read state, and call " +
      "start()/restart() only from an explicit user action, e.g. a " +
      "button's click handler."
    ));
  }

  // The open gate's refusal (docs/CONTRIB_LOOP.md §18.4 B4): a Community copy
  // Fused blocked — hard, or soft and not said yes to yet — answers 423
  // `{blocked: {level, reason, what_to_do, …}}` on every run door (`/api/run`,
  // its socket, the background start/restart). The page gets one Error whose
  // message is the plain sentence, never a bare "undefined" or an HTTP code:
  // `type: "blocked"`, `status: 423`, and the facts on `.blocked`.
  function blockedError(blocked) {
    const b = blocked && typeof blocked === "object" ? blocked : {};
    const reason = typeof b.reason === "string" ? b.reason.trim() : "";
    const todo = typeof b.what_to_do === "string" ? b.what_to_do.trim() : "";
    const head = b.level === "soft"
      ? "This app waits for your OK before it runs"
      : "This app is blocked by Fused";
    let message = reason ? head + ": " + reason : head + ".";
    if (todo) message += " " + todo;
    if (b.level === "soft") message += " Open its app page and choose Open anyway to use it.";
    const err = new Error(message);
    err.type = "blocked";
    err.status = 423;
    err.blocked = b;
    return err;
  }

  function _daemonPost(path, marksRunning, extraBody) {
    return fetch(path, {
      method: "POST",
      headers: callHeaders({ "Content-Type": "application/json", "X-Fused": "1" }),
      body: JSON.stringify(Object.assign({ html: ownQuery("path") }, extraBody || {})),
    }).then((res) =>
      res.json().then((data) => {
        if (!res.ok) {
          // A failed start/restart/setAutostart is not a state change either
          // way — the daemon's actual state is whatever it already was, so
          // only note the engine_id (still useful for status()), never
          // marksRunning.
          _noteDaemonPayload(data, undefined);
          if (res.status === 423 && data && data.blocked) throw blockedError(data.blocked);
          const err = new Error((data && data.error) || `${path} failed`);
          throw err;
        }
        _noteDaemonPayload(data, marksRunning);
        return data;
      })
    );
  }

  function daemonStatus() {
    const html = encodeURIComponent(ownQuery("path") || "");
    return fetch(`/api/apps/background/status?html=${html}`).then((res) =>
      res.json().then((data) => {
        if (!res.ok) {
          const err = new Error((data && data.error) || "app status failed");
          throw err;
        }
        _noteDaemonPayload(data);
        return data;
      })
    );
  }

  function daemonStart() {
    if (IS_THUMBNAIL) return _daemonRejectPreview("start");
    return _daemonPost("/api/apps/background/start", true);
  }

  function daemonStop() {
    if (IS_THUMBNAIL) return _daemonRejectPreview("stop");
    return _daemonPost("/api/apps/background/stop", false);
  }

  function daemonRestart() {
    if (IS_THUMBNAIL) return _daemonRejectPreview("restart");
    return _daemonPost("/api/apps/background/restart", true);
  }

  function daemonSetAutostart(autostart) {
    if (IS_THUMBNAIL) return _daemonRejectPreview("setAutostart");
    return _daemonPost("/api/apps/background/autostart", undefined,
                       { autostart: !!autostart });
  }

  // Shared bring-up-then-POST mechanics behind both `call()` and `run()`:
  // learn engine_id/protocol/running from one status() fetch when nothing is
  // cached yet, bring the daemon up when it isn't known running (a page's
  // first-ever call, or an app the idle reaper retired since the last poll),
  // then POST to the proxy path and hand back the raw response. Carries NO
  // protocol check — that is each public method's own job, applied before
  // delegating here, so that `run()`'s internal use of this helper can never
  // reject itself against `run()`'s own check.
  function _daemonProxyPost(path, body) {
    const doPost = () =>
      fetch(`/api/engines/${_daemonEngineId}/proxy/${String(path).replace(/^\/+/, "")}`, {
        method: "POST",
        headers: callHeaders({ "Content-Type": "application/json", "X-Fused": "1" }),
        body: JSON.stringify(body || {}),
      }).then((res) => res.json().then((data) => ({ data, httpOk: res.ok })));

    const ready = _daemonEngineId !== null ? Promise.resolve() : daemonStatus();
    const bringUp = ready.then(() => (_daemonKnownRunning ? null : daemonStart()));
    return bringUp.then(() =>
      doPost().then(({ data, httpOk }) => {
        if (!httpOk) {
          const err = new Error((data && data.error) ||
                                `fused.daemon: proxy call to ${path} failed`);
          throw err;
        }
        return data;
      })
    );
  }

  function _daemonWrongProtocolError(method, declared, wantMethod, wantArgs) {
    return new Error(
      `fused.daemon.${method}: refused — this folder declares \`${declared} =\` ` +
      (declared === "daemon"
        ? "and serves its own routes; use "
        : "and the shipped worker serves exactly one route; use ") +
      `fused.daemon.${wantMethod}(${wantArgs}) instead.`
    );
  }

  function daemonCall(path, body) {
    if (IS_THUMBNAIL) return _daemonRejectPreview("call");
    // Nothing cached yet — learn the folder's declared protocol from one
    // status() fetch before deciding, same round trip _daemonProxyPost would
    // need anyway.
    const ready = _daemonEngineId !== null ? Promise.resolve() : daemonStatus();
    return ready.then(() => {
      if (_daemonProtocol === "main") {
        return Promise.reject(
          _daemonWrongProtocolError("call", "main", "run", "params")
        );
      }
      return _daemonProxyPost(path, body);
    });
  }

  // Fields that count as "the daemon's state changed" for watch()'s diff.
  // `running`/`autostart` are the two facts a page's UI actually reflects
  // (a switch, a checkbox); `pid`/`version` catch a restart that leaves
  // `running` true throughout (a crash-and-resurrect, or an explicit
  // restart() from elsewhere) — a page that cached a stale engine call
  // target wants to know that happened too. `engine_id` is deliberately
  // excluded: it is a hash of the FOLDER, stable for the page's whole
  // lifetime, and would never fire on its own.
  const DAEMON_WATCH_FIELDS = ["running", "autostart", "pid", "version"];

  function _daemonStatusChanged(a, b) {
    if (!a || !b) return true;
    for (let i = 0; i < DAEMON_WATCH_FIELDS.length; i++) {
      const f = DAEMON_WATCH_FIELDS[i];
      if (a[f] !== b[f]) return true;
    }
    return false;
  }

  function daemonWatch(callback) {
    if (typeof callback !== "function") {
      throw new TypeError("fused.daemon.watch: callback must be a function");
    }

    // Preview guard (D507/D508's rationale, applied to a READ-only method):
    // watch() is status() underneath, and status() is the one fused.daemon
    // method a thumbnail may legitimately call — but a live poll loop plus
    // two page-level listeners have no business running in a sandboxed
    // preview iframe that gets mounted and unmounted on every hover. Do the
    // one status() read a thumbnail is allowed, hand it to the caller, and
    // return an unsubscribe that has nothing to clean up.
    if (IS_THUMBNAIL) {
      daemonStatus().then(callback).catch(function () {});
      return function unsubscribe() {};
    }

    let last = null;
    let timer = null;

    function poll() {
      return daemonStatus().then(function (data) {
        if (_daemonStatusChanged(last, data)) {
          last = data;
          callback(data);
        } else {
          last = data;
        }
      }).catch(function () {
        // A failed status() read (offline, server restarting) must not kill
        // the watch loop or spam the callback with an error it didn't ask
        // for — skip this tick, the next poll or focus/visibility event
        // tries again.
      });
    }

    // 5s: fast enough that quitting from the tray reads as "immediate" to a
    // human glancing at a foregrounded tab, slow enough to be free — status()
    // is a single in-memory dict read plus one Popen.poll() server-side (no
    // folder walk, no toml parse, see the endpoint's own docstring), and this
    // only ever runs while the tab is visible in the first place.
    const POLL_MS = 5000;

    function stopTimer() {
      if (timer !== null) {
        clearInterval(timer);
        timer = null;
      }
    }

    function startTimerIfVisible() {
      stopTimer();
      if (document.visibilityState === "visible") {
        timer = setInterval(poll, POLL_MS);
      }
    }

    function onVisibilityChange() {
      if (document.visibilityState === "visible") {
        poll();
      }
      startTimerIfVisible();
    }

    function onFocus() {
      poll();
    }

    document.addEventListener("visibilitychange", onVisibilityChange);
    window.addEventListener("focus", onFocus);
    poll();
    startTimerIfVisible();

    return function unsubscribe() {
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("focus", onFocus);
      stopTimer();
    };
  }

  function settleRun(data, installed, pyPath, ownPath, retry) {
    if (data.stdout) {
      console.log("[python]", data.stdout);
    }
    // Watch the executed file for auto-reload, even on failure (LR-2): a
    // broken py that gets fixed must still trigger a reload. Read before
    // the ok check so it's recorded either way.
    if (data.resolved_py) watchPath(data.resolved_py);
    // Watch the project's MANIFEST too, so fixing a dependency reloads the page
    // the same way fixing the .py does. Without it the only feedback for "I
    // added the package it asked for" is the same error overlay, still up, with
    // nothing saying a reload is needed. Server-supplied (engine.py puts it in
    // `needs_install`) rather than joined client-side, because the project root
    // is the server's answer and the path separator is the server's platform.
    if (data.needs_install && data.needs_install.pyproject) {
      watchPath(data.needs_install.pyproject);
    }
    // `IS_THUMBNAIL` already gates every `fused.daemon.*` call
    // (`_daemonRejectPreview`, above) on the same principle — a picture of the
    // page must not act like the page — and an install is the same case: a
    // preview card boots the real `entry_html` in a sandboxed iframe purely to
    // paint it (`AppPreviewCard.tsx`, hover included), and that boot must never
    // reach `/api/env/install`, mount a row, or poll progress. Skipping
    // `shouldInstall` here — rather than checking `IS_THUMBNAIL` inside it —
    // means a preview's `needs_install` falls straight to the `!data.ok` branch
    // below and rejects with the server's own verbatim message, the same
    // rejection shape every other run failure already produces and every
    // caller already catches. Nothing here starts a chain that could throw
    // unhandled: `installEnv` (and everything downstream of it) is simply
    // never called.
    if (!IS_THUMBNAIL && shouldInstall(data.needs_install, installed)) {
      installed.add(data.needs_install.key);
      return installEnv(data.needs_install, pyPath, ownPath).then(retry);
    }
    // The open gate's 423 (a blocked Community copy): no `ok`, no `error`,
    // just the block — said as its sentence, the same over the socket and
    // the POST (the socket strips `status`, so the body is the signal).
    if (data.blocked && data.ok === undefined) throw blockedError(data.blocked);
    if (!data.ok) {
      const err = new Error(data.error && data.error.message);
      err.type = data.error && data.error.type;
      err.traceback = data.error && data.error.traceback;
      // The fix this error names (fused_render/fixes.py), for the overlay's
      // button. Absent on almost every error — a page's own bug has none.
      if (data.error && data.error.fix) err.fix = data.error.fix;
      err.stdout = data.stdout;
      throw err;
    }
    return data.result;
  }

  // `run(params)` is the shipped-worker convenience over the same
  // `_daemonProxyPost` mechanics `call()` uses: a `main =` daemon speaks
  // exactly one route, POST /call with the raw params object as the body,
  // answering the same {ok, result, error, stdout, resolved_py} envelope
  // runPython does — so `run` unwraps that envelope the way runPython does,
  // instead of handing back the raw proxy response `call` gives a
  // `daemon =` author talking to their own routes.
  function daemonRun(params) {
    if (IS_THUMBNAIL) return _daemonRejectPreview("run");
    // Nothing cached yet — learn the folder's declared protocol from one
    // status() fetch before deciding, same round trip _daemonProxyPost would
    // need anyway. Bring-up itself (spawning on the first call, re-warming
    // after the idle reaper retires it) lives entirely in _daemonProxyPost
    // now — run() adds nothing on top of it besides its own protocol check
    // and the envelope unwrap `call()` deliberately leaves raw.
    const post = () => {
      const ready = _daemonEngineId !== null ? Promise.resolve() : daemonStatus();
      return ready.then(() => {
        if (_daemonProtocol === "daemon") {
          return Promise.reject(
            _daemonWrongProtocolError("run", "daemon", "call", "path, body")
          );
        }
        return _daemonProxyPost("/call", params || {});
      });
    };
    const installed = new Set();
    const handle = (data) =>
      settleRun(data, installed, data.needs_install && data.needs_install.py,
        ownQuery("path"), () => post().then(handle));
    return post().then(handle);
  }

  const daemon = {
    status: daemonStatus,
    start: daemonStart,
    stop: daemonStop,
    restart: daemonRestart,
    setAutostart: daemonSetAutostart,
    call: daemonCall,
    run: daemonRun,
    watch: daemonWatch,
  };

  // Synchronous URL of the raw-bytes endpoint for a file — for <img>/<embed>
  // src, "open raw" links, etc. A RELATIVE path is resolved page-relative
  // (SPEC RH-1): we pass the page's own absolute path as `base` and the server
  // joins them (the same contract runPython uses via `html`), so a page can say
  // fused.rawUrl("data/x.json") and have it work here AND, when hosted, resolve
  // against the bundle's _asset route by the same key. An absolute path needs no
  // base and is sent unchanged.
  function rawUrl(path) {
    // A snapshot's <img>/<embed>/download URL points at the extracted tree,
    // not the live working copy — see rewritePath.
    const target = rewritePath(path);
    let url = "/api/fs/raw?path=" + encodeURIComponent(target);
    if (path && path[0] !== "/") {
      const ownPath = new URLSearchParams(window.location.search).get("path");
      if (ownPath) url += "&base=" + encodeURIComponent(ownPath);
    }
    return url;
  }

  // Fetch file metadata (same shape as /api/fs/stat). Rejects with an Error
  // carrying the server's message, mirroring runPython's rejection style.
  //
  // Chained off `snapshotReady` (finding B1): the fallback resolve path can
  // still be in flight when `stat` is called, and stat-ing the LIVE path
  // instead of the extracted one would report writable/size/mtime for the
  // wrong era of the file.
  function stat(path) {
    return snapshotReady.then(() => {
      const target = rewritePath(path);
      return fetch("/api/fs/stat?path=" + encodeURIComponent(target), { headers: callHeaders() })
        .then((res) => res.json().then((data) => ({ res, data })))
        .then(({ res, data }) => {
          if (!res.ok) throw new Error((data && data.error) || "HTTP " + res.status);
          // `writable`/`size`/`mtime`/`templates` all correctly describe the
          // EXTRACTED file already (a real stat of a real file — no client-side
          // patching needed, unlike the deleted `_rev` design's revStat, which
          // had to fake these fields over a live stat because there was no real
          // file on disk to ask). Only `path` is an implementation detail of the
          // snapshot cache: a caller asked about the LIVE path and every other
          // stat echoes back exactly what it was asked about.
          if (target !== path) data.path = path;
          return data;
        });
    });
  }

  // Read a file's text via the raw endpoint.
  // NOTE (call log): readFile is attributed because it fetches, so the server
  // sees the headers. rawUrl() is SYNCHRONOUS and returns a URL string that
  // usually lands in an <img>/<embed> src — the browser issues that request
  // with no way to attach a header, so element-src reads are NOT in the call
  // log. Deliberate: adding a `_page` query param instead would change every
  // raw URL (cache keys, and the hosted runtime's bundle-key resolution in
  // docs/EXPORT.md), which is not worth it for one route's attribution.
  // Chained off `snapshotReady` before ever calling the SYNCHRONOUS `rawUrl`
  // (finding B1, the headline case: a template's boot-time
  // `fused.readFile(fused.params.get("_file"))` runs synchronously right
  // after this script, i.e. essentially always before the fallback resolve's
  // network round trip could complete — so a pane opened at commit X used to
  // render today's file for that entire window). In the primary (precomputed
  // dir/app_dir) path `snapshotReady` is already resolved, so this costs
  // nothing beyond one microtask; the fallback path now genuinely waits.
  function readFile(path) {
    return snapshotReady.then(() =>
      fetch(rawUrl(path), { headers: callHeaders() }).then((res) => {
        if (!res.ok) throw new Error("failed to read " + path + " (HTTP " + res.status + ")");
        return res.text();
      })
    );
  }

  // Write UTF-8 text to a file, returning the fresh stat object. opts:
  //   { expectedMtime } — optimistic lock; omit to write unconditionally.
  //   { create: true }  — create only if absent; an existing path rejects.
  // A 409 becomes an Error with `type: "conflict"` and the server's current
  // `mtime` attached, so callers can offer reload/overwrite. A read-only
  // refusal (403 {"error":"readonly"}) becomes `type: "readonly"` — the
  // backstop for templates that never checked stat().writable.
  //
  // `create` exists so "make this file if it isn't there" can be ONE call the
  // server decides, rather than stat-then-write with a window in between — the
  // markdown template's ghost-note create is exactly that, and stat-then-write
  // there meant a click on a note that already existed replaced it with a stub.
  // Its 409 is typed `"exists"`, not `"conflict"`: the two mean different
  // things (this one is "it is already there", the lock's is "it changed"), and
  // a caller that offers overwrite-anyway on a conflict must not offer it here.
  function writeFile(path, content, opts) {
    if (!snapshotWritable(path)) return snapshotRefusal("Saving");
    const payload = { path: path, content: content };
    if (opts && opts.expectedMtime !== undefined && opts.expectedMtime !== null) {
      payload.expected_mtime = opts.expectedMtime;
    }
    if (opts && opts.create) payload.create = true;
    const init = {
      method: "POST",
      headers: callHeaders({ "Content-Type": "application/json", "X-Fused": "1" }),
      body: JSON.stringify(payload),
    };
    // `keepalive`: the request outlives its document — a last write from a
    // pagehide handler (an editor frame being torn down with a dirty buffer)
    // would otherwise be aborted with the frame. Small bodies only (the
    // browser caps keepalive requests at 64 KB in flight).
    if (opts && opts.keepalive) init.keepalive = true;
    return fetch("/api/fs/write", init)
      .then((res) => res.json().then((data) => ({ res, data })))
      .then(({ res, data }) => {
        if (res.status === 409 && payload.create) {
          const err = new Error("file already exists");
          err.type = "exists";
          throw err;
        }
        if (res.status === 409) {
          const err = new Error("file changed on disk");
          err.type = "conflict";
          err.mtime = data && data.mtime;
          throw err;
        }
        if (res.status === 403 && data && data.error === "readonly") {
          const err = new Error("file is read-only");
          err.type = "readonly";
          throw err;
        }
        if (!res.ok) throw new Error((data && data.error) || "HTTP " + res.status);
        // The shell cannot see a write made from inside this frame (noteFsChanged).
        noteFsChanged();
        return data;
      });
  }

  // Write BYTES to a file, returning the fresh stat object. `blob` is a Blob or
  // File — the thing a paste/drop event hands you — and the bytes land on disk
  // unchanged, which writeFile cannot do: it takes UTF-8 text only, so a PNG
  // round-tripped through it comes back mangled.
  //
  // Multipart, not base64 in JSON: base64 inflates the payload by a third,
  // irrelevant for a screenshot and very relevant for a pasted video. The
  // FormData is handed to fetch WITHOUT a Content-Type header on purpose — the
  // browser generates `multipart/form-data; boundary=…`, and setting the header
  // by hand drops the boundary and makes the body unparseable.
  //
  // Like writeFile, a read-only refusal (403 {"error":"readonly"}) becomes
  // `type: "readonly"` so callers branch on the type, not the message. There is
  // no optimistic lock and no `create`: a freshly pasted blob has no prior
  // version to conflict with.
  function uploadFile(path, blob) {
    if (!snapshotWritable(path)) return snapshotRefusal("Uploading");
    const form = new FormData();
    form.append("path", path);
    form.append("file", blob);
    return fetch("/api/fs/upload", {
      method: "POST",
      headers: callHeaders({ "X-Fused": "1" }),
      body: form,
    })
      .then((res) => res.json().then((data) => ({ res, data })))
      .then(({ res, data }) => {
        if (res.status === 403 && data && data.error === "readonly") {
          const err = new Error("file is read-only");
          err.type = "readonly";
          throw err;
        }
        if (!res.ok) throw new Error((data && data.error) || "HTTP " + res.status);
        noteFsChanged();
        return data;
      });
  }

  // Create a single directory, returning its stat object. Parents are NOT
  // auto-created (the server's contract, not this wrapper's).
  //
  // An existing path is typed `"exists"`, matching writeFile's create-409 and
  // for the same reason: "it is already there" is a different fact from "it
  // changed", and an ensure-this-directory caller wants to treat it as success.
  function mkdir(path) {
    if (!snapshotWritable(path)) return snapshotRefusal("Creating a directory");
    return fetch("/api/fs/mkdir", {
      method: "POST",
      headers: callHeaders({ "Content-Type": "application/json", "X-Fused": "1" }),
      body: JSON.stringify({ path: path }),
    })
      .then((res) => res.json().then((data) => ({ res, data })))
      .then(({ res, data }) => {
        if (res.status === 409) {
          const err = new Error("directory already exists");
          err.type = "exists";
          throw err;
        }
        if (res.status === 403 && data && data.error === "readonly") {
          const err = new Error("directory is read-only");
          err.type = "readonly";
          throw err;
        }
        if (!res.ok) throw new Error((data && data.error) || "HTTP " + res.status);
        noteFsChanged();
        return data;
      });
  }

  // ---- shared by every fused.ai verb: abort handling -----------------------
  //
  // `opts.abortSignal` is the standard AbortSignal, the same one fetch takes
  // — no bespoke token. Aborting rejects the verb's promise with
  // .type === "cancelled" (the type the job-backed verbs already use for a ✕
  // in the download manager, so a page has one branch for both). The server
  // side stops too: a streaming /api/ai call stops on disconnect, a
  // non-streaming local one through /api/ai/cancel, and a job-backed verb
  // through the job's own cancel route — the same flag the manager's ✕ sets.
  function abortSignalOf(opts) {
    const s = opts && opts.abortSignal;
    return s && typeof s.aborted === "boolean" && typeof s.addEventListener === "function"
      ? s : null;
  }
  function cancelledError(what, jobId) {
    const err = new Error(what + " was cancelled");
    err.type = "cancelled";
    if (jobId) err.jobId = jobId;
    return err;
  }
  // "model_slot_conflict": two different models
  // are fighting over a capability's one resident slot and the server has
  // stopped auto-evicting between them. Carrying the competing models and
  // the held state through is what lets a caller offer the same choice the
  // AI Models page does, instead of just surfacing the message — every
  // request-path verb that turns a 409 into a thrown Error (`fused.ai.text`,
  // `.embed`, `.decide`) calls this on its way out so none of them drift
  // from the others field by field.
  function copyConflictFields(err, error) {
    if (!error || error.type !== "model_slot_conflict") return;
    err.capability = error.capability;
    err.models = error.models;
    err.resident = error.resident;
    err.held = error.held;
  }
  // fetch rejects an aborted request with a DOMException named AbortError;
  // this is the one place that name is translated into the bridge's own type.
  function rethrowAbort(what) {
    return (e) => {
      if (e && e.name === "AbortError") throw cancelledError(what);
      throw e;
    };
  }
  // The one result frame (D632) the three job-backed verbs assemble client
  // side from the started reply + the record — the server's `/api/ai` and
  // `/api/ai/embed` build the identical shape in `common.ai_result`.
  function resultFrame(payload, f) {
    const meta = {};
    Object.keys(f.metadata || {}).forEach((k) => {
      if (f.metadata[k] !== undefined) meta[k] = f.metadata[k];
    });
    return {
      provider: f.provider || "local",
      finishReason: f.finishReason || "stop",
      warnings: f.warnings || [],
      usage: f.usage === undefined ? null : f.usage,
      // Seconds, Z — the server's format (`common.ai_result`), so the field
      // reads the same on every verb.
      response: { id: f.id || null, modelId: f.modelId,
                  timestamp: new Date().toISOString().replace(/\.\d{3}Z$/, "Z") },
      providerMetadata: { [f.provider || "local"]: meta },
      ...payload,
    };
  }
  // A transcript segment as the file stores it -> as the frame speaks it
  // (the AI SDK's {text, startSecond, endSecond}; `speaker` and `words` ride
  // along, the words renamed the same way).
  function frameSegment(s) {
    if (!s || typeof s !== "object") return s;
    const { start, end, words, ...rest } = s;
    const out = { ...rest, startSecond: start, endSecond: end };
    if (Array.isArray(words)) {
      out.words = words.map((w) => ({ word: w.word, startSecond: w.start, endSecond: w.end }));
    }
    return out;
  }
  // Starting a job-backed verb. The start POST is NOT passed the signal: an
  // abort that interrupted it could leave a job running whose id the page
  // never received — orphaned work nobody can cancel. So the signal is
  // checked before, the POST runs to completion, and an abort that landed
  // meanwhile cancels the job BY ID (`addEventListener("abort")` does not
  // fire for an already-aborted signal, so that window is handled here). A
  // 200 with no jobId is an error, not a watch on `undefined` that never
  // settles.
  function startJob(path, body, signal, what) {
    if (signal && signal.aborted) return Promise.reject(cancelledError(what));
    return aiPost(path, body).then((started) => {
      if (!started || typeof started.jobId !== "string" || !started.jobId) {
        const err = new Error(path + " replied with no jobId");
        err.type = "ai_error";
        throw err;
      }
      if (signal && signal.aborted) {
        cancelJob(started.jobId);
        throw cancelledError(what, started.jobId);
      }
      return started;
    });
  }
  function cancelJob(jobId) {
    return fetch("/api/jobs/" + encodeURIComponent(jobId) + "/cancel", {
      method: "POST",
      headers: callHeaders({ "X-Fused": "1" }),
    }).catch(() => {});
  }

  // fused.ai.text — ask an AI model: the shell runs the claude (Claude Code)
  // CLI locally, or a resident local model (server/ai.py /api/ai). Resolves
  // with {text, model, usage, provider, finishReason, warnings}; rejects with
  // an Error carrying
  // `.type` ("bad_request" | "ai_unavailable" | "ai_error" | "timeout"),
  // mirroring runPython's rejection style. ONE options object, like every
  // other verb on `fused.ai` — the prompt is a field:
  //   { prompt, provider: "local"|"claude", systemPrompt, model,
  //     effort: "low"|"medium"|"high"|"xhigh", onChunk }
  // effort defaults to low = no extended thinking (fast, cheap); medium+
  // enables Claude Code's own effort/thinking semantics.
  // onChunk(text) opts the call into streaming: it fires per text delta as
  // the model produces it, and the promise still resolves with the same
  // {text, model, usage} at the end. Without it the request/response is the
  // plain JSON exchange it always was.
  // No latest-wins channel: an AI call is never a scrub, and cancelling a
  // half-billed completion buys nothing — calls run fully concurrent.
  function aiText(opts) {
    opts = opts || {};
    // Closed envelope (D413's rule, D633): an option this verb does not have
    // is a 400 here, before any request — the same check the other four
    // verbs already run, so a `systemprompt` typo cannot silently do nothing.
    // Checked BEFORE `prompt`, like the others: a call with both an unknown
    // option and a missing prompt must learn about the option, or "add a
    // prompt" fixes the visible error and lands the same typo again.
    const textKeys = ["prompt", "provider", "model", "systemPrompt", "effort", "history",
                      "raw", "images", "temperature", "maxTokens", "topP", "thinking",
                      "tools"];
    const textUnknownErr = rejectUnknownOptions(opts, textKeys, ["onChunk", "abortSignal"], "fused.ai.text");
    if (textUnknownErr) return Promise.reject(textUnknownErr);
    const prompt = opts.prompt;
    if (typeof prompt !== "string" || !prompt.trim()) {
      const err = new Error("fused.ai.text({prompt}): prompt must be a non-empty string");
      err.type = "bad_request";
      return Promise.reject(err);
    }
    const body = { prompt: prompt };
    // Which tier serves the call: "local" (weights on this machine) or
    // "claude" (the Claude Code CLI). A SEPARATE field, not a prefix on the
    // model string — the model id is the model's own name and stays so.
    // Omitted, the server infers the tier from the model's shape, which is
    // unambiguous while the two tiers' namespaces cannot overlap; the field
    // exists now so a third tier (a hosted gateway, whose ids look like repo
    // ids) is an added value rather than a new wire key.
    if (opts.provider !== undefined) body.provider = opts.provider;
    if (opts.systemPrompt !== undefined) body.systemPrompt = opts.systemPrompt;
    if (opts.model !== undefined) body.model = opts.model;
    if (opts.effort !== undefined) body.effort = opts.effort;
    // Prior turns, for a caller holding a conversation. `prompt` stays the
    // thing being asked NOW, so adding history changes no existing call.
    // Local models only — the Claude path is one invocation with no
    // conversation to resume, and says so rather than answering a follow-up as
    // if it were the first question.
    if (opts.history !== undefined) body.history = opts.history;
    // Raw continuation — the text goes to the model verbatim, with no chat
    // template around it. A base model continuing your paragraph, rather than
    // an assistant answering it. Local models only, for the same reason as
    // history: only something that OWNS the chat template can decline to apply
    // one, so the Claude path refuses this rather than quietly ignoring it.
    if (opts.raw !== undefined) body.raw = opts.raw;
    // A base image (or several) for a vision-language local model, on THIS
    // turn only — absolute paths, never bytes (fused-render's own rule: an
    // image travels as a path on the wire). Local models only, for the same
    // reason as history and raw: the Claude CLI has no notion of an
    // attachment, so it refuses this rather than silently answering as if
    // nothing had been sent.
    if (opts.images !== undefined) {
      body.images = opts.images;
      // Page-relative, like every other file input on fused.ai (RH-1, D633):
      // the page's own `?path=` rides along as `base` so "shot.png" means
      // "beside this page". Only sent when there is something to resolve.
      const ownPath = new URLSearchParams(window.location.search).get("path");
      if (ownPath) body.base = ownPath;
    }
    // Sampling. Local models only, like history and raw — the Claude CLI
    // exposes no sampling knobs, so these are refused there rather than
    // dropped. camelCase on the wire too (D633) — the worker's snake_case is
    // the server's business, not the page's.
    if (opts.temperature !== undefined) body.temperature = opts.temperature;
    if (opts.maxTokens !== undefined) body.maxTokens = opts.maxTokens;
    if (opts.topP !== undefined) body.topP = opts.topP;
    // Tri-state (D886): unset/true/false, so this must not collapse a caller's
    // explicit `false` into "not sent" the way `!== undefined` on the others
    // already avoids for `0`-valued sampling knobs. Local models only, like
    // every other tunable above — a non-local tier warns rather than 400s
    // (`server/ai.py`'s `_unsupported`), it does not need the key withheld.
    if (opts.thinking !== undefined) body.thinking = opts.thinking;
    const onChunk = typeof opts.onChunk === "function" ? opts.onChunk : null;
    if (onChunk) body.stream = true;
    const signal = abortSignalOf(opts);
    if (signal && signal.aborted) return Promise.reject(cancelledError("the AI call"));
    // Best-effort server-side stop on abort. A streaming call is stopped by
    // the disconnect itself; a NON-streaming local generation is not — the
    // relay's thread would run to completion for a reply nobody reads — so
    // the capability-wide cancel is asked for too. One resident text model
    // means the generation in flight is this one; on the Claude tier the
    // route answers false and nothing happens.
    //
    // Scoped three ways so it cannot stop somebody else's generation: only a
    // NON-streaming call (a stream is stopped by its own disconnect), only
    // one that will land on the local tier (the same shape rule the server
    // applies when `provider` is omitted — a Claude call has nothing to
    // cancel there, and posting would hit whatever local generation another
    // page has in flight), and only while THIS call is unsettled — the
    // listener is removed once it resolves or rejects, so a reused signal
    // aborted later does not reach back.
    const looksLocal = body.provider === "local"
      || (body.provider === undefined && typeof body.model === "string"
          && (body.model.indexOf("/") !== -1 || /\.gguf$/i.test(body.model)));
    // The apple tier has the same non-streaming exposure and its own cancel
    // (the helper is asked by request id, there is no resident worker), so
    // the route is told which tier to stop. Pinned-id inference restated
    // here because the abort listener cannot wait for the server's answer.
    const looksApple = body.provider === "apple"
      || (body.provider === undefined && body.model === "afm-text");
    const wantsServerCancel = !!signal && !onChunk && (looksLocal || looksApple);
    const onAbort = () => {
      aiPost("/api/ai/cancel", looksApple ? { provider: "apple" } : {}).catch(() => {});
    };
    if (wantsServerCancel) signal.addEventListener("abort", onAbort, { once: true });
    const settle = (promise) => wantsServerCancel
      ? promise.finally(() => signal.removeEventListener("abort", onAbort))
      : promise;
    const req = fetch("/api/ai", {
      method: "POST",
      headers: aiRequesterHeaders(callHeaders(
        { "Content-Type": "application/json", "X-Fused": "1" })),
      body: JSON.stringify(body),
      signal: signal || undefined,
    }).catch(rethrowAbort("the AI call"));
    function fail(error) {
      const err = new Error(error && error.message);
      err.type = error && error.type;
      // A local model that is not resident yet answers 409 with the id of the
      // load this call just started (SPEC AI-5). Carrying it through is what
      // lets a caller show that download rather than just reporting a failure.
      if (error && error.jobId) err.jobId = error.jobId;
      // The screen that fixes the cause (fixes.py: an agent CLI missing or
      // signed out) — the overlay's button, and a caller's own if it wants.
      if (error && error.fix) err.fix = error.fix;
      // UNLIKE "model_loading", a "model_slot_conflict" is terminal — it is
      // never followed by a load that will eventually finish, so a caller
      // must not retry it the way it retries "model_loading".
      copyConflictFields(err, error);
      throw err;
    }
    if (!onChunk) {
      // The body read is abortable too — an abort that lands while the
      // completion is still downloading must still read as `cancelled`.
      return settle(req
        .then((res) => res.json().catch(rethrowAbort("the AI call")))
        .then((data) => {
          if (!data.ok) fail(data.error);
          return data.result;
        }));
    }
    // Streaming: the body is NDJSON — {"type":"chunk","text"} lines, then a
    // terminal {"type":"done"}. A chunk may split across read() boundaries,
    // so buffer and cut on newlines. Errors BEFORE the stream starts arrive
    // as ordinary non-200 JSON; after, as an ok:false done frame.
    return settle(req.then((res) => {
      const ct = (res.headers.get("Content-Type") || "").indexOf("x-ndjson");
      if (!res.ok || ct === -1) {
        return res.json().catch(rethrowAbort("the AI call")).then((data) => fail(data && data.error));
      }
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      let finished = null;
      function handleLine(line) {
        if (!line.trim()) return;
        const frame = JSON.parse(line);
        if (frame.type === "chunk") onChunk(frame.text);
        else if (frame.type === "done") finished = frame;
      }
      function pump() {
        return reader.read().then(({ done, value }) => {
          if (done) {
            if (buffer) handleLine(buffer);
            if (!finished) fail({ type: "ai_error", message: "stream ended without a done frame" });
            if (!finished.ok) fail(finished.error);
            return finished.result;
          }
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split("\n");
          buffer = lines.pop();
          lines.forEach(handleLine);
          return pump();
        }, rethrowAbort("the AI call"));
      }
      return pump();
    }));
  }

  // ---- background jobs / the download manager (SPEC §36, D244) --------------
  //
  // A page that starts work outliving the call that started it — a model
  // download, a checkpoint pull, a generation running for minutes — reports it
  // here, and the shell draws ONE download manager for every page's work at the
  // foot of the notification stack. Before this, each such page drew its own
  // progress bar inside itself, so an 8GB download became invisible the moment
  // you navigated away from the page that started it.
  //
  //   const job = fused.trackJob({ title: "FLUX.2-klein-4B", kind: "download",
  //                           unit: "bytes", cancellable: true });
  //   job.update({ done: 1.2e9, total: 8.1e9, detail: "transformer.gguf" });
  //   if (job.cancelRequested) stopTheWork();      // set from the manager's ✕
  //   job.finish("Downloaded");                    // or .fail(err) / .cancelled()
  //
  // Reporting is DECORATION, never the work itself: every method here is
  // fire-and-forget and no rejection escapes. A page whose progress reports all
  // fail must still download the model — so a failed POST is swallowed, and
  // `update()` resolves with the last record it managed to store rather than
  // rejecting. The one thing a caller reads back is `cancelRequested`.
  //
  // Cancellation is a REQUEST the page honors, not something the shell can do:
  // only the page knows what "stop" means for its work (the examples call their
  // own `action: "cancel"` data-file entry point). The manager's ✕ sets the
  // flag; the page sees it in the reply to the tick it was going to send
  // anyway, which is why `update()` resolves with the record.
  const JOB_STATE_RUNNING = "running";

  function newJobId() {
    // Page-scoped uniqueness is not enough — two tabs on the same page report
    // into one registry — so this is a random token, not a counter.
    return "j" + Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
  }

  // Nudge every other same-origin document that the job list moved, so the
  // shell's manager appears at the instant a download starts rather than on its
  // next idle poll. The `storage` event fires in every same-origin browsing
  // context EXCEPT the one that wrote — which is exactly the shape here (an
  // iframe writes, the shell listens), and the same mechanism the appearance
  // theme already converges through. Purely an optimisation: the shell polls
  // /api/jobs regardless, so a browser that drops the event is only slower to
  // notice, never wrong. Called from `trackJob`'s `send()` for client-reported
  // jobs, and from the env-install path's `tryInstall` (its row is created
  // server-side, but the POST that triggers that is still this same-origin
  // page's own JS, so it can ping just the same). Must stay in sync with
  // frontend's lib/jobs.ts.
  const JOB_PING_KEY = "fused-render:jobs-ping";

  function pingJobs() {
    try {
      localStorage.setItem(JOB_PING_KEY, String(Date.now()));
    } catch (e) {
      /* private mode / disabled storage — the shell's poll still covers it */
    }
  }

  function postJob(body, onReject) {
    return fetch("/api/jobs", {
      method: "POST",
      headers: callHeaders({ "Content-Type": "application/json", "X-Fused": "1" }),
      body: JSON.stringify(body),
      // The last report of a page being torn down is the one that matters most
      // (it is what turns a row from "running" into "cancelled" rather than
      // leaving it to time out as stalled), and that report is issued from an
      // unload path where an ordinary fetch is killed with the document.
      keepalive: true,
    })
      .then((res) =>
        res.json().then((data) => {
          if (res.ok) return data;
          // A REJECTED report (a malformed id, a missing title) is an authoring
          // mistake, and silence would leave the author with a page that works
          // and a manager that never shows it. Said once per job — a poll loop
          // would otherwise print the same line every 1.5s — and still not
          // thrown: a bad progress report must not break the download.
          onReject((data && data.error) || "HTTP " + res.status);
          return null;
        })
      )
      // A transport failure (the app quitting under a page mid-report) is not
      // an authoring mistake and stays quiet.
      .catch(() => null);
  }

  function trackJob(spec) {
    spec = spec || {};
    const id = spec.id ? String(spec.id) : newJobId();
    // Mirrors the last record the server confirmed, so `cancelRequested` and
    // `state` can be read synchronously between ticks.
    let last = null;
    let settled = false;
    let warned = false;
    // Reports are SERIALIZED, not just fired: they are deltas (only the keys
    // present are applied), so two in flight at once can land out of order and
    // an older `done` can overwrite a newer one — a bar that walks backwards.
    // Chaining costs nothing at a 1.5s tick and removes the race by
    // construction.
    let chain = Promise.resolve(null);

    function warnOnce(message) {
      if (warned) return;
      warned = true;
      console.warn("fused.trackJob(" + JSON.stringify(id) + "): " + message);
    }

    function send(fields) {
      // A settled job stops reporting. Without this a poll loop that runs one
      // extra tick after it saw "done" would flip the row back to running and
      // the manager would show a finished download as live again.
      if (settled && fields.state === undefined) return chain;
      const body = Object.assign({ id: id }, fields);
      chain = chain
        .then(() => postJob(body, warnOnce))
        .then((record) => {
          if (record && record.id === id) last = record;
          pingJobs();
          return last;
        });
      return chain;
    }

    const handle = {
      id: id,
      // Fire-and-forget by design; awaiting is optional and only ever needed to
      // read `cancelRequested` at a specific point.
      update: function (fields) {
        return send(fields || {});
      },
      finish: function (detail) {
        settled = true;
        return send({ state: "done", detail: detail === undefined ? "" : detail });
      },
      fail: function (message) {
        settled = true;
        // An Error, a rejected runPython (`.message` + `.traceback`), or a
        // plain string all reach here — take the most useful text of each
        // rather than stringifying an object into "[object Object]".
        const text =
          message && message.message
            ? message.message
            : message === undefined || message === null
              ? "failed"
              : String(message);
        return send({ state: "error", message: text });
      },
      cancelled: function () {
        settled = true;
        return send({ state: "cancelled" });
      },
    };

    // Read-only views of the last confirmed record. Properties rather than
    // methods because they are a value the page checks in a poll loop
    // (`if (job.cancelRequested) …`), and a getter cannot go stale the way a
    // copied boolean would.
    Object.defineProperty(handle, "cancelRequested", {
      get: function () {
        return !!(last && last.cancel_requested);
      },
    });
    Object.defineProperty(handle, "state", {
      get: function () {
        return last ? last.state : JOB_STATE_RUNNING;
      },
    });

    // The opening report. Everything the page passed except `id`, which is the
    // handle's own; `title` is required by the registry and a job with no title
    // is a row nobody can read, so name it here rather than let the first tick
    // fail server-side.
    send({
      title: spec.title || "Working…",
      detail: spec.detail || "",
      kind: spec.kind || "task",
      unit: spec.unit || "",
      done: spec.done === undefined ? null : spec.done,
      total: spec.total === undefined ? null : spec.total,
      cancellable: !!spec.cancellable,
      state: JOB_STATE_RUNNING,
    });

    return handle;
  }

  // --- Auto-reload (SPEC §13.3) ---------------------------------------------
  // This page watches a set of files via the SSE change feed; on any change it
  // reloads THIS frame (honest re-execution — we can't replay what the page did
  // with a python result). All reload logic lives here so every rendered page
  // (view, embed, standalone /render) gets it for free.
  let autoReloadEnabled = true;
  const watched = new Set();
  // fused.onFileChanged listeners: a page that opted OUT of reloading (the
  // code editor) but still wants to hear that a watched file moved, to fold
  // the new text into its live view instead of reloading over the cursor.
  // While any is registered the change socket stays open with reload off.
  const fileChangeListeners = new Set();
  let es = null;
  let started = false;       // watching begins on DOMContentLoaded (LR-5)
  let resubscribeTimer = null;
  let reloadTimer = null;

  // A call-log file (fused_render/calls.py) is excluded from the watch set:
  // viewing one APPENDS TO IT, because
  // reading it is itself a logged API call. A watcher would therefore reload,
  // re-read, append, and reload again — forever, on any viewer that doesn't opt
  // out (log_studio only does with Tail on; duckdb and tree not at all). Killing
  // the watch removes the loop at its source instead of suppressing the records,
  // and costs nothing: the viewers that want live updates poll, and they already
  // turn auto-reload off while doing so precisely so a reload cannot rebuild the
  // frame mid-poll. Prefix + suffix come from /api/config, so generic templates
  // need to know nothing about the call log.
  let callsDir = null;
  let callsSuffix = ".calls.jsonl";
  function isCallLog(p) {
    if (!p) return false;
    if (callsSuffix && p.slice(-callsSuffix.length) === callsSuffix) return true;
    return !!(callsDir && p.indexOf(callsDir + "/") === 0);
  }

  // callsDir/callsSuffix arrive from one memoized /api/config
  // fetch. The assignment lives INSIDE loadConfig's own promise chain, not in
  // startAutoReload's separate .then() below: startAutoReload only begins on
  // DOMContentLoaded (LR-5), but an inline template can reach loadConfig()
  // before that fires — whichever caller gets there first populates the
  // values exactly once, since configPromise is memoized.
  let configPromise = null;
  function loadConfig() {
    if (!configPromise) {
      configPromise = fetch("/api/config").then((res) => res.json()).then((cfg) => {
        if (cfg && typeof cfg.calls_dir === "string") callsDir = cfg.calls_dir;
        if (cfg && typeof cfg.calls_suffix === "string") callsSuffix = cfg.calls_suffix;
        return cfg;
      }).catch(() => ({}));
    }
    return configPromise;
  }

  function isUnwatchable(p) {
    return isCallLog(p);
  }

  function resubscribe() {
    // A reconnect timer may be pending (onclose below); a direct call must
    // cancel it or the stale timer would close and reopen the fresh socket.
    clearTimeout(resubscribeTimer);
    resubscribeTimer = null;
    if (es) {
      const old = es;
      es = null; // null first so old.onclose knows the close was deliberate
      old.close();
    }
    if ((!autoReloadEnabled && fileChangeListeners.size === 0) || watched.size === 0) return;
    const query = [...watched].map((p) => "path=" + encodeURIComponent(p)).join("&");
    // WebSocket, not EventSource (D74): SSE holds an HTTP/1.1 socket per open
    // pane and Chrome caps those at 6 per origin — a 6-pane panel starved
    // every later fetch (runPython hung forever). WS has its own, much larger
    // connection pool.
    const proto = window.location.protocol === "https:" ? "wss://" : "ws://";
    const sock = new WebSocket(proto + window.location.host + "/api/fs/events?" + query);
    es = sock;
    sock.onmessage = (ev) => {
      let data;
      try {
        data = JSON.parse(ev.data);
      } catch (e) {
        return;
      }
      if (data.keepalive) return;
      // Listeners first: a page that turned reloading off still hears the
      // change (the code editor rebases the disk text into its buffer).
      for (const cb of [...fileChangeListeners]) {
        try {
          cb({ path: data.path, mtime: data.mtime });
        } catch (e) {
          /* one listener's throw must not take the feed down */
        }
      }
      if (!autoReloadEnabled) return;
      // Any change (including deletion, mtime: null → LR-6) reloads after a
      // 300 ms debounce that coalesces bursts.
      clearTimeout(reloadTimer);
      reloadTimer = setTimeout(() => window.location.reload(), 300);
    };
    // Unlike EventSource, a WebSocket doesn't reconnect itself — retry unless
    // this close was deliberate (es already points elsewhere / is null).
    sock.onclose = () => {
      if (es !== sock) return;
      es = null;
      clearTimeout(resubscribeTimer);
      resubscribeTimer = setTimeout(resubscribe, 1000);
    };
  }

  function watchPath(p) {
    if (!p || watched.has(p)) return;
    // Never watch call logs (see isCallLog).
    if (isUnwatchable(p)) return;
    watched.add(p);
    if ((!autoReloadEnabled && fileChangeListeners.size === 0) || !started) return; // before start, paths just accumulate
    // Debounce resubscribe so a page firing several runPython calls on load
    // reconnects once (LR-4).
    clearTimeout(resubscribeTimer);
    resubscribeTimer = setTimeout(resubscribe, 100);
  }

  function autoReload(enabled) {
    autoReloadEnabled = !!enabled;
    if (!autoReloadEnabled) {
      clearTimeout(reloadTimer);
      // The socket stays up for fused.onFileChanged listeners; with none,
      // nothing is listening and it closes.
      if (fileChangeListeners.size === 0) {
        clearTimeout(resubscribeTimer);
        if (es) {
          es.close();
          es = null;
        }
      }
    } else if (started) {
      resubscribe();
    }
  }

  // fused.onFileChanged(cb): `cb({path, mtime})` whenever a watched file
  // changes on disk (the same feed auto-reload rides; `mtime` is the
  // watcher's signature, null for a deletion). For a page that must not
  // reload — an editor — but wants another writer's edits live. Watches the
  // page's own `_file`/`path` like auto-reload does; call watchPath for
  // more. Returns the unsubscribe.
  function onFileChanged(cb) {
    if (typeof cb !== "function") return () => {};
    fileChangeListeners.add(cb);
    if (started && watched.size) {
      clearTimeout(resubscribeTimer);
      resubscribeTimer = setTimeout(resubscribe, 100);
    }
    return () => {
      fileChangeListeners.delete(cb);
      if (!autoReloadEnabled && fileChangeListeners.size === 0 && es) {
        es.close();
        es = null;
      }
    };
  }

  function startAutoReload() {
    started = true;
    // Learn the call-log prefix before opening any socket, so a call-log
    // _file is never watched even for the first subscribe. The `path` template
    // and any `_file` are added here (LR-1); watchPath callers (runPython's
    // resolved_py, template code) come later and are never call logs. On
    // fetch failure we keep the prior behavior (watch everything).
    const begin = () => {
      // Drop any call log that accumulated before we knew the prefix.
      for (const p of [...watched]) {
        if (isUnwatchable(p)) watched.delete(p);
      }
      const params = new URLSearchParams(window.location.search);
      const own = params.get("path");
      if (own && !isUnwatchable(own)) watched.add(own);
      const file = params.get("_file");
      if (file && !isUnwatchable(file)) watched.add(file);
      if (autoReloadEnabled || fileChangeListeners.size) resubscribe();
    };
    // loadConfig's own promise chain does the callsDir/callsSuffix
    // assignment now — this just waits on it. loadConfig
    // never rejects (its own .catch(() => ({})) absorbs a fetch failure).
    loadConfig().then(begin);
  }

  // ---------------------------------------------------------------- local models
  //
  // fused.ai.models — the lifecycle half of the AI API (SPEC §40). Generation
  // itself needs nothing new: fused.ai.text({prompt, model: "org/name", onChunk})
  // already reaches a local model, because a model id with a slash in it IS a
  // Hugging Face repo id and the server routes on that.
  //
  // What DOES need an API is everything around it — a model is a resident
  // process here, not a request to somebody else's datacentre, so a page can ask
  // what is loaded, put something in memory, and give the memory back.
  //
  // load() and download() return a JOB, not a finished model: a cold load is a
  // multi-GB download and nothing waits on it. Watch it with fused.watchJob(id).
  async function aiPost(path, body, signal) {
    const res = await fetch(path, {
      method: "POST",
      headers: aiRequesterHeaders(callHeaders(
        { "Content-Type": "application/json", "X-Fused": "1" })),
      body: JSON.stringify(body || {}),
      signal: signal || undefined,
    }).catch(rethrowAbort("the AI call"));
    // A non-JSON body (proxy 502, HTML error page) reads as `{}` so the
    // status below still produces a typed error; an ABORT mid-read is not
    // that case and must surface as `cancelled`, never as an empty reply.
    const data = await res.json().catch(rethrowAbort("the AI call")).catch((e) => {
      if (e && e.type === "cancelled") throw e;
      return {};
    });
    if (!res.ok) {
      // `data.error` is a plain string for every ordinary failure, but a
      // `model_slot_conflict` carries it as the
      // `to_wire()` object `_conflict_error` wraps every job-backed verb's
      // conflict in — same shape `fused.ai.text`/`.embed`/`.decide` already
      // surface through `copyConflictFields`, so image/video/speech/
      // transcribe share the one code path rather than inventing a second.
      const error = data && data.error;
      const isConflict = error && typeof error === "object" && error.type === "model_slot_conflict";
      const message = isConflict ? error.message : error;
      const err = new Error(message || res.statusText);
      err.type = isConflict ? "model_slot_conflict" : (res.status === 409 ? "unavailable" : "bad_request");
      copyConflictFields(err, error);
      throw err;
    }
    return data;
  }

  // fused.ai.image({prompt, ...}) -> Promise<{path, url, previewUrl, seed, ...}>
  //
  // The one call in this bridge that RESOLVES WITH A FILE. Text streams, so
  // fused.ai hands back words; an image is an artefact, so this hands back
  // somewhere to point an <img> at — `url` is already the /api/fs/raw address,
  // because every page that calls this would otherwise write the same line.
  //
  // Minutes, not seconds. The server answers immediately with a job id, and
  // this waits on it: `onProgress(job)` fires per tick with the record the
  // download manager is drawing (done/total are DENOISING STEPS), and the same
  // row's ✕ really stops the render — the work is the server's, not the page's.
  //
  // The seed comes back whether or not one was passed, so "make that one again"
  // is always a call away.
  //
  // And there is something to LOOK at while it runs: `previewUrl` on every
  // onProgress tick points at a ~32x32 thumbnail of the image-in-progress that
  // the worker rewrites each denoising step. A page sets it as an <img> src and
  // gets a picture emerging out of noise instead of a number going up; blur it
  // and scale it up with CSS, that part is the page's taste, not this API's.
  //
  // The URL is built HERE, cache-busted by step, for the same reason `url` is:
  // otherwise every page that wants this writes the same two lines, and the one
  // that forgets the cache-buster gets a browser showing frame 2 for a minute.
  // It is null when this render has no preview file at all, and null again on
  // the LAST tick and on the resolved object — the preview is deleted as the
  // render finishes, so a URL there would be a guaranteed 404 and a blank flash
  // exactly where the finished picture belongs. The resolved `url` is what the
  // <img> should end on.
  //
  // In between, when it is a URL, the file behind it may still be MISSING: the
  // first step writes no frame (two latents are needed to estimate a picture),
  // and a model whose latent space has no fitted projection never writes one.
  // So an <img> pointed here can 404 early, which is ordinary rather than an
  // error: give it an onerror that hides it, or start it hidden and show it on
  // load. Predicting THAT here would mean this bridge carrying its own copy of
  // a rule that lives in `runners/preview.py`, and being wrong about it on some
  // future model — whereas "the file is gone once the row is terminal" is this
  // bridge's own fact, and it is the one that would be seen every render.
  // The request envelope of a job-backed AI call is closed (D413): an option
  // this API does not have is refused, not dropped. Checked before the POST
  // — and before the field checks below it, matching the server's own
  // ordering — so the caller learns it in one round trip and with a message
  // naming the API rather than the endpoint. `allowedKeys` is exactly the
  // whitelist array `aiImage`/`aiTranscribe` already loop over to build the
  // body; `extra` is the callbacks consumed above that loop (`onProgress`,
  // `onChunk`) — real options, just not body fields, so they must not
  // trip this check or every existing caller that passes one breaks.
  function rejectUnknownOptions(opts, allowedKeys, extra, apiName) {
    const allowed = new Set(allowedKeys.concat(extra));
    // Sorted, matching the server's `_reject_unknown` — otherwise the same
    // two-key mistake reads differently depending on which order the caller
    // happened to write its object literal in, and the two layers' messages
    // stop being comparable.
    const unknown = Object.keys(opts).filter((key) => !allowed.has(key)).sort();
    if (!unknown.length) return null;
    const named = unknown.map((key) => "'" + key + "'").join(", ");
    const verb = unknown.length === 1 ? "is not an option" : "are not options";
    const accepted = allowedKeys.concat(extra).slice().sort().join(", ");
    const err = new Error(`${named} ${verb} of ${apiName}; accepted: ${accepted}`);
    err.type = "bad_request";
    return err;
  }

  function aiImage(opts) {
    opts = opts || {};
    // Checked BEFORE `prompt`, matching the server's own ordering: a call
    // with both an unknown option and a missing `prompt` must learn about
    // the option it does not have, not about the field it also got wrong —
    // "add a prompt" would "fix" the error and land the caller right back
    // in the silent-drop illusion this whole change exists to end.
    const imageKeys = ["prompt", "model", "provider", "width", "height", "steps", "guidance", "seed", "image", "mask"];
    const unknownErr = rejectUnknownOptions(opts, imageKeys, ["onProgress", "abortSignal"], "fused.ai.image");
    if (unknownErr) return Promise.reject(unknownErr);
    if (typeof opts.prompt !== "string" || !opts.prompt.trim()) {
      const err = new Error("fused.ai.image({prompt}): prompt must be a non-empty string");
      err.type = "bad_request";
      return Promise.reject(err);
    }
    const onProgress = typeof opts.onProgress === "function" ? opts.onProgress : null;
    const body = {};
    for (const key of imageKeys) {
      if (opts[key] !== undefined) body[key] = opts[key];
    }
    // `image`, when given, is page-relative exactly as `aiTranscribe`'s `path`
    // is (RH-1): the page's own `?path=` becomes `body.base`, so
    // "photo.png" means "beside this page" rather than "beside wherever the
    // server was launched from". Sent unconditionally, same as there — a
    // call with no `image` sends an unused `base` the server simply never
    // reads, rather than this bridge having to know which calls need it.
    // Decision 4: `image` is a single string here already, forwarded as-is —
    // there is no array to normalise, on purpose. `mask` (issue #1439) rides
    // the same `base`: one string, page-relative, resolved server-side.
    const ownPath = new URLSearchParams(window.location.search).get("path");
    if (ownPath) body.base = ownPath;
    const signal = abortSignalOf(opts);
    return startJob("/api/ai/image", body, signal, "the image").then((started) => {
      const watcher = watchJob(started.jobId);
      if (signal) {
        signal.addEventListener("abort", () => {
          watcher.stop();
          cancelJob(started.jobId);
        }, { once: true });
      }
      // `step` is the cache-buster and nothing more: the preview file is ONE
      // path overwritten in place, so a browser handed the same URL twice shows
      // the first frame forever. Keyed on the step rather than on Date.now() so
      // two ticks of the same step are one image and not two requests.
      //
      // NULL once the row is terminal, and that is not tidiness. `watch` calls
      // back with the terminal record too, and by then the preview file is
      // ALREADY GONE — the worker's sink discards it as the render unwinds,
      // which happens before the row can be marked done. A page that keeps its
      // <img> on the latest previewUrl would therefore end every render on a
      // guaranteed 404: a blank flash exactly where the finished picture
      // belongs. `state !== "running"` is `watch`'s own terminal test.
      const previewUrl = (job) =>
        started.previewPath && job && job.state === "running"
          ? rawUrl(started.previewPath) + "&step=" + (job.done || 0)
          : null;
      // Same fact on the resolved object: it names the real PNG through `url`,
      // and `previewUrl` is null because the file it would name is deleted.
      const done = () => resultFrame(
        { images: [{ path: started.path, url: rawUrl(started.path), mediaType: "image/png" }] },
        { provider: started.provider, modelId: started.model, id: started.jobId,
          warnings: started.warnings, usage: { imagesGenerated: 1 },
          metadata: { seed: started.seed, width: started.width, height: started.height,
                      steps: started.steps, guidance: started.guidance, image: started.image,
                      mask: started.mask, prompt: started.prompt, previewPath: started.previewPath } });
      // The record is COPIED rather than annotated: it is the same object the
      // job manager is drawing from, and a field written onto it here would
      // travel to every other watcher of that row.
      const tick = onProgress
        ? (job) => onProgress({ ...job, previewUrl: previewUrl(job) })
        : null;
      return watcher.watch(tick).then((record) => {
        if (signal && signal.aborted) throw cancelledError("the image", started.jobId);
        if (!record) {
          // The row aged out from under us — a backgrounded tab can sleep past
          // its retention on a render this long. The FILE is the other witness,
          // and the one that actually matters.
          return stat(started.path).then(done, () => {
            const err = new Error("the image job is no longer being reported");
            err.type = "ai_error";
            err.jobId = started.jobId;
            throw err;
          });
        }
        if (record.state === "done") return done();
        const err = new Error(
          record.state === "cancelled"
            ? "the image was cancelled"
            : record.message || "the image failed to render",
        );
        err.type = record.state === "cancelled" ? "cancelled" : "ai_error";
        err.jobId = started.jobId;
        throw err;
      });
    });
  }

  // fused.ai.video({prompt, ...}) -> Promise<{path, url, seed, ...}>
  //
  // `aiImage`'s twin, minus `guidance` (the engine is CFG-distilled) and
  // previewUrl (no live preview in this build), plus `frames`. Everything else
  // about the waiting — onProgress per denoising step, the row's ✕ really
  // stopping the render, the seed always coming back, resolving off the FILE
  // when the row aged out from under a backgrounded tab — is the identical
  // mechanism, so it is not restated here; see `aiImage`'s own comment for the
  // reasoning.
  function aiVideo(opts) {
    opts = opts || {};
    const videoKeys = ["prompt", "model", "provider", "width", "height", "frames", "steps", "seed", "image"];
    const unknownErr = rejectUnknownOptions(opts, videoKeys, ["onProgress", "abortSignal"], "fused.ai.video");
    if (unknownErr) return Promise.reject(unknownErr);
    if (typeof opts.prompt !== "string" || !opts.prompt.trim()) {
      const err = new Error("fused.ai.video({prompt}): prompt must be a non-empty string");
      err.type = "bad_request";
      return Promise.reject(err);
    }
    const onProgress = typeof opts.onProgress === "function" ? opts.onProgress : null;
    const body = {};
    for (const key of videoKeys) {
      if (opts[key] !== undefined) body[key] = opts[key];
    }
    // `image`, when given, is page-relative exactly as `aiImage`'s own
    // `image` is (RH-1): the page's own `?path=` becomes `body.base`. Sent
    // unconditionally, same as there — a call with no `image` sends an
    // unused `base` the server simply never reads.
    const ownPath = new URLSearchParams(window.location.search).get("path");
    if (ownPath) body.base = ownPath;
    const signal = abortSignalOf(opts);
    return startJob("/api/ai/video", body, signal, "the video").then((started) => {
      const watcher = watchJob(started.jobId);
      if (signal) {
        signal.addEventListener("abort", () => {
          watcher.stop();
          cancelJob(started.jobId);
        }, { once: true });
      }
      const done = () => resultFrame(
        { videos: [{ path: started.path, url: rawUrl(started.path), mediaType: "video/mp4" }] },
        { provider: started.provider, modelId: started.model, id: started.jobId,
          warnings: started.warnings, usage: { videosGenerated: 1 },
          metadata: { seed: started.seed, width: started.width, height: started.height,
                      frames: started.frames, steps: started.steps, image: started.image,
                      prompt: started.prompt } });
      const tick = onProgress ? (job) => onProgress({ ...job }) : null;
      return watcher.watch(tick).then((record) => {
        if (signal && signal.aborted) throw cancelledError("the video", started.jobId);
        if (!record) {
          // The row aged out from under us — the same backgrounded-tab race
          // `aiImage` guards against, and more likely here: a video render can
          // run for hours (VIDEO_TIMEOUT_S). The FILE is the other witness.
          return stat(started.path).then(done, () => {
            const err = new Error("the video job is no longer being reported");
            err.type = "ai_error";
            err.jobId = started.jobId;
            throw err;
          });
        }
        if (record.state === "done") return done();
        const err = new Error(
          record.state === "cancelled"
            ? "the video was cancelled"
            : record.message || "the video failed to render",
        );
        err.type = record.state === "cancelled" ? "cancelled" : "ai_error";
        err.jobId = started.jobId;
        throw err;
      });
    });
  }

  function aiSpeech(opts) {
    opts = opts || {};
    const speechKeys = ["text", "model", "provider", "voice", "instruct", "refAudio", "refText", "language"];
    const unknownErr = rejectUnknownOptions(opts, speechKeys, ["onProgress", "abortSignal"], "fused.ai.speech");
    if (unknownErr) return Promise.reject(unknownErr);
    if (typeof opts.text !== "string" || !opts.text.trim()) {
      const err = new Error("fused.ai.speech({text}): text must be a non-empty string");
      err.type = "bad_request";
      return Promise.reject(err);
    }
    const onProgress = typeof opts.onProgress === "function" ? opts.onProgress : null;
    const body = {};
    for (const key of speechKeys) {
      if (opts[key] !== undefined) body[key] = opts[key];
    }
    const ownPath = new URLSearchParams(window.location.search).get("path");
    if (ownPath) body.base = ownPath;
    const signal = abortSignalOf(opts);
    return startJob("/api/ai/speech", body, signal, "the speech").then((started) => {
      const watcher = watchJob(started.jobId);
      if (signal) {
        signal.addEventListener("abort", () => {
          watcher.stop();
          cancelJob(started.jobId);
        }, { once: true });
      }
      const done = () => resultFrame(
        { audio: [{ path: started.path, url: rawUrl(started.path), mediaType: "audio/wav" }] },
        { provider: started.provider, modelId: started.model, id: started.jobId,
          warnings: started.warnings, usage: { audioGenerated: 1 },
          metadata: { text: started.text, language: started.language, voice: started.voice,
                      instruct: started.instruct, refAudio: started.refAudio,
                      refText: started.refText } });
      const tick = onProgress ? (job) => onProgress({ ...job }) : null;
      return watcher.watch(tick).then((record) => {
        if (signal && signal.aborted) throw cancelledError("the speech", started.jobId);
        if (!record) {
          return stat(started.path).then(done, () => {
            const err = new Error("the speech job is no longer being reported");
            err.type = "ai_error";
            err.jobId = started.jobId;
            throw err;
          });
        }
        if (record.state === "done") return done();
        const err = new Error(
          record.state === "cancelled"
            ? "the speech was cancelled"
            : record.message || "the speech failed to generate",
        );
        err.type = record.state === "cancelled" ? "cancelled" : "ai_error";
        err.jobId = started.jobId;
        throw err;
      });
    });
  }

  // fused.ai.transcribe({path, ...}) -> Promise<{output, url, text, segments, ...}>
  //
  // The other call that resolves with a FILE, and the same waiting as
  // aiImage — but it hands back the CONTENT too, because a transcript is words
  // and a caller almost always wants them straight away. `output` and `url`
  // are there for the caller that wants to keep it or link to it.
  //
  // SEGMENTS, not one flat string: {start, end, text} is what makes a
  // transcript seekable next to a player, and flattening it here would throw
  // away most of what Whisper produced.
  //
  // done/total on the progress record are SECONDS OF AUDIO — the unit a person
  // watching a 90-minute recording is actually thinking in.
  function aiTranscribe(opts) {
    opts = opts || {};
    // The envelope check, same as `aiImage` and for the same reason (D413),
    // and checked BEFORE `path` for the same reason too: a call with both an
    // unknown option and no `path` must learn about the option it does not
    // have, not about the missing field, or "fixing" the field reported
    // sends the caller right back into the silent-drop illusion. `base` is
    // deliberately NOT in this caller-facing list, even though the server
    // accepts it — it is injected below from the page's own `?path=`, never
    // from the caller's own options object, so a caller passing it directly
    // is passing an option that does not exist from here.
    const transcribeKeys = ["path", "model", "provider", "language", "task", "initialPrompt",
                            "vad", "diarize", "speakers", "words"];
    const transcribeUnknownErr = rejectUnknownOptions(
      opts, transcribeKeys, ["onProgress", "onChunk", "abortSignal"], "fused.ai.transcribe");
    if (transcribeUnknownErr) return Promise.reject(transcribeUnknownErr);
    if (typeof opts.path !== "string" || !opts.path.trim()) {
      const err = new Error("fused.ai.transcribe({path}): path must be a non-empty string");
      err.type = "bad_request";
      return Promise.reject(err);
    }
    // `speakers` is OPTIONAL with `diarize` (D318) — omitted, the clustering
    // estimates how many people are in the recording; given, it is obeyed
    // exactly. What is refused HERE is a count that was MEANT and is wrong, in
    // the same place `path` is checked and for the same reason: a row that
    // opens and immediately dies is a worse answer than a rejection, and this
    // one would open after a multi-second model load.
    //
    // Underneath, the clustering takes either a number of speakers or a cosine
    // distance threshold; this app sets that threshold once (diarize.py's
    // CLUSTER_THRESHOLD) so a caller never has to. An estimate can be wrong,
    // which is why a caller who KNOWS the count should still pass it — the
    // reply carries `estimatedSpeakers` when it was worked out rather than
    // given. The server and both workers enforce the identical rule
    // (fused_render/ai/runners/diarize.py); this copy exists to make the
    // failure instant, not to be the only one.
    //
    // `Number.isInteger` and not `typeof === "number"`: `2.7` is a caller who
    // computed the count and got it wrong, and NaN is what a bad parseInt
    // produces. `true` fails it too, which matters — `{diarize: true, speakers:
    // true}` is a plausible copy-paste that would otherwise mean one speaker.
    //
    // The upper bound is `diarize.py`'s MAX_SPEAKERS, restated because JS
    // cannot import it. It is not decoration: without it `{speakers: 500}`
    // passed here and was refused by the server instead, which is a working
    // refusal but makes "all four checks enforce the same rule" false on the
    // one copy no Python test can reach. `tests/test_ai_runtime.py` reads this
    // number back out of the source and drives it through the real function,
    // so the two cannot drift silently.
    // undefined / null / "" are the three spellings of "I did not say", and
    // they have to be the same three Python reads that way (`speakers_or_raise`
    // answers None for all of them) — otherwise a form that submits an empty
    // field is refused by the bridge and accepted by the endpoint.
    if (opts.diarize && opts.speakers !== undefined && opts.speakers !== null
        && opts.speakers !== "") {
      const MAX_SPEAKERS = 100;
      if (
        !Number.isInteger(opts.speakers) ||
        opts.speakers < 1 ||
        opts.speakers > MAX_SPEAKERS
      ) {
        const err = new Error(
          "fused.ai.transcribe({diarize: true}): 'speakers' must be a " +
            "whole number of people from 1 to " + MAX_SPEAKERS +
            ", e.g. {diarize: true, speakers: 2} — or leave it out and the " +
            "count is estimated from the recording.",
        );
        err.type = "bad_request";
        return Promise.reject(err);
      }
    }
    const onProgress = typeof opts.onProgress === "function" ? opts.onProgress : null;
    // The PROGRESSIVE transcript: segments as they are decoded, rather than the
    // whole thing when the recording finishes. A page must not have to
    // implement file tailing to get one, which is what this callback is — the
    // worker appends each finished segment to `outputPartial`, and the poll
    // loop below reads whatever is new each time it ticks for `onProgress`.
    //
    // NULL unless the caller asked, and that is load-bearing rather than
    // tidiness: every request made below is one that every existing
    // transcription would otherwise start making, once per poll, for a file
    // nobody is reading.
    // `onChunk`, the same name text uses for "a piece of the result arrived"
    // (D633) — here the piece is a segment, not a string. One callback name
    // to learn for partial results; `onProgress(job)` stays the row callback.
    const onSegment = typeof opts.onChunk === "function" ? opts.onChunk : null;
    const body = {};
    for (const key of transcribeKeys) {
      if (opts[key] !== undefined) body[key] = opts[key];
    }
    // The page's own path, so a RELATIVE `path` resolves beside this page —
    // the same `&base=` rawUrl sends and the same rule readFile/stat follow
    // (RH-1). Without it "clip.m4a" would mean "beside wherever the server was
    // launched from", which is a different file or no file at all, and a
    // bridge call that resolves paths differently from its siblings is a trap
    // whatever the error message says.
    const ownPath = new URLSearchParams(window.location.search).get("path");
    if (ownPath) body.base = ownPath;
    const signal = abortSignalOf(opts);
    return startJob("/api/ai/transcribe", body, signal, "the transcription").then((started) => {
      const watcher = watchJob(started.jobId);
      if (signal) {
        signal.addEventListener("abort", () => {
          watcher.stop();
          cancelJob(started.jobId);
        }, { once: true });
      }
      // ---- the progressive transcript --------------------------------------
      //
      // `started.outputPartial` is a `.partial.jsonl` beside the transcript:
      // one segment per line, appended and flushed by the worker as each is
      // decoded, and REMOVED the moment the real transcript lands. So this is
      // a best-effort early view and never the source of truth — the final
      // `.json` is read at the end regardless, and drains whatever the tail
      // did not reach. That is what makes "every segment, exactly once, in
      // order" true even when the tail sees nothing at all: a worker that
      // finished before the first poll, a page that woke up late, an older
      // server that advertises no partial path.
      //
      // Delivered COUNT, not delivered contents, is how the two are
      // reconciled: the file's Nth line is the transcript's Nth segment by
      // construction (both engines append in the order they build the list),
      // so the drain is `segments.slice(delivered)`.
      let delivered = 0;
      // Where the next read starts, in BYTES. The text is written unescaped
      // UTF-8, so "café" is five bytes of four characters and a reader
      // counting string length would drift one byte per accent and start
      // parsing mid-line.
      let offset = 0;
      let pending = "";
      let tailing = false;
      // A line that will not parse means the reader has lost the file's frame,
      // and there is no way to re-sync (the bytes are already consumed). Stop
      // tailing rather than emit nonsense; the final drain covers the rest.
      let broken = false;
      const decoder = onSegment && typeof TextDecoder === "function"
        ? new TextDecoder("utf-8") : null;
      const deliver = (raw) => {
        const segment = frameSegment(raw);
        // Counted BEFORE the call, so a callback that throws cannot make the
        // final drain resend the segment it threw on.
        delivered += 1;
        onSegment(segment);
      };
      const readNew = async () => {
        const from = offset;
        const res = await fetch(rawUrl(started.outputPartial), {
          headers: callHeaders({ Range: "bytes=" + from + "-" }),
        });
        // 416: nothing new since last time. 404: not written yet, or already
        // removed because the transcript landed. Neither is a failure — this
        // file is an optimisation, never the result.
        if (res.status === 416 || res.status === 404) return;
        if (!res.ok && res.status !== 206) return;
        let bytes = new Uint8Array(await res.arrayBuffer());
        // A 200 answering a Range request is legal — anything in front of the
        // route could give one — and carries the whole file rather than the
        // tail. Dropping what was already consumed is what stops a segment
        // being delivered twice in that case.
        if (res.status !== 206) {
          if (bytes.length <= from) return;
          bytes = bytes.subarray(from);
        }
        offset = from + bytes.length;
        // `stream: true`, because a read can land in the middle of a multibyte
        // character — the offsets are bytes and nothing aligns them to runes.
        pending += decoder.decode(bytes, { stream: true });
        const lines = pending.split("\n");
        // Whatever followed the last newline: normally "", and a half-written
        // line if a read ever lands between the worker's write and its flush.
        pending = lines.pop();
        for (const line of lines) {
          if (!line.trim()) continue;
          let segment;
          try {
            segment = JSON.parse(line);
          } catch (_unparseable) {
            // The frame is lost and the bytes are already consumed, so there
            // is no re-syncing. Stop rather than emit nonsense; the final
            // drain still delivers this segment and every one after it.
            broken = true;
            return;
          }
          deliver(segment);
        }
      };
      // Reads only what has been appended since the last tick, by BYTE RANGE.
      // `/api/fs/raw` answers 206 for a local file and 416 once the offset is
      // at or past the end — verified against the route, not assumed from the
      // fact that it hands off to FileResponse. Re-reading the whole file
      // every poll would cost a megabyte a tick on a long transcript to learn
      // a few hundred new bytes.
      //
      // Serialised through one chain rather than fired per tick: two reads in
      // flight would race on `offset` and could deliver out of order. `tailing`
      // then keeps at most one waiting, so a slow read cannot build a queue of
      // them behind a poll loop that keeps ticking.
      let tailChain = Promise.resolve();
      const tail = () => {
        if (!onSegment || !decoder || tailing || broken || !started.outputPartial) {
          return tailChain;
        }
        tailing = true;
        tailChain = tailChain
          .then(readNew)
          // Swallowed deliberately: a failed tail costs the preview and
          // nothing else, and there is nobody to reject to — this runs beside
          // the caller's promise rather than inside it.
          .catch(() => {})
          .then(() => { tailing = false; });
        return tailChain;
      };
      // The FAILURE path's answer to the drain `done()` does over the finished
      // `.json`. There is no transcript on that path — that is what failing
      // means — so the partial file is read one last time instead, and the
      // segments it holds are the ones `err.outputPartial` is pointing at.
      //
      // It has to bypass `tail()` rather than call it, and that is the whole
      // point rather than a shortcut: `tail()` declines while a read is in
      // flight, and the terminal tick almost always fires with one in flight,
      // so the last segments — appended after that read took its snapshot —
      // were exactly the ones it would decline to fetch. Waiting on the chain
      // and rejecting therefore delivered nothing new at all.
      //
      // Ordering is preserved by settling `tailChain` FIRST, the same way
      // `done()` does: nothing is in flight by the time this reads, so it
      // cannot interleave with a tail or double-deliver by racing `delivered`.
      const drainPartial = () =>
        tailChain
          .then(() => {
            // `tailing` is deliberately not consulted — the chain above has
            // settled, so there is nobody left to race. `broken` and a missing
            // path still rule it out: a lost frame cannot be re-synced, and an
            // absent `outputPartial` has nothing to read.
            if (!onSegment || !decoder || broken || !started.outputPartial) return;
            return readNew();
          })
          // Best-effort, like every read of this file. A final drain that
          // fails costs the last few cues; replacing the run's own typed
          // rejection with a fetch error would cost the caller the reason.
          .catch(() => {});
      // The transcript file is the result; the row only said when to read it.
      //
      // TYPED on failure, like every other rejection this bridge produces. The
      // reads here can fail on their own — a transcript deleted between the
      // row going `done` and this fetch, an unreadable path, a truncated file
      // that fails JSON.parse — and without this a caller switching on
      // `err.type` got a bare SyntaxError or "failed to read … HTTP 404" with
      // no `.type` and no `.jobId`, falling through to its unknown-error path
      // on the one failure it could most easily explain. `aiImage` has no
      // equivalent exposure because its `done()` does no I/O.
      const done = () =>
        // Any tail still in flight is settled FIRST, so the drain below cannot
        // interleave with it and deliver a segment out of order — or twice,
        // by reading `delivered` while a read was about to raise it.
        tailChain
          .then(() => readFile(started.output))
          .then(JSON.parse)
          .then((written) => {
            // The completeness backstop. The transcript is read anyway and is
            // the only source guaranteed whole, so whatever the tail did not
            // reach is delivered here — which covers a worker that finished
            // before the first poll, a tab asleep through the whole run, a
            // partial file that never existed, and the last segments, which
            // are written and then removed inside one tick almost every time.
            if (onSegment) {
              for (const segment of (written.segments || []).slice(delivered)) {
                deliver(segment);
              }
            }
            return written;
          })
          .then((written) => resultFrame(
            {
              text: written.text,
              segments: (written.segments || []).map(frameSegment),
              language: written.language,
              durationInSeconds: written.duration,
            },
            { provider: started.provider, modelId: started.model, id: started.jobId,
              warnings: started.warnings, usage: null,
              metadata: {
                path: started.path,
                output: started.output,
                url: rawUrl(started.output),
                outputText: started.outputText,
                outputPartial: started.outputPartial,
                task: started.task,
                // The transcript's legend, undefined unless `diarize` was
                // asked for. Read from the FILE like everything else here, so
                // a page never has to know which engine wrote it.
                speakers: written.speakers,
                // …and how many people the clustering decided there were,
                // present only on a run that had to work it out (D318).
                estimatedSpeakers: written.estimatedSpeakers,
              } }))
          .catch((cause) => {
            const err = new Error(
              "the transcript could not be read: " + ((cause && cause.message) || cause),
            );
            err.type = "ai_error";
            err.jobId = started.jobId;
            err.cause = cause;
            throw err;
          });
      // ONE poll loop, not two. The tail rides the tick `onProgress` already
      // costs, so a page asking for both pays one `/api/jobs` poll and one
      // ranged read per interval — and a caller passing neither gets exactly
      // the argument this has always taken, which is what keeps the request
      // count of every existing call unchanged.
      const onTick = onSegment
        ? (record) => { if (onProgress) onProgress(record); tail(); }
        : onProgress;
      return watcher.watch(onTick).then((record) => {
        if (signal && signal.aborted) throw cancelledError("the transcription", started.jobId);
        if (!record) {
          // The row is gone. Live SERVER work under the manager's cap is never
          // evicted, so this cannot happen MID-RUN — it means the row finished
          // and aged out while this tab was asleep, which a transcription long
          // enough to background does easily.
          //
          // The TRANSCRIPT is the other witness and the one that matters, so
          // reading it is both the answer and the check: if it is there, the
          // work landed. Resuming the watcher and polling for the file instead
          // would risk hanging forever (a re-entered `watch` that never SEES
          // the row never gives up) while also turning one flaky `/api/jobs`
          // fetch into a hard failure — so this stays a backstop rather than a
          // state machine.
          return done().catch(() => {
            const err = new Error("the transcription job is no longer being reported");
            err.type = "ai_error";
            err.jobId = started.jobId;
            // The salvage, on the path a long run is most likely to take. A
            // transcription long enough to fail at minute 80 is long enough
            // for its row to age out while the tab sleeps, and reaching here
            // means `done()` could not read the transcript — so this IS a
            // failed run, with a `.partial.jsonl` sitting beside where the
            // `.json` should have been. Without these the caller is told the
            // run is gone and given nothing to salvage it from, which is the
            // same gap the live `error` branch below closes.
            //
            // Not derived from a naming rule: these are the paths the POST
            // reply named, held since the run opened, so this never points a
            // caller at a file the server never confirmed.
            err.output = started.output;
            err.outputPartial = started.outputPartial;
            // Drained for the same reason the live failure below is: reaching
            // here means `done()`'s own drain never ran (the transcript read it
            // hangs off is what failed), so without this the caller is handed
            // the partial file's path and none of the segments in it.
            return drainPartial().then(() => { throw err; });
          });
        }
        if (record.state === "done") return done();
        const err = new Error(
          record.state === "cancelled"
            ? "the transcription was cancelled"
            : record.message || "the transcription failed",
        );
        err.type = record.state === "cancelled" ? "cancelled" : "ai_error";
        err.jobId = started.jobId;
        // Where the salvage is. A run that dies at minute 80 of 90 writes no
        // `.json` at all, and the worker deliberately LEAVES its
        // `.partial.jsonl` behind — every segment that decoded before it fell
        // over. The POST reply named that path, but a caller of this bridge
        // never sees the reply, only this rejection, so without these two the
        // file is written for a situation it cannot be reached from. Carried
        // on a `cancelled` too, where the file is gone and the fields simply
        // describe what would have been: one shape for both, rather than a
        // caller having to know which rejection populates them.
        err.output = started.output;
        err.outputPartial = started.outputPartial;
        // Any tail still in flight is settled FIRST, for the same reason
        // `done()` settles it: `watch` reports the terminal record before it
        // returns, so an `error` or `cancelled` row starts one last tail — and
        // a read from the tick before it can still be in flight regardless.
        // Thrown straight from here, those reads land AFTER the caller's
        // promise has rejected and call `onSegment` on a run the page has
        // already been told is over, painting a cue into a pane it just
        // cleared.
        //
        // Then ONE more read, which is what makes "before the rejection"
        // mean every segment rather than only the ones a read already had.
        // Waiting alone delivered nothing new: the in-flight read's snapshot
        // predates the last segments by definition, and the terminal tick's
        // `tail()` declines to start another while that read is going. The
        // success path has the finished `.json` to drain instead; here the
        // partial file IS the artefact, and the two fields above are pointing
        // straight at it, so the run must not reject holding segments it
        // never handed over.
        return drainPartial().then(() => { throw err; });
      });
    });
  }

  // fused.ai.embed({texts|paths, model, kind}) -> Promise<{vectors, dim, model}>
  //
  // Text — or, on a model with a vision tower, an image — into one vector
  // space, locally. Not a chat model, so there is nothing to stream and nothing
  // to watch a job for: a batch of at most 64 short items is one forward pass,
  // over before a progress row would have drawn. The reply IS the result, the
  // way `fused.ai`'s non-streaming reply is — this is that same shape's
  // sibling, not `aiImage`/`aiTranscribe`'s (no `jobId` in the resolved object,
  // because there is no file and no run outliving this call).
  //
  // **TWO OF THE THREE OPTIONS ARE REFUSED PER MODEL, not per endpoint** (SPEC
  // §40), and both refusals are a 400 naming the model:
  //
  // * `paths` needs a VISION TOWER. A dual encoder (SigLIP, CLIP) has one and
  //   embeds pictures into the same space as its text, which is what lets a
  //   typed phrase rank photographs; a prose encoder has one tower and refuses.
  // * `kind` — `"query"` or `"document"` — needs a RETRIEVAL CONVENTION. Such a
  //   model instructs a question differently from a passage, and it is not a
  //   nicety: passing the wrong side is measurably worse than passing neither.
  //   A dual encoder has no convention and refuses the field rather than
  //   accepting a parameter that would change nothing about the vectors.
  //
  // Leaving `kind` out means `"document"` — the internally consistent default,
  // where corpus and query alike carry one prefix, which is the symmetric
  // behaviour every one of these models supports. Embed a corpus once as
  // documents and each search as a query to get the asymmetric pair's benefit.
  // `fused.ai.models.catalog()` reports `acceptsPaths` and `promptScheme` per
  // model, so a page can ask before it sends rather than after a 400.
  //
  // Vectors are UNIT-NORMALIZED, so a cosine similarity between two of them is
  // a plain dot product — `a[i]*b[i]` summed, no separate magnitude to divide
  // by.
  //
  // Exactly one of `texts`/`paths`, never both — refused here, before the
  // request even reaches the server, for the same reason `aiTranscribe`'s
  // `speakers` check is: a call that will certainly be refused should not pay
  // for the trip first. `paths` are page-relative, exactly like
  // `aiTranscribe`'s `path` (RH-1).
  //
  // The 409 here can mean the model is LOADING RATHER THAN UNAVAILABLE —
  // unlike `aiImage`/`aiTranscribe`, which load inside their own job and never
  // surface this — so this does not go through the generic `aiPost` (whose
  // blanket "409 -> unavailable" would drop the job id on the floor). It reads
  // the same `{ok, result|error:{type,message,jobId}}` wire shape `fused.ai`
  // itself does, and `fail()` below is that function's own error mapping,
  // copied rather than shared for the reason `mlx_embed/worker.py`'s
  // `_pin_stream` is: the two live in different modules with no import between
  // them, HTTP is the only contract, and duplicating five lines is cheaper
  // than inventing one.
  function aiEmbed(opts) {
    opts = opts || {};
    const hasTexts = Array.isArray(opts.texts) && opts.texts.length > 0;
    const hasPaths = Array.isArray(opts.paths) && opts.paths.length > 0;
    if (hasTexts === hasPaths) {
      const err = new Error(
        "fused.ai.embed({texts|paths}): pass exactly one of 'texts' or "
          + "'paths' — a non-empty array of strings",
      );
      err.type = "bad_request";
      return Promise.reject(err);
    }
    const body = {};
    if (hasTexts) body.texts = opts.texts;
    if (hasPaths) body.paths = opts.paths;
    if (opts.model !== undefined) body.model = opts.model;
    // Same `provider` every other verb takes (D631); forwarded only when set,
    // and validated server-side like the rest of the envelope.
    if (opts.provider !== undefined) body.provider = opts.provider;
    // Forwarded only when the caller set it, exactly like `model` above: the
    // server reads an absent key as "I did not say" and applies its own
    // default, while an explicit value on a model with no retrieval convention
    // is a 400. Sending a default from here would turn every legal dual-encoder
    // call into a refused one. Not validated here either — `"queries"` is the
    // server's 400 to raise, per D413's closed-envelope rule; the exactly-one-of
    // check above is the exception, and it exists because that one is knowable
    // without a round trip.
    if (opts.kind !== undefined) body.kind = opts.kind;
    // Page-relative paths resolve beside THIS page, exactly like
    // `aiTranscribe`'s `path` and for the same reason (RH-1): "beside wherever
    // the server was launched from" is a trap for a relative path a page
    // author wrote meaning "beside this page".
    if (hasPaths) {
      const ownPath = new URLSearchParams(window.location.search).get("path");
      if (ownPath) body.base = ownPath;
    }
    const signal = abortSignalOf(opts);
    if (signal && signal.aborted) return Promise.reject(cancelledError("the embedding"));
    return fetch("/api/ai/embed", {
      method: "POST",
      headers: aiRequesterHeaders(callHeaders(
        { "Content-Type": "application/json", "X-Fused": "1" })),
      body: JSON.stringify(body),
      signal: signal || undefined,
    })
      .catch(rethrowAbort("the embedding"))
      // `.catch(() => ({}))` on the parse, and the status carried past it, for
      // `aiPost`'s reason: a reply that never reached this route's own handler
      // — a proxy's 502, a framework 500, an HTML error page — is not JSON, and
      // a raw SyntaxError with no `.type` is the one rejection a page written
      // against the table above cannot read.
      .then((res) => res.json().catch(() => ({})).then((data) => ({ res, data })))
      .then(({ res, data }) => {
        if (!res.ok || !data.ok) {
          const error = data.error || {};
          const err = new Error(
            error.message || res.statusText || "the embedding failed");
          err.type = error.type
            || (res.status === 409 ? "unavailable" : "ai_error");
          // A local model that is not resident yet answers 409 with the id of
          // the load this call just started — the same field `fused.ai`'s own
          // `fail()` carries through for exactly the same reason (SPEC AI-5).
          if (error.jobId) err.jobId = error.jobId;
          // Same model_slot_conflict fields `fused.ai.text`'s own `fail()`
          // carries through, for the same reason — see `copyConflictFields`.
          copyConflictFields(err, error);
          throw err;
        }
        return data.result;
      });
  }

  // fused.ai.decide({state, questions, model, provider}) -> Promise<{answers, ...frame}>
  //
  // Typed decisions from Laya, a small bidirectional encoder with decision
  // heads — not a chat model. It reads a `state` (text, a JSON object, or a
  // conversation) and answers each typed question with calibrated
  // probabilities: a `choice` over labels, a `score` on an ordered rubric, or
  // a `noul` P(true). Zero output tokens, so there is nothing to stream and
  // nothing to watch a job for: one forward pass per question, over in
  // milliseconds. The reply IS the result — `aiEmbed`'s shape, not
  // `aiImage`/`aiTranscribe`'s.
  //
  // The envelope is closed (D413): `decideKeys` is the caller-facing set the
  // server pins against `_DECIDE_OPTIONS`, and an unknown key is refused HERE
  // with the server's own sentence, before the trip. The two REQUIRED fields
  // get a presence check here too, for `aiEmbed`'s exactly-one-of reason: a
  // call that will certainly be refused should not pay for the round trip.
  // The per-question rules (three types, criteria per type, unique labels)
  // are the server's to state — one copy, in `_validate_questions`.
  //
  // The 409 here can mean the model is LOADING rather than unavailable, so
  // like `aiEmbed` this does not go through `aiPost` (whose blanket
  // "409 -> unavailable" would drop the job id). Same `fail()` mapping,
  // copied for the same reason.
  function aiDecide(opts) {
    opts = opts || {};
    const decideKeys = ["state", "questions", "model", "provider"];
    const unknown = Object.keys(opts).filter(
      (k) => !decideKeys.includes(k) && k !== "abortSignal");
    if (unknown.length) {
      const named = unknown.sort().map((k) => `'${k}'`).join(", ");
      const err = new Error(
        `${named} ${unknown.length === 1 ? "is not an option" : "are not options"} `
          + `of fused.ai.decide; accepted: ${decideKeys.slice().sort().join(", ")}`);
      err.type = "bad_request";
      return Promise.reject(err);
    }
    const state = opts.state;
    const stateOk = (typeof state === "string" && state.trim())
      || (Array.isArray(state) && state.length > 0)
      || (state && typeof state === "object" && !Array.isArray(state)
          && Object.keys(state).length > 0);
    if (!stateOk) {
      const err = new Error(
        "fused.ai.decide({state}): 'state' must be a non-empty string, object, "
          + "or list of conversation turns");
      err.type = "bad_request";
      return Promise.reject(err);
    }
    const questions = opts.questions;
    if (!questions || typeof questions !== "object" || Array.isArray(questions)
        || Object.keys(questions).length === 0) {
      const err = new Error(
        "fused.ai.decide({questions}): 'questions' must be a non-empty object of "
          + "{id: {type, instructions, criteria}}");
      err.type = "bad_request";
      return Promise.reject(err);
    }
    const body = { state: opts.state, questions: opts.questions };
    if (opts.model !== undefined) body.model = opts.model;
    if (opts.provider !== undefined) body.provider = opts.provider;
    const signal = abortSignalOf(opts);
    if (signal && signal.aborted) return Promise.reject(cancelledError("the decision"));
    return fetch("/api/ai/decide", {
      method: "POST",
      headers: aiRequesterHeaders(callHeaders(
        { "Content-Type": "application/json", "X-Fused": "1" })),
      body: JSON.stringify(body),
      signal: signal || undefined,
    })
      .catch(rethrowAbort("the decision"))
      .then((res) => res.json().catch(() => ({})).then((data) => ({ res, data })))
      .then(({ res, data }) => {
        if (!res.ok || !data.ok) {
          const error = data.error || {};
          const err = new Error(
            error.message || res.statusText || "the decision failed");
          err.type = error.type
            || (res.status === 409 ? "unavailable" : "ai_error");
          if (error.jobId) err.jobId = error.jobId;
          copyConflictFields(err, error);
          throw err;
        }
        return data.result;
      });
  }

  // `fused.ai.vision` (SPEC AI-33): decide's synchronous shape plus a
  // page-relative `image`, resolved beside this page through `base` (RH-1).
  function aiVision(opts) {
    opts = opts || {};
    const visionKeys = ["image", "task", "prompt", "length", "reasoning",
      "maxObjects", "model", "provider"];
    const unknown = Object.keys(opts).filter(
      (k) => !visionKeys.includes(k) && k !== "abortSignal");
    if (unknown.length) {
      const named = unknown.sort().map((k) => `'${k}'`).join(", ");
      const err = new Error(
        `${named} ${unknown.length === 1 ? "is not an option" : "are not options"} `
          + `of fused.ai.vision; accepted: ${visionKeys.slice().sort().join(", ")}`);
      err.type = "bad_request";
      return Promise.reject(err);
    }
    if (typeof opts.image !== "string" || !opts.image.trim()) {
      const err = new Error("fused.ai.vision({image}): 'image' must be the path to one image");
      err.type = "bad_request";
      return Promise.reject(err);
    }
    if (typeof opts.task !== "string" || !opts.task) {
      const err = new Error(
        "fused.ai.vision({task}): 'task' is required — caption, query, detect or point");
      err.type = "bad_request";
      return Promise.reject(err);
    }
    const body = { image: opts.image, task: opts.task };
    for (const key of ["prompt", "length", "reasoning", "maxObjects", "model", "provider"]) {
      if (opts[key] !== undefined) body[key] = opts[key];
    }
    const ownPath = new URLSearchParams(window.location.search).get("path");
    if (ownPath) body.base = ownPath;
    const signal = abortSignalOf(opts);
    if (signal && signal.aborted) return Promise.reject(cancelledError("the vision request"));
    return fetch("/api/ai/vision", {
      method: "POST",
      headers: aiRequesterHeaders(callHeaders(
        { "Content-Type": "application/json", "X-Fused": "1" })),
      body: JSON.stringify(body),
      signal: signal || undefined,
    })
      .catch(rethrowAbort("the vision request"))
      .then((res) => res.json().catch(() => ({})).then((data) => ({ res, data })))
      .then(({ res, data }) => {
        if (!res.ok || !data.ok) {
          const error = data.error || {};
          const err = new Error(
            error.message || res.statusText || "the vision request failed");
          err.type = error.type
            || (res.status === 409 ? "unavailable" : "ai_error");
          if (error.jobId) err.jobId = error.jobId;
          copyConflictFields(err, error);
          throw err;
        }
        return data.result;
      });
  }

  const aiModels = {
    list: () => fetch("/api/ai/runtime", { headers: callHeaders({}) }).then((r) => r.json()),
    catalog: () => fetch("/api/ai/catalog", { headers: callHeaders({}) }).then((r) => r.json()),
    // `opts.capability` says WHICH RUNNER gets the repo ("text-generation",
    // "text-to-image", "automatic-speech-recognition", "text-to-video"). Left
    // out, the server
    // infers it from what the repo is — the cached snapshot's format first, then
    // the catalog, then text generation for a cold unknown id (D321). Pass it
    // whenever the page already knows: inference cannot read a repo that is not
    // downloaded yet, and this argument is the difference between a whisper
    // model loading and mlx-lm reporting it as a corrupt text model.
    load: (model, opts) =>
      aiPost("/api/ai/runtime/load", { model, ...(opts || {}) }),
    download: (model, opts) =>
      aiPost("/api/ai/runtime/download", { model, ...(opts || {}) }),
    // Either a model id or `{capability}`. A page holding an Unload button
    // usually means "release whatever is resident", and it does NOT reliably
    // know which model that is — the one loaded may not be the one its dropdown
    // is showing (another page, or the AI Models page, can load a different
    // one). Passing the selected id there unloads nothing and leaves the real
    // resident model in memory, so the capability form is the honest one.
    unload: (model) =>
      aiPost("/api/ai/runtime/unload",
             typeof model === "string" || model == null
               ? { model } : { capability: model.capability }),
  };
  // `fused.ai` is a NAMESPACE, not a function. Text used to be the callable
  // and the other four capabilities hung off it as properties, which made text
  // read as the special one; it is not, and a fifth verb hanging off a
  // function is a shape no other part of the bridge has. `fused.ai(...)`
  // now throws "fused.ai is not a function" — a hard break taken on purpose
  // over `ai.text = ai` (D631): an alias keeps the old reading alive in every
  // page written from now on.
  const ai = {
    text: aiText,
    models: aiModels,
    image: aiImage,
    video: aiVideo,
    speech: aiSpeech,
    transcribe: aiTranscribe,
    embed: aiEmbed,
    decide: aiDecide,
    vision: aiVision,
    // Stop the generation in flight on a local model, keeping it loaded — the
    // next message answers straight away. Resolves false when there was
    // nothing to stop, which is not an error: a Stop pressed as the last token
    // lands should be a no-op.
    cancel: (capability) =>
      aiPost("/api/ai/cancel", capability ? { capability } : {}).then((r) => !!r.cancelled),
  };

  // -------------------------------------------------------------- fused.watchJob
  //
  // The READ side of the download manager, and the half trackJob never had.
  //
  // Named as trackJob's sibling on purpose (D244 named that one `trackJob` and
  // not `job` because a bare `fused.job(...)` reads as the job itself rather
  // than as a handle). The pair is the distinction: TRACK takes a spec and
  // creates a row for work this page runs; WATCH takes an id and observes work
  // it did not start.
  //
  // trackJob is for work THIS PAGE runs: it writes progress and reads back a
  // cancel REQUEST it then honours itself. But a page can now start work the
  // SERVER runs — a model load, an image generation — and it has every reason to
  // show that progress inline and offer a ✕ for it. That job is not the page's
  // to report and its cancel is not advisory: the server owns the process and
  // can really stop it.
  //
  // So: observe by id, poll while it lives, cancel for real.
  function watchJob(id) {
    let stopped = false;
    async function get() {
      const res = await fetch("/api/jobs", { headers: callHeaders({}) });
      const data = await res.json().catch(() => ({}));
      return (data.jobs || []).find((j) => j.id === id) || null;
    }
    return {
      get,
      // Resolves when the job reaches a terminal state; calls back on the way.
      // Polling rather than a socket: the manager is already polling, jobs tick
      // about once a second, and a page that navigates away simply stops.
      //
      // Resolves with NULL when the row is gone — either stop() was called, or
      // it was there and vanished. A finished record is dropped after its
      // retention window (SPEC BG-6), which a backgrounded tab can easily sleep
      // straight through on a render that takes minutes; polling forever for a
      // row that is never coming back is a promise that never settles.
      async watch(onUpdate, intervalMs) {
        const every = Math.max(200, intervalMs || 700);
        let seen = false;
        let missing = 0;
        for (;;) {
          if (stopped) return null;
          const record = await get().catch(() => null);
          if (record) {
            seen = true;
            missing = 0;
            if (typeof onUpdate === "function") onUpdate(record);
            if (record.state !== "running") return record;
          } else if (seen && ++missing >= 5) {
            return null;
          }
          await new Promise((r) => setTimeout(r, every));
        }
      },
      stop() {
        stopped = true;
      },
      // A real stop for a server-owned job; for a page-owned one this is the
      // same request trackJob's own reporter reads back off its next tick.
      cancel: () =>
        fetch("/api/jobs/" + encodeURIComponent(id) + "/cancel", {
          method: "POST",
          headers: callHeaders({ "X-Fused": "1" }),
        }).then((r) => r.ok),
    };
  }

  // --------------------------------------------------------- fused.fileIndex
  //
  // The file index, readable from a page without hand-rolling fetch(). Named
  // `fileIndex` and not `index` because "index" says nothing about what is in
  // it, and not `files` because `readFile`/`writeFile`/`stat` above are the file
  // I/O surface — this queries an INDEX OF files, and never touches one.
  //
  // Both methods resolve with the endpoint's own payload PLUS a normalized
  // `ready` object, and that envelope is the reason this exists rather than a
  // convenience wrapper. `/api/index/query` answers `{ok, columns, rows}`: a
  // page that renders its zero rows as an answer cannot tell "nothing matches"
  // from "no index has ever been built", and rendering the second as the first
  // is a silent lie (routers/git_repos.py's docstring calls that "the original
  // silent lie and the reason any of this exists"). So:
  //
  //   ready = { indexed, scanning, stale, reason }
  //
  // `indexed` — a compacted index exists at all. `scanning` — a scan is in
  // flight; independent of indexed, because a rescan keeps serving the last
  // completed generation. `stale` — the answer may be behind the filesystem
  // (a scan running, or a slice built under superseded ignore rules). `reason`
  // — why not ready: "no-index" (nothing built), "outdated" (the rule that
  // would produce these rows never ran), "not-covered" (the index exists but
  // has not visited this root), else null.
  //
  // A field is `null` when THIS response cannot say, never a guess. `search`
  // answers `covered`/`fresh`/`age_s` itself, so it needs no second request —
  // which matters, because it is the per-keystroke corpus path and doubling its
  // request count to learn `scanning` is a bad trade; it is the one method that
  // reports `scanning: null`. `query` piggybacks one cheap `/api/index/status`
  // GET in parallel.
  //
  // fused-file-index:start
  //   Self-contained on purpose: this block reaches only for `fetch` and
  //   `callHeaders`, so tests/test_index_runtime.py can extract it between
  //   these sentinels and run it under node against a stubbed server. Keep it
  //   that way — a DOM or module reference here breaks those tests, which are
  //   the only ones that check behaviour rather than spelling.
  //
  //   TWO methods, deliberately: `search` and `query`. `query` is read-only SQL
  //   over the same `files`/`dirs` views /api/index/stats reads, so wrapping
  //   stats too was a second spelling of one capability; readiness rides on
  //   every response, so `status` was not needed as a method either. Scanning,
  //   config and the repos derivation stay raw-fetch-only (with `X-Fused: 1`) —
  //   managing the index is a shell action, not something a render path does.
  function fileIndexUrl(path, params) {
    const qs = new URLSearchParams();
    Object.keys(params || {}).forEach((key) => {
      const value = params[key];
      // An omitted option must mean "the server's default", not "the empty
      // string": `root=` on /api/index/search is a 400, and an empty `limit=`
      // fails the int parse rather than meaning the default.
      if (value === undefined || value === null || value === "") return;
      qs.set(key, String(value));
    });
    const search = qs.toString();
    return search ? path + "?" + search : path;
  }

  // Three response shapes reach here, and the shell collapses the same three in
  // frontend/src/platform/lib/index-query.ts (`outcomeFrom`): success, a flat
  // {error: "message"}, and the AI relay's nested {error: {type, message}} —
  // which read naively renders as "[object Object]".
  //
  // Rejection style follows runPython and fused.ai rather than inventing a
  // second one in this file: an Error whose `.message` is the server's sentence
  // verbatim (a duckdb "Binder Error: no such column: nope" is the answer the
  // user needs) and whose `.type` is for programs.
  function fileIndexError(status, data) {
    const raw = data && data.error;
    let message = "";
    let type = "";
    if (typeof raw === "string") {
      message = raw;
    } else if (raw && typeof raw === "object") {
      if (typeof raw.message === "string") message = raw.message;
      if (typeof raw.type === "string") type = raw.type;
    }
    const err = new Error(message || "HTTP " + status);
    err.type = type || (status === 403 ? "forbidden" : "bad_request");
    err.status = status;
    return err;
  }

  // `errorIsData` is set by the ONE route whose success shape includes `error`;
  // see fileIndexStatusGet. Stated per call site on purpose — sniffing the
  // payload for a tell (`"running" in data`) would decide the question from
  // whichever keys a response happened to carry.
  function fileIndexJson(res, errorIsData) {
    return res
      .json()
      .catch(() => null) // a 500 with an HTML body still has to reject readably
      .then((data) => {
        if (!res.ok) throw fileIndexError(res.status, data);
        // A 2xx carrying `error` should not happen on the routes that mean it as
        // a failure, but an error rendered as an empty result is the failure this
        // API exists to prevent, so it is refused rather than returned.
        if (data && data.error && !errorIsData) throw fileIndexError(res.status, data);
        return data || {};
      });
  }

  function fileIndexGet(path, params, errorIsData) {
    return fetch(fileIndexUrl(path, params), { headers: callHeaders() })
      .then((res) => fileIndexJson(res, errorIsData));
  }

  // The readiness probe. Not a public method — `query`'s envelope is what a page
  // reads — but the one GET whose `error` is DATA: derive_state (index/runner.py)
  // seeds it null and fills it from `run_end`, and _with_liveness writes the
  // abandoned-worker sentence into it. Refusing a 2xx `error` here rejected the
  // probe and so blinded the envelope of every call beside it until the dead run
  // was pruned.
  function fileIndexStatusGet(params) {
    return fileIndexGet("/api/index/status", params, true);
  }

  // X-Fused on the POST. `_require_fused` (server/common.py) 403s a POST without
  // it — not authentication, a cross-origin-preflight tripwire — and baking it in
  // here keeps the convention in one place instead of teaching every app author
  // to set it by hand (which the raw-fetch routes below still require).
  function fileIndexPost(path, body) {
    return fetch(path, {
      method: "POST",
      headers: callHeaders({ "Content-Type": "application/json", "X-Fused": "1" }),
      body: JSON.stringify(body || {}),
    }).then(fileIndexJson);
  }

  function fileIndexReady(indexed, scanning, stale, reason) {
    const bit = (v) => (v === null || v === undefined ? null : !!v);
    return { indexed: bit(indexed), scanning: bit(scanning), stale: bit(stale),
             reason: reason || null };
  }

  // The envelope from a /api/index/status payload — the piggybacked source for
  // `query`, whose own response cannot say.
  //
  // `stale` is `scanning` and nothing more here: /api/index/status exposes no
  // applied-ignore signature, so an index whose slices were built under
  // superseded rules reads as fresh through it. `search()` is the one method that
  // can do better, and it does — it reports its own age.
  function fileIndexReadyFromStatus(status) {
    const indexed = !!(status && (status.indexed || status.has_index));
    const scanning = !!(status && status.scanning);
    return fileIndexReady(indexed, scanning, scanning, indexed ? null : "no-index");
  }

  // Run `call` and one status GET together, and hand back the payload with an
  // envelope. The probe failing must neither fail the call it describes nor
  // answer for it — an all-null envelope is exactly "this response cannot say".
  function fileIndexWithStatus(call) {
    return Promise.all([
      call,
      fileIndexStatusGet().then(fileIndexReadyFromStatus,
                                () => fileIndexReady(null, null, null, null)),
    ]).then(([data, ready]) => Object.assign({}, data, { ready: ready }));
  }

  function fileIndexSearch(opts) {
    opts = opts || {};
    return fileIndexGet("/api/index/search", {
      root: opts.root, q: opts.q, limit: opts.limit,
    }).then((data) => {
      // `covered: false` deliberately collapses "no index", "not covered" and
      // "a scan is running" into one false, because a search box treats all
      // three the same way (query.search_under). The envelope un-collapses the
      // one a caller actually has to distinguish: a never-built index answers
      // `updated: null`, while a built index that has simply not visited this
      // root answers with its last compaction time.
      const covered = data.covered === true;
      const built = covered || (data.updated !== null && data.updated !== undefined);
      return Object.assign({}, data, {
        ready: fileIndexReady(built, null, built ? data.fresh !== true : null,
                              built ? (covered ? null : "not-covered") : "no-index"),
      });
    });
  }

  // The workhorse, and the reason `stats` is not a separate method: totals, a
  // per-extension breakdown and a path match are all SELECTs over `files`/`dirs`,
  // and the guard (index/query.py) is the same one that route reads through.
  function fileIndexQuery(opts) {
    opts = opts || {};
    const body = { sql: opts.sql };
    if (opts.limit !== undefined) body.limit = opts.limit;
    return fileIndexWithStatus(fileIndexPost("/api/index/query", body));
  }

  const fileIndex = { search: fileIndexSearch, query: fileIndexQuery };
  // fused-file-index:end

  // ------------------------------------------------------------- fused.tasks
  //
  // fused.tasks — the Tasks page's own verbs, for an app. A task is a Claude
  // conversation (running, finished, or scheduled and not started yet); the
  // server owns every fact about it and this is a thin, typed door onto the
  // same routes the shell's Tasks page reads (routers/tasks.py).
  //
  // ONE LONG-POLL PER DOCUMENT PER SCOPE. `watch` and every TaskHandle ride a
  // shared loop over `/api/tasks/changes`, refcounted: it starts with the first
  // subscriber and stops with the last. Twelve watchers must not be twelve
  // sockets — the browser caps an origin at six, and the shell learned that the
  // hard way (frontend/src/shell/tasksPulse.ts, whose loop this mirrors: a full
  // listing first, deltas folded in, `full` answered by a re-read, a 20 s floor
  // re-read under it, and hidden tabs sitting the poll out). The scope is the
  // one thing that cannot be shared — "app", "all" and "under=<dir>" are
  // different server questions — so there is one loop per scope key in use
  // (see TASKS_APP_SCOPE), each refcounted the same way.
  const TASKS_CHANGES_WAIT_S = 25;
  const TASKS_BACKOFF_MS = 3000;
  const TASKS_FLOOR_MS = 20000;
  const TASKS_CATCH_UP_MS = 1000;
  // What a task is while it is still going. `done` resolves once a row says
  // anything else (done, archived) — see taskHandle for the confirm rule.
  // A task waiting on the human (a parked permission card, a question) is
  // still live: `done` settling on the first tool call would make a "default"
  // permission-mode task look finished the moment it asked to do anything.
  const TASK_LIVE = { upcoming: 1, queued: 1, in_progress: 1, needs_attention: 1, blocked: 1 };
  // Statuses that prove a turn really started — the evidence `done` waits for
  // before it believes a quiet row (taskHandle).
  const TASK_SEEN_RUNNING = { in_progress: 1, needs_attention: 1, blocked: 1 };
  // The server's running-mark TTL (tasks_watch.MARK_TTL_SEC): past it, a row
  // that still reads quiet is quiet.
  const TASKS_CONFIRM_MS = 15000;

  // A SCOPE KEY is the listing's own query string: "scope=app" (this page's
  // app, resolved server-side from X-Fused-Page), "under=<abs dir>" (one
  // folder, for a handle whose task targets elsewhere), or "" (every task,
  // only when a caller asks for scope "all"). Feeds are keyed by it too, so
  // a page is never sent rows it did not ask about (D890).
  const TASKS_APP_SCOPE = "scope=app";

  function taskScope(opts) {
    return opts && opts.scope === "all" ? "" : TASKS_APP_SCOPE;
  }

  // The folder a target names: a last segment with an extension is a file and
  // its parent is the folder; anything else is taken as the folder itself.
  function taskUnderScope(target) {
    let p = String(target).replace(/[\\/]+$/, "");
    const cut = Math.max(p.lastIndexOf("/"), p.lastIndexOf("\\"));
    const base = p.slice(cut + 1);
    if (cut > 0 && base.lastIndexOf(".") > 0) p = p.slice(0, cut);
    return new URLSearchParams({ under: p }).toString();
  }

  function tasksQuery(scopeKey, extra) {
    const q = new URLSearchParams(scopeKey || "");
    Object.keys(extra || {}).forEach((k) => q.set(k, extra[k]));
    const s = q.toString();
    return s ? "?" + s : "";
  }

  // Rejects the way the other bridge calls do — an Error whose message is the
  // server's own sentence — plus `.status` and `.error` so a caller can branch
  // on a 404 without parsing words. FastAPI's HTTPException answers `detail`
  // rather than `error`; both are read.
  function taskError(status, said) {
    const err = new Error(said);
    err.status = status;
    err.error = said;
    return err;
  }

  async function taskFetch(method, url, body, signal) {
    const init = { method: method, signal: signal || undefined };
    if (method === "GET") {
      init.headers = callHeaders();
    } else {
      init.headers = callHeaders({ "Content-Type": "application/json", "X-Fused": "1" });
      init.body = JSON.stringify(body || {});
    }
    const res = await fetch(url, init);
    // A non-JSON body (proxy 502, HTML error page) reads as `{}` so the status
    // still produces an Error with a status on it.
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const said =
        (data && typeof data.error === "string" && data.error) ||
        (data && typeof data.detail === "string" && data.detail) ||
        "HTTP " + res.status;
      throw taskError(res.status, said);
    }
    return data;
  }

  function taskPath(key, tail) {
    return "/api/tasks/" + encodeURIComponent(String(key)) + (tail || "");
  }

  // Client-side filters. `archived: false` (the default) drops archived rows;
  // `true` keeps them beside the rest. An explicit `status` list wins over
  // both — asking for ["archived"] is asking for archived rows.
  function taskFilter(opts) {
    opts = opts || {};
    const statuses = Array.isArray(opts.status) && opts.status.length ? opts.status : null;
    const archived = opts.archived === true;
    return (row) => {
      if (!row || !row.key) return false;
      if (statuses) return statuses.indexOf(row.status) !== -1;
      return archived || row.status !== "archived";
    };
  }

  function pendingEntry(key) {
    return typeof key === "string" && key.indexOf("pending:") === 0 ? key.slice(8) : "";
  }

  async function tasksListing(scope) {
    const data = await taskFetch("GET", "/api/tasks" + tasksQuery(scope));
    const rows = Array.isArray(data && data.tasks) ? data.tasks : [];
    return { rows: rows.filter((r) => r && r.key), generation: data && data.generation };
  }

  function tasksList(opts) {
    return Promise.resolve().then(() =>
      tasksListing(taskScope(opts)).then((l) => l.rows.filter(taskFilter(opts)))
    );
  }

  // A key answers for its own row, and a `pending:<entry>` key a task wore
  // before its session started also answers for the row carrying that entry.
  // Scoped like list(): a key outside this app answers null unless the
  // caller asked for {scope: "all"}.
  function tasksGet(key, opts) {
    return tasksGetIn(key, taskScope(opts));
  }

  function tasksGetIn(key, scopeKey) {
    return Promise.resolve().then(() =>
      tasksListing(scopeKey).then((l) => {
        const exact = l.rows.find((r) => r.key === key);
        if (exact) return exact;
        const entry = pendingEntry(key);
        return (entry && l.rows.find((r) => r.entry_id === entry)) || null;
      })
    );
  }

  // ---- the shared change feed -------------------------------------------------
  const taskFeeds = {};

  function taskFeed(scope) {
    if (!taskFeeds[scope]) {
      taskFeeds[scope] = {
        scope: scope,
        subs: new Set(),
        rows: null, // Map key -> row once the first listing lands, newest first
        gen: -1,
        stopped: true,
        run: 0, // bumped per start/stop so a stale loop can see it was replaced
        abort: null,
        floor: null,
        wake: null,
        seat: 0,
        catchingUp: false,
      };
    }
    return taskFeeds[scope];
  }

  function feedEmit(feed, change) {
    feed.subs.forEach((sub) => {
      try {
        sub(change);
      } catch (e) {
        console.error("[fused.tasks] a watch callback threw:", e);
      }
    });
  }

  function feedRows(feed) {
    return feed.rows ? Array.from(feed.rows.values()) : [];
  }

  function taskSleep(ms) {
    return new Promise((r) => setTimeout(r, ms));
  }

  async function feedLoad(feed) {
    const mine = ++feed.seat;
    try {
      const l = await tasksListing(feed.scope);
      if (feed.stopped || feed.seat !== mine) return;
      feed.catchingUp = false;
      // A listing that left before a delta landed is OLDER than what is held.
      if (typeof l.generation === "number") {
        if (feed.rows && l.generation < feed.gen) return;
        if (feed.gen < 0 || l.generation > feed.gen) feed.gen = l.generation;
      }
      const prev = feed.rows;
      feed.rows = new Map();
      l.rows.forEach((r) => feed.rows.set(r.key, r));
      const gone = prev ? Array.from(prev.keys()).filter((k) => !feed.rows.has(k)) : [];
      feedEmit(feed, { full: true, rows: l.rows, gone: gone });
    } catch (e) {
      // A failed read keeps what is held: the next floor read or delta catches
      // up, and blanking a page's list on one hiccup is worse.
      if (feed.stopped || feed.seat !== mine) return;
      feed.catchingUp = false;
    }
  }

  // THE LONG-POLL'S TRANSPORT: `/api/tasks/changes` over ONE WebSocket per
  // page (routers/tasks.py `api_tasks_changes_ws`), the GET as the fallback.
  // A plain-JS copy of the shell's platform/lib/tasksChangesSocket.ts — a page
  // has no bundler — so keep the two in step.
  //
  // Why (measured 2026-10-08): the native app's WKWebView windows share one
  // data store, and WebKit allows six HTTP/1.1 connections per host:port
  // across all of them. Parked 25 s GETs — the shell's, every embed's, and a
  // page's `fused.tasks.watch` — filled those six alone, and this page's own
  // runPython then queued browser-side behind them. WebSockets are not counted
  // against that cap (the same reason /api/fs/events is one, D74).
  //
  // Requests ride the socket by id; the answer is the GET's JSON exactly, and
  // a refusal the GET would have answered with a status rejects with the same
  // taskError, so feedWatch's backoff and abort handling cover both. A socket
  // that fails to open, or closes before ANY reply, means this page cannot
  // have one (a LAN peer, a sandboxed `Origin: null` frame): HTTP for the
  // page's lifetime, and the request that found out is re-asked over its GET.
  // One that answered and then dropped is a server restart: in-flight
  // requests reject, and the next one reconnects after a doubling backoff.
  //
  // The socket cannot carry headers, so `page` is the X-Fused-Page value
  // (percent-encoded, as callHeaders sends it) — what `scope=app` resolves
  // against. Not in the app call log, which only sees HTTP requests.
  const TASKS_WS = {
    transport: "unknown", // "unknown" | "ws" | "http"
    sock: null,
    opening: null,
    nextId: 0,
    pending: new Map(),
    retryAt: 0,
    retryMs: 0,
  };
  const TASKS_WS_RETRY_MIN_MS = 1000;
  const TASKS_WS_RETRY_MAX_MS = 30000;
  // How long past its own `wait` a request may go unanswered: a half-open
  // socket would otherwise park the loop for good, where a GET would error.
  const TASKS_WS_GRACE_MS = 15000;

  function tasksWsBackoff() {
    const w = TASKS_WS;
    w.retryMs = Math.min(TASKS_WS_RETRY_MAX_MS, w.retryMs ? w.retryMs * 2 : TASKS_WS_RETRY_MIN_MS);
    w.retryAt = Date.now() + w.retryMs;
  }

  // Settle every request still waiting on socket `s`: re-asked over its GET
  // (`fallback`) when the socket never worked, else rejected for the backoff.
  function tasksWsSettle(s, fallback) {
    TASKS_WS.pending.forEach((p, id) => {
      if (p.sock !== s) return;
      TASKS_WS.pending.delete(id);
      clearTimeout(p.timer);
      p.unabort();
      if (fallback) p.fallback();
      else p.reject(new Error("tasks changes socket closed"));
    });
  }

  function tasksWsConnect() {
    const w = TASKS_WS;
    if (w.sock && w.sock.readyState === WebSocket.OPEN) return Promise.resolve(w.sock);
    if (w.opening) return w.opening;
    const attempt = new Promise((resolve, reject) => {
      let s;
      try {
        const proto = window.location.protocol === "https:" ? "wss://" : "ws://";
        s = new WebSocket(proto + window.location.host + "/api/tasks/changes/ws");
      } catch (e) {
        reject(e);
        return;
      }
      let opened = false;
      s.onopen = () => {
        opened = true;
        w.sock = s;
        resolve(s);
      };
      s.onmessage = (ev) => {
        let msg;
        try {
          msg = JSON.parse(ev.data);
        } catch (e) {
          return;
        }
        if (!msg || typeof msg !== "object") return;
        // The first reply proves the transport for this page.
        w.transport = "ws";
        w.retryMs = 0;
        w.retryAt = 0;
        const p = typeof msg.id === "number" ? w.pending.get(msg.id) : null;
        if (!p) return; // aborted or timed out while the server answered
        w.pending.delete(msg.id);
        clearTimeout(p.timer);
        p.unabort();
        if (typeof msg.error === "string") {
          p.reject(taskError(typeof msg.status === "number" ? msg.status : 500, msg.error));
          return;
        }
        delete msg.id;
        p.resolve(msg);
      };
      // `error` is always followed by `close`, which does the bookkeeping.
      s.onerror = () => {};
      s.onclose = () => {
        if (w.sock === s) w.sock = null;
        if (!opened) {
          reject(new Error("tasks changes socket did not open"));
          return;
        }
        if (w.transport === "unknown") {
          w.transport = "http";
          tasksWsSettle(s, true);
        } else {
          tasksWsBackoff();
          tasksWsSettle(s, false);
        }
      };
    });
    w.opening = attempt;
    const clear = () => {
      if (w.opening === attempt) w.opening = null;
    };
    attempt.then(clear, clear);
    return attempt;
  }

  function tasksAbortError() {
    try {
      return new DOMException("The operation was aborted.", "AbortError");
    } catch (e) {
      const err = new Error("The operation was aborted.");
      err.name = "AbortError";
      return err;
    }
  }

  // One `/api/tasks/changes` question for `scopeKey` (a feed's query string).
  async function tasksChanges(scopeKey, since, signal) {
    const w = TASKS_WS;
    const http = () =>
      taskFetch(
        "GET",
        "/api/tasks/changes" +
          tasksQuery(scopeKey, { since: String(since), wait: String(TASKS_CHANGES_WAIT_S) }),
        null,
        signal
      );
    if (w.transport === "http" || typeof WebSocket !== "function" || !window.location.host) {
      return http();
    }
    if (signal && signal.aborted) throw tasksAbortError();
    if (w.transport === "ws" && !(w.sock && w.sock.readyState === WebSocket.OPEN) && Date.now() < w.retryAt) {
      throw new Error("tasks changes socket reconnecting");
    }
    let s;
    try {
      s = await tasksWsConnect();
    } catch (e) {
      // Never opened: before any reply ever landed, this page has no socket —
      // HTTP for good, and this request goes there now. After, the server is
      // down or restarting: reject, back off, retry. `!== "ws"`, not
      // `=== "unknown"`: callers sharing one failed open must ALL fall back,
      // and the first of them has already flipped it to "http".
      if (w.transport !== "ws") {
        w.transport = "http";
        return http();
      }
      tasksWsBackoff();
      throw e;
    }
    if (signal && signal.aborted) throw tasksAbortError();
    const id = ++w.nextId;
    const q = new URLSearchParams(scopeKey || "");
    const msg = { id: id, since: since, wait: TASKS_CHANGES_WAIT_S };
    if (q.get("under")) msg.under = q.get("under");
    if (q.get("scope")) msg.scope = q.get("scope");
    const page = ownQuery("path");
    if (page) msg.page = encodeURIComponent(page);
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        if (!w.pending.delete(id)) return;
        clearTimeout(entry.timer);
        // Tell the server too, so its waiter goes now rather than in 25 s.
        try {
          if (s.readyState === WebSocket.OPEN) s.send(JSON.stringify({ cancel: id }));
        } catch (e) {
          /* the socket is going anyway */
        }
        reject(tasksAbortError());
      };
      const entry = {
        sock: s,
        resolve: resolve,
        reject: reject,
        fallback: () => {
          http().then(resolve, reject);
        },
        timer: setTimeout(() => {
          if (!w.pending.delete(id)) return;
          entry.unabort();
          try {
            s.send(JSON.stringify({ cancel: id }));
          } catch (e) {
            /* already closed */
          }
          // No reply past its own wait + grace: the socket is half-open.
          // Leaving it current would time out every later request too, so
          // close it — onclose then settles the rest and backs off, and the
          // next request redials.
          if (w.sock === s) {
            try {
              s.close();
            } catch (e) {
              /* already closing */
            }
          }
          reject(new Error("tasks changes socket: no reply"));
        }, TASKS_CHANGES_WAIT_S * 1000 + TASKS_WS_GRACE_MS),
        unabort: () => {
          if (signal) signal.removeEventListener("abort", onAbort);
        },
      };
      w.pending.set(id, entry);
      if (signal) signal.addEventListener("abort", onAbort);
      try {
        s.send(JSON.stringify(msg));
      } catch (e) {
        w.pending.delete(id);
        clearTimeout(entry.timer);
        entry.unabort();
        reject(e);
      }
    });
  }

  function feedFold(feed, rows, gone) {
    const next = new Map();
    // Rows that moved had activity: they go to the front, newest first like
    // the listing itself.
    rows.forEach((r) => next.set(r.key, r));
    (feed.rows || new Map()).forEach((r, k) => {
      if (!next.has(k) && gone.indexOf(k) === -1) next.set(k, r);
    });
    feed.rows = next;
  }

  async function feedWatch(feed, run) {
    const live = () => !feed.stopped && feed.run === run;
    while (live()) {
      if (document.hidden) {
        await new Promise((resolve) => {
          const fire = () => {
            document.removeEventListener("visibilitychange", fire);
            if (feed.wake === fire) feed.wake = null;
            resolve();
          };
          feed.wake = fire;
          document.addEventListener("visibilitychange", fire);
        });
        continue;
      }
      const ctl = new AbortController();
      feed.abort = ctl;
      let r;
      try {
        // `since` is the listing's own generation when it sent one, so
        // nothing slips between "listed at N" and "changes since N"; else -1,
        // a handshake that only learns the generation. Over the page's socket
        // where it has one, the GET otherwise (tasksChanges, above).
        r = await tasksChanges(feed.scope, feed.gen, ctl.signal);
      } catch (e) {
        if (ctl.signal.aborted || !live()) return;
        await taskSleep(TASKS_BACKOFF_MS);
        continue;
      } finally {
        if (feed.abort === ctl) feed.abort = null;
      }
      if (!live()) return;
      const handshake = feed.gen < 0;
      if (typeof r.generation === "number") feed.gen = r.generation;
      if (handshake) continue;
      if (r.full) {
        // A server that restarted counts from zero again: forget the
        // generation FIRST or the stale guard refuses the catch-up read, and
        // fold nothing in until that read lands.
        feed.gen = -1;
        feed.catchingUp = true;
        feedLoad(feed);
        await taskSleep(TASKS_CATCH_UP_MS);
        continue;
      }
      if (feed.catchingUp) continue;
      const rows = Array.isArray(r.rows) ? r.rows.filter((x) => x && x.key) : [];
      const gone = Array.isArray(r.gone) ? r.gone : [];
      if (!rows.length && !gone.length) continue;
      const before = new Set(feed.rows ? feed.rows.keys() : []);
      // The server filters `rows` by scope but not `gone`: a key this feed
      // never held is news about somebody else's task, and is dropped here.
      const held = gone.filter((k) => before.has(k));
      if (!rows.length && !held.length) continue;
      feedFold(feed, rows, held);
      feedEmit(feed, { full: false, rows: rows, gone: held, before: before });
    }
  }

  function feedStart(feed) {
    feed.stopped = false;
    const run = ++feed.run;
    feed.gen = -1;
    feed.rows = null;
    feed.catchingUp = false;
    feedLoad(feed).then(() => {
      if (!feed.stopped && feed.run === run) feedWatch(feed, run);
    });
    // The floor: the watcher is how news arrives, this is the answer to one
    // that missed something (a scheduled message going out on the server's
    // own tick writes no transcript).
    feed.floor = setInterval(() => {
      if (!document.hidden) feedLoad(feed);
    }, TASKS_FLOOR_MS);
  }

  function feedStop(feed) {
    feed.stopped = true;
    feed.run++;
    feed.seat++;
    if (feed.abort) feed.abort.abort();
    feed.abort = null;
    if (feed.floor) clearInterval(feed.floor);
    feed.floor = null;
    if (feed.wake) feed.wake();
    feed.rows = null;
  }

  // Subscribe `sub(change)` to a scope's feed. A late subscriber is REPLAYED
  // what is held, on a microtask, so a throwing callback can never throw out
  // of the call that subscribed it.
  function feedSubscribe(scope, sub) {
    const feed = taskFeed(scope);
    feed.subs.add(sub);
    if (feed.stopped) feedStart(feed);
    else if (feed.rows) {
      Promise.resolve().then(() => {
        if (!feed.subs.has(sub) || !feed.rows) return;
        try {
          sub({ full: true, rows: feedRows(feed), gone: [], replay: true });
        } catch (e) {
          console.error("[fused.tasks] a watch callback threw:", e);
        }
      });
    }
    let subscribed = true;
    return () => {
      if (!subscribed) return;
      subscribed = false;
      feed.subs.delete(sub);
      if (!feed.subs.size) feedStop(feed);
    };
  }

  // fused.tasks.watch(fn, opts) — fn(rows, change): `rows` is the current
  // listing through opts' filters, `change` is {full, rows, gone} — `full`
  // for a whole (re-)read, else exactly the rows that moved and the keys that
  // left, unfiltered. Never throws; returns the unsubscribe.
  function tasksWatch(fn, opts) {
    if (typeof fn !== "function") return () => {};
    const scope = taskScope(opts);
    const keep = taskFilter(opts);
    const feed = taskFeed(scope);
    return feedSubscribe(scope, (change) => {
      fn(feedRows(feed).filter(keep), {
        full: !!change.full,
        rows: change.rows,
        gone: change.gone,
      });
    });
  }

  // ---- verbs ------------------------------------------------------------------
  function tasksSend(key, text, opts) {
    return Promise.resolve().then(() => {
      const body = { text: text };
      if (opts && opts.model) body.model = opts.model;
      if (opts && opts.effort) body.effort = opts.effort;
      return taskFetch("POST", taskPath(key, "/send"), body).then((d) => ({
        queued: !!(d && d.queued),
        key: (d && d.key) || key,
      }));
    });
  }

  function tasksPostKey(path, key) {
    return Promise.resolve()
      .then(() => taskFetch("POST", path, { key: key }))
      .then(() => undefined);
  }

  function tasksCancel(key) {
    return Promise.resolve()
      .then(() => taskFetch("POST", taskPath(key, "/cancel"), {}))
      .then(() => undefined);
  }

  function tasksMarkRead(key, messageId) {
    const body = messageId ? { key: key, message_id: messageId } : { key: key, all: true };
    return Promise.resolve()
      .then(() => taskFetch("POST", "/api/tasks/read", body))
      .then(() => undefined);
  }

  function tasksMessages(key) {
    return Promise.resolve()
      .then(() => taskFetch("GET", taskPath(key, "/messages")))
      .then((d) => (Array.isArray(d && d.messages) ? d.messages : []));
  }

  // The row a key names, for the two routes keyed by SESSION id rather than
  // task key. A task that has not started has no session, and says so with a
  // 409 rather than writing a record under a name nothing will read.
  function taskSessionRow(key, opts) {
    return tasksGet(key, opts).then((row) => {
      if (!row) throw taskError(404, "no task with key " + JSON.stringify(key));
      if (!row.session_id) throw taskError(409, "task " + key + " has not started a session yet");
      return row;
    });
  }

  // opts: {file} to read the transcript against another chat file than the
  // task's target, {native: true} for the app-state reads as in-stream notices,
  // {scope: "all"} to find a task outside this app (as get()).
  function tasksTranscript(key, opts) {
    return taskSessionRow(key, opts).then((row) => {
      const q = new URLSearchParams({
        file: (opts && opts.file) || row.target,
        session_id: row.session_id,
      });
      if (opts && opts.native) q.set("native", "1");
      return taskFetch("GET", "/api/claude-sessions/history?" + q.toString()).then((d) =>
        Array.isArray(d && d.turns) ? d.turns : []
      );
    });
  }

  // The whole transcript as ONE FILE's text: Markdown by default (the Bots
  // export's layout), or the parsed turns as JSON — `GET /api/tasks/<key>/export`.
  // opts: {format: "md"|"json"}, {scope: "all"} to find a task outside this app
  // (as get()). Resolves to the text; the page decides whether to show it,
  // feed it to a model, or hand it to the reader as a download.
  function tasksExport(key, opts) {
    const fmt = (opts && opts.format) === "json" ? "json" : "md";
    return taskSessionRow(key, opts).then(async (row) => {
      const res = await fetch(taskPath(row.key, "/export?format=" + fmt), {
        method: "GET",
        headers: callHeaders(),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw taskError(res.status,
          (data && typeof data.detail === "string" && data.detail) || "HTTP " + res.status);
      }
      return res.text();
    });
  }

  // Only the fields given: an empty field is "not saying", never "clear it".
  // opts: {scope: "all"} to find a task outside this app (as get()).
  function tasksSettings(key, patch, opts) {
    return taskSessionRow(key, opts).then((row) => {
      const body = { session_id: row.session_id, model: "", effort: "" };
      if (patch && patch.model) body.model = String(patch.model);
      if (patch && patch.effort) body.effort = String(patch.effort);
      return taskFetch("POST", "/api/tasks/settings", body).then(() => undefined);
    });
  }

  // fused.tasks.create(spec) -> TaskHandle. camelCase in, snake_case on the
  // wire; a Date `due` goes as ISO.
  function tasksCreate(spec) {
    return Promise.resolve().then(() => {
      spec = spec || {};
      const body = { prompt: spec.prompt };
      if (spec.target) body.target = spec.target;
      if (spec.title) body.title = spec.title;
      if (spec.model) body.model = spec.model;
      if (spec.effort) body.effort = spec.effort;
      if (spec.backend) body.backend = spec.backend;
      if (spec.permissionMode) body.permission_mode = spec.permissionMode;
      // `queue: false` — this task never stands in the project queue (runs
      // beside whatever owns the folder). Whatever was given travels, so a
      // wrong type is the server's 400 and not a silently queued task.
      if (spec.queue !== undefined && spec.queue !== null) body.queue = spec.queue;
      if (spec.due !== undefined && spec.due !== null) {
        body.due = spec.due instanceof Date ? spec.due.toISOString() : spec.due;
      }
      return taskFetch("POST", "/api/tasks/create", body).then((d) => {
        const entryId = (d && d.entry_id) || pendingEntry(d && d.key);
        // The server answers the folder its `?under=` accepts for the STORED
        // target (absolute; `~` and relative paths resolved). Only an older
        // server leaves it out — then the raw string is the best guess left.
        const under = d && d.under ? String(d.under) : "";
        return taskHandle((d && d.key) || "pending:" + entryId, entryId, spec, under);
      });
    });
  }

  // The key starts as `pending:<entry>` and flips to the session id once the
  // feed shows a row for the same entry — by `entry_id`, or, for a session row
  // that does not carry it, the one new row that arrives in the same answer
  // that retires the pending key (the server's gone-plus-row swap). The handle
  // rides the shared feed from creation until `done` settles, then lets go.
  function taskHandle(firstKey, entryId, spec, under) {
    let key = firstKey;
    let last = null;
    let finished = false;
    let stop = () => {};
    let settle;
    const done = new Promise((resolve) => {
      settle = resolve;
    });
    const listeners = new Set();
    // A target outside this app would never appear on the app-scoped feed, so
    // a targeted task watches ITS folder — never the whole machine (D890).
    const scope = under
      ? new URLSearchParams({ under: under }).toString()
      : spec && spec.target
        ? taskUnderScope(spec.target)
        : TASKS_APP_SCOPE;
    // WHY `done` DOES NOT TRUST THE FIRST QUIET ROW. The listing derives a
    // status, and for a few seconds after a create or a send it can still read
    // "done" — the page's create writes no running mark, unlike the chat
    // composer — before the turn shows as in_progress. So a non-live row only
    // settles `done` once this handle has SEEN the task live since the last
    // create/send; otherwise it is re-read after the server's running-mark TTL
    // (tasks_watch.MARK_TTL_SEC) and settles only if still not live. A live
    // row in between calls the confirm off.
    let sawLive = false;
    let confirm = null;

    function disarm() {
      if (confirm) clearTimeout(confirm);
      confirm = null;
    }

    function arm() {
      if (confirm || finished) return;
      confirm = setTimeout(() => {
        confirm = null;
        if (finished) return;
        tasksGetIn(key, scope).then(
          (row) => {
            if (finished) return;
            if (!row) {
              if (last) finish(last);
              return;
            }
            key = row.key;
            last = row;
            if (TASK_LIVE[row.status]) sawLive = true;
            else finish(row);
          },
          () => arm() // an unreadable listing proves nothing; look again
        );
      }, TASKS_CONFIRM_MS);
    }

    function consider(row) {
      if (TASK_SEEN_RUNNING[row.status]) sawLive = true;
      if (TASK_LIVE[row.status]) {
        disarm();
        return;
      }
      if (sawLive) finish(row);
      else arm();
    }

    function tell(row, change) {
      listeners.forEach((fn) => {
        try {
          fn(row, change);
        } catch (e) {
          console.error("[fused.tasks] a handle watch callback threw:", e);
        }
      });
    }

    function finish(row) {
      if (finished) return;
      finished = true;
      disarm();
      settle(row);
      stop();
    }

    function mine(row) {
      return row.key === key || (!!entryId && row.entry_id === entryId);
    }

    stop = feedSubscribe(scope, (change) => {
      if (finished) return;
      const rows = change.rows || [];
      let row = rows.find(mine);
      if (!row && !change.full && pendingEntry(key) && change.gone.indexOf(key) !== -1) {
        const fresh = rows.filter((r) => !change.before || !change.before.has(r.key));
        if (fresh.length === 1) row = fresh[0];
      }
      if (row) {
        key = row.key;
        last = row;
        tell(row, change);
        consider(row);
        return;
      }
      // Deleted (or archived into silence) with nothing behind it: over, as
      // far as this page can know. `done` never rejects. A FULL read that no
      // longer lists a row this handle has seen says the same thing (the floor
      // re-read, a catch-up); with no row seen yet, it is too early to say.
      if (last && (change.full || change.gone.indexOf(key) !== -1)) {
        tell(null, change);
        finish(last);
      }
    });

    return {
      get key() {
        return key;
      },
      entryId: entryId,
      get: () =>
        tasksGetIn(key, scope).then((row) => {
          if (row) {
            key = row.key;
            last = row;
          }
          return row;
        }),
      // The send route refuses a `pending:` key (409: no session to talk to
      // yet), so a handle that has not seen its flip asks once before sending.
      // A send that lands starts a new turn: the "done" row still listed is
      // the OLD turn's, so the live evidence is reset and any confirm already
      // running restarts its full window rather than settling on stale news.
      send: (text, opts) =>
        (pendingEntry(key)
          ? tasksGetIn(key, scope).then((row) => {
              if (row) {
                key = row.key;
                last = row;
              }
            })
          : Promise.resolve()
        )
          .then(() => tasksSend(key, text, opts))
          .then((res) => {
            if (!finished) {
              sawLive = false;
              disarm();
              if (last && !TASK_LIVE[last.status]) arm();
            }
            return res;
          }),
      cancel: () => tasksCancel(key),
      archive: () => tasksPostKey("/api/tasks/archive", key),
      // fn(row, change): row is the task's latest row, or null once it left
      // the listing. Replays the last row held, on a microtask.
      watch: (fn) => {
        if (typeof fn !== "function") return () => {};
        listeners.add(fn);
        if (last) {
          const row = last;
          Promise.resolve().then(() => {
            if (!listeners.has(fn)) return;
            try {
              fn(row, { full: true, rows: [row], gone: [], replay: true });
            } catch (e) {
              console.error("[fused.tasks] a handle watch callback threw:", e);
            }
          });
        }
        return () => {
          listeners.delete(fn);
        };
      },
      done: done,
    };
  }

  // The shell's Tasks UI as an <iframe> src. The SERVER builds the URL: only
  // it knows this page's app folder (from X-Fused-Page, the same resolution
  // the scoped listing uses), and the shell's param names (`embed`, `project`,
  // `view`, `peek`) then live on one side of the wire. Relative URL — the
  // shell and /render share an origin, and a same-origin frame inherits the
  // host's theme through the ancestor climb the shell already does.
  function tasksUi(args) {
    return Promise.resolve().then(() => {
      args = args || {};
      const q = [];
      if (args.view) q.push("view=" + encodeURIComponent(String(args.view)));
      if (args.task) q.push("task=" + encodeURIComponent(String(args.task)));
      q.push("scope=" + encodeURIComponent(args.scope === "all" ? "all" : "app"));
      return taskFetch("GET", "/api/tasks/ui?" + q.join("&")).then((d) => (d && d.url) || "");
    });
  }

  // The project queue's own switch: fused.tasks.queue() -> boolean,
  // fused.tasks.setQueue(on) -> boolean (as stored).
  function tasksQueue() {
    return Promise.resolve()
      .then(() => taskFetch("GET", "/api/tasks/queue"))
      .then((d) => !!(d && d.enabled));
  }
  function tasksSetQueue(on) {
    return Promise.resolve()
      .then(() => taskFetch("POST", "/api/tasks/queue", { enabled: !!on }))
      .then((d) => !!(d && d.enabled));
  }

  const tasks = {
    list: tasksList,
    get: tasksGet,
    create: tasksCreate,
    queue: tasksQueue,
    setQueue: tasksSetQueue,
    ui: tasksUi,
    send: tasksSend,
    cancel: tasksCancel,
    archive: (key) => tasksPostKey("/api/tasks/archive", key),
    unarchive: (key) => tasksPostKey("/api/tasks/unarchive", key),
    delete: (key) => tasksPostKey("/api/tasks/delete", key),
    markRead: tasksMarkRead,
    messages: tasksMessages,
    transcript: tasksTranscript,
    export: tasksExport,
    settings: tasksSettings,
    watch: tasksWatch,
  };

  // -------------------------------------------------------------- fused.bots
  //
  // fused.bots — the Bots sub-app for an app page (docs/bots.md §13): see
  // which bots exist, give one a message (a task, with images), follow THAT
  // turn and read its result. Shaped like fused.tasks: Promise verbs, the
  // server's sentence as the Error, one refcounted poll per document. Not the
  // Bots page's own routes — `GET /api/bots` runs side effects per call and
  // returns every bot.json key, `POST /send` is the web door — but a light
  // roster, `app_send`, `app_events` and `app_stop`, which stamp the task with
  // THIS app's via (`<app key>:<call id>`, the app key from X-Fused-Page, never
  // from the body) so the page reads only the events of turns it started, and
  // its messages never answer an approval card (that is the user's, at the
  // Mac). A busy bot, a popped-out browser or a take-over is a 409 with a
  // `reason`, not a queue: the app shows why and `watch` says when it is free.
  // The experts (docs/experts.md §18) are rows of the same roster, kind
  // "expert", reached the same way: the message lands in the expert's main
  // chat, and its turn is read from /api/experts/<id>/app_* (botTurn `base`).
  const BOTS_POLL_MS = 1500;
  const BOTS_BACKOFF_MS = 3000;
  const BOTS_FILE_MAX = 8 * 1024 * 1024;
  const BOTS_IMAGE_EDGE = 1568; // the API's own long-edge ceiling: a model image block is scaled to it
  const BOTS_IMAGE_TYPES = { "image/png": 1, "image/jpeg": 1, "image/gif": 1, "image/webp": 1 };
  const BOT_TURN_TERMINAL = { done: 1, failed: 1, cancelled: 1 };

  function botsListing() {
    return taskFetch("GET", "/api/bots/roster").then((d) => (Array.isArray(d && d.bots) ? d.bots : []));
  }

  // The app door's POSTs: like taskFetch, plus the 409's `reason` (busy |
  // headed | control | ended) and `task` on the Error, so a page branches
  // without parsing the sentence. Every send and stop goes through here.
  async function botsPost(url, body) {
    const res = await fetch(url, {
      method: "POST",
      headers: callHeaders({ "Content-Type": "application/json", "X-Fused": "1" }),
      body: JSON.stringify(body || {}),
    });
    const d = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = taskError(res.status, (d && typeof d.error === "string" && d.error) || "HTTP " + res.status);
      if (d && d.reason) err.reason = d.reason;
      if (d && d.task) err.task = d.task;
      throw err;
    }
    return d;
  }

  // A bot by id, else by exact name (case-insensitive). Two bots with one
  // name is an error naming both, never a guess.
  function botsResolve(who, rows) {
    const s = String(who || "").trim();
    if (!s) throw taskError(400, "which bot? give an id or a name");
    const byId = rows.find((b) => b && b.id === s);
    if (byId) return byId;
    const named = rows.filter((b) => b && String(b.name || "").toLowerCase() === s.toLowerCase());
    if (named.length === 1) return named[0];
    if (named.length > 1) {
      throw taskError(409, "two bots are called " + JSON.stringify(s) + ": use an id (" + named.map((b) => b.id).join(", ") + ")");
    }
    throw taskError(404, "no such bot: " + s);
  }

  function botsList() {
    return Promise.resolve().then(botsListing);
  }

  function botsGet(who) {
    return Promise.resolve()
      .then(botsListing)
      .then((rows) => {
        try {
          return botsResolve(who, rows);
        } catch (e) {
          if (e && e.status === 404) return null;
          throw e;
        }
      });
  }

  // ---- files: a File/Blob becomes {name, data} plus, for an image, the scaled
  // `preview` block the server pushes into the model turn (the original is
  // what lands in the bot's files/ folder).
  function botsBase64(buf) {
    const bytes = new Uint8Array(buf);
    let s = "";
    for (let i = 0; i < bytes.length; i += 0x8000) {
      s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    }
    return btoa(s);
  }

  function botsPreview(blob, type) {
    return new Promise((resolve) => {
      const url = URL.createObjectURL(blob);
      const img = new Image();
      const finish = (out) => {
        URL.revokeObjectURL(url);
        resolve(out);
      };
      img.onload = () => {
        try {
          const scale = Math.min(1, BOTS_IMAGE_EDGE / Math.max(img.naturalWidth || 1, img.naturalHeight || 1));
          const w = Math.max(1, Math.round((img.naturalWidth || 1) * scale));
          const h = Math.max(1, Math.round((img.naturalHeight || 1) * scale));
          const c = document.createElement("canvas");
          c.width = w;
          c.height = h;
          c.getContext("2d").drawImage(img, 0, 0, w, h);
          // PNG stays PNG (screenshots with text); photos go out as JPEG.
          const mt = type === "image/png" ? "image/png" : "image/jpeg";
          const dataUrl = c.toDataURL(mt, 0.85);
          finish({ media_type: mt, data: dataUrl.slice(dataUrl.indexOf(",") + 1) });
        } catch (e) {
          finish(null);
        }
      };
      img.onerror = () => finish(null);
      img.src = url;
    });
  }

  async function botsReadFile(f) {
    const blob = f instanceof Blob ? f : f && f.blob instanceof Blob ? f.blob : null;
    if (!blob) throw taskError(400, "files: each entry is a File, a Blob or {name, blob}");
    const name = (f && f.name) || (blob && blob.name) || "attachment";
    if (blob.size > BOTS_FILE_MAX) {
      throw taskError(413, name + " is " + Math.round(blob.size / 1048576) + " MB; attachments are limited to 8 MB");
    }
    const out = { name: String(name), data: botsBase64(await blob.arrayBuffer()) };
    const type = String(blob.type || "").toLowerCase();
    if (BOTS_IMAGE_TYPES[type]) {
      const pv = await botsPreview(blob, type);
      if (pv) out.preview = pv;
    }
    return out;
  }

  function botsReadFiles(opts) {
    const files = opts && Array.isArray(opts.files) ? opts.files : [];
    return Promise.all(files.map(botsReadFile));
  }

  // ---- the one poll loop: roster watchers and open turns share it; it runs
  // only while something listens, sits out a hidden tab, and backs off on an
  // error. A page that only called list() never starts it.
  const botsWatchers = new Set();
  const botsTurns = new Set();
  let botsTimer = null;
  let botsRunning = false;
  let botsVisibilityArmed = false;

  function botsSchedule(ms) {
    if (botsTimer !== null) clearTimeout(botsTimer);
    botsTimer = null;
    if (!botsWatchers.size && !botsTurns.size) return;
    botsTimer = setTimeout(botsTick, ms);
  }

  async function botsTick() {
    botsTimer = null;
    if (botsRunning || (!botsWatchers.size && !botsTurns.size)) return;
    if (document.hidden) {
      if (!botsVisibilityArmed) {
        botsVisibilityArmed = true;
        const fire = () => {
          if (document.hidden) return;
          document.removeEventListener("visibilitychange", fire);
          botsVisibilityArmed = false;
          botsSchedule(0);
        };
        document.addEventListener("visibilitychange", fire);
      }
      return;
    }
    botsRunning = true;
    let failed = false;
    try {
      if (botsWatchers.size) {
        try {
          const rows = await botsListing();
          botsWatchers.forEach((fn) => {
            try {
              fn(rows);
            } catch (e) {
              console.error("[fused.bots] a watch callback threw:", e);
            }
          });
        } catch (e) {
          failed = true;
        }
      }
      for (const t of Array.from(botsTurns)) {
        try {
          await t._poll();
        } catch (e) {
          failed = true;
        }
      }
    } finally {
      botsRunning = false;
      botsSchedule(failed ? BOTS_BACKOFF_MS : BOTS_POLL_MS);
    }
  }

  function botsWatch(fn) {
    if (typeof fn !== "function") throw new Error("fused.bots.watch needs a function");
    botsWatchers.add(fn);
    botsSchedule(0);
    let on = true;
    return () => {
      if (!on) return;
      on = false;
      botsWatchers.delete(fn);
      botsSchedule(BOTS_POLL_MS);
    };
  }

  // ---- a turn: one task this page started on one bot. Its state is derived
  // from the bot's own events with the hand-off table (docs/bots.md §11), and
  // closed by the server's `live` flag so a task that ends without a result
  // settles as failed rather than hanging. `done` never rejects.
  function botTurn(botId, addr, vision, expert) {
    // An expert is not a bot to the server (docs/experts.md §18): its turn's three routes live under /api/experts.
    const base = (expert ? "/api/experts/" : "/api/bots/") + encodeURIComponent(botId);
    const who = expert ? "expert" : "bot";
    const t = {
      bot: botId,
      addr: addr,
      vision: !!vision,
      state: "working",
      blocked: null,
      events: [],
      result: null,
    };
    let since = 0;
    let finished = false;
    let grace = 1; // one extra poll after `live` goes false, so a `done` written in the same instant is not missed
    const listeners = new Set();
    let settle;
    t.done = new Promise((resolve) => {
      settle = resolve;
    });

    function emit(ev) {
      listeners.forEach((fn) => {
        try {
          fn(ev, t);
        } catch (e) {
          console.error("[fused.bots] a turn watch callback threw:", e);
        }
      });
    }

    function finish(state, ev, text) {
      if (finished) return;
      finished = true;
      t.state = state;
      t.blocked = null;
      t.result = {
        state: state,
        text: text !== undefined ? text : ev && ev.text ? String(ev.text) : "",
        summary: (ev && ev.summary) || "",
        seq: ev ? ev.seq : null,
        artifacts: (ev && ev.artifacts) || [],
        app: (ev && ev.app) || null,
        events: t.events.slice(),
      };
      botsTurns.delete(t);
      settle(t.result);
    }

    function fold(ev) {
      if (!ev || typeof ev !== "object") return;
      if (ev.thumb) ev.thumbUrl = base + "/steps/" + encodeURIComponent(String(ev.thumb));
      t.events.push(ev);
      const role = ev.role;
      const text = String(ev.text || "");
      if (role === "done") {
        if (/^Stopped after \d+ steps without finishing\.?$/.test(text.trim())) finish("failed", ev);
        else finish("done", ev);
      } else if (role === "error") {
        if (ev.trace) finish("failed", ev); // an error without a trace is a retry, not the end
      } else if (role === "system" && text.trim() === "Stopped") {
        finish("cancelled", ev, "Stopped before it finished.");
      } else if (role === "question") {
        t.state = "blocked";
        // `login` is the card's own mark (agent_engine._login), not a reading of its wording.
        t.blocked = { kind: ev.login ? "login" : "question", text: text, seq: ev.seq, options: ev.options || null };
      } else if (role === "approval") {
        t.state = "blocked";
        t.blocked = { kind: "approval", text: text, seq: ev.seq };
      } else if (role === "action" || role === "thought" || role === "note" || (role === "system" && text.indexOf("Task started") === 0)) {
        if (t.state === "blocked" && !/^Noted; still waiting/.test(text)) t.blocked = null;
        t.state = "working";
      }
      emit(ev);
    }

    t._poll = async function () {
      if (finished) return;
      let d;
      try {
        d = await taskFetch("GET", base + "/app_events?" + new URLSearchParams({ addr: addr, since: String(since) }).toString());
      } catch (e) {
        if (e && e.status === 404) {
          finish("failed", null, "The " + who + " is gone.");
          return;
        }
        throw e;
      }
      const evs = Array.isArray(d && d.events) ? d.events : [];
      evs.forEach((ev) => {
        if (ev && typeof ev.seq === "number" && ev.seq > since) since = ev.seq;
        fold(ev);
      });
      if (finished) return;
      if (!d || !d.live) {
        if (grace > 0) {
          grace -= 1;
          return;
        }
        finish("failed", null, "The " + who + " ended without a result; its chat has the details.");
      }
    };

    t.watch = function (fn) {
      if (typeof fn !== "function") throw new Error("turn.watch needs a function");
      listeners.add(fn);
      return () => listeners.delete(fn);
    };

    // A follow-up while the task is live: an instruction, or the answer to the
    // bot's `ask` — never to an approval card (the server marks it outside).
    t.send = function (text, opts) {
      return Promise.resolve()
        .then(() => {
          if (finished) {
            const err = taskError(409, "that turn has ended; use fused.bots.send to start another task");
            err.reason = "ended";
            throw err;
          }
          return botsReadFiles(opts);
        })
        .then((files) => botsPost(base + "/app_send", { text: String(text || ""), addr: addr, files: files }))
        .then((d) => {
          if (t.state === "blocked" && t.blocked && t.blocked.kind === "question") {
            t.blocked = null;
            t.state = "working";
          }
          return d;
        });
    };

    t.stop = function () {
      return Promise.resolve().then(() => botsPost(base + "/app_stop", { addr: addr })).then(() => undefined);
    };

    botsTurns.add(t);
    botsSchedule(0);
    return t;
  }

  // fused.bots.send(bot, text, {files}) -> BotTurn. The server names the app
  // from X-Fused-Page and mints the via; a 409 carries `.reason` (busy |
  // headed | control) beside the sentence, so a page can branch without parsing.
  function botsSend(who, text, opts) {
    return Promise.resolve()
      .then(botsListing)
      .then((rows) => botsResolve(who, rows))
      .then((bot) => botsSendTo(bot, text, opts));
  }

  // One roster row (a bot's or an expert's) given a message: the one start
  // path, shared by fused.bots.send and an owned expert's handle.send.
  function botsSendTo(bot, text, opts) {
    const expert = bot.kind === "expert";
    return botsReadFiles(opts).then((files) =>
      botsPost((expert ? "/api/experts/" : "/api/bots/") + encodeURIComponent(bot.id) + "/app_send", {
        text: String(text || ""),
        files: files,
      }).then((d) => botTurn(bot.id, d.addr, d.vision, expert)),
    );
  }

  const bots = {
    list: botsList,
    get: botsGet,
    send: botsSend,
    watch: botsWatch,
  };

  // ------------------------------------------------------------ fused.experts
  //
  // fused.experts — the expert(s) THIS app owns (docs/experts.md, app-owned
  // experts): the entry page names each by its declared id in a
  // `<meta name="fused-app-expert">` line, and the server answers which
  // expert on this Mac stands for each (GET /api/experts/owned, the app
  // named from X-Fused-Page, never from the page). The declared id is the
  // author's; on an installer's Mac the expert has an id of its own, so a
  // handle keeps both: `declared` for restore, `id` for its turns. A ready
  // handle talks through the fused.bots door (botsSendTo / botTurn), never
  // a fork of it. While Experts is off the route is the unknown-path 404,
  // which is read here as state "off".
  const EXPERT_STATES = { ready: 1, off: 1, removed: 1, missing: 1, pending: 1 };
  const EXPERT_NOT_READY = {
    off: "Experts is switched off in Preferences on this Mac",
    removed: "this app's expert was deleted on this Mac; restore() brings it back",
    missing: "this app's expert is not on this Mac",
    pending: "this app's expert is still being installed; try again in a moment",
  };
  // What a page outside an app hears instead of the server's word for it
  // ("app: expected the app's absolute folder", "X-Fused-Page must name..."):
  // the route names the app from the page's own path, and this page has none.
  const EXPERT_NO_APP = "This page is not part of an app, so it has no expert of its own.";

  function ownedNoApp(e) {
    if (!ownQuery("path")) return taskError(400, EXPERT_NO_APP);
    if (e && e.status === 400 && /X-Fused-Page|expected the app's absolute folder/.test(String(e.message || ""))) {
      return taskError(400, EXPERT_NO_APP);
    }
    return e;
  }

  function ownedFetch(method, url, body) {
    if (!ownQuery("path")) return Promise.reject(ownedNoApp(null));
    return taskFetch(method, url, body).catch((e) => {
      throw ownedNoApp(e);
    });
  }

  function ownedDeclaredInPage() {
    try {
      return Array.from(document.querySelectorAll('meta[name="fused-app-expert"]'))
        .map((m) => String(m.getAttribute("content") || "").trim())
        .filter((s, i, all) => s && all.indexOf(s) === i);
    } catch (e) {
      return [];
    }
  }

  // The rows, or null while Experts is off (the route 404s then).
  function ownedListing() {
    return ownedFetch("GET", "/api/experts/owned").then(
      (d) => (Array.isArray(d && d.experts) ? d.experts : []),
      (e) => {
        if (e && e.status === 404) return null;
        throw e;
      },
    );
  }

  // While Experts is off the server answers nothing, so the rows are this
  // page's own meta lines (only the app's entry page carries them).
  function ownedRowsOrOff() {
    return ownedListing().then((rows) =>
      rows !== null ? rows : ownedDeclaredInPage().map((id) => ({ declared: id, state: "off", expert: null })),
    );
  }

  // Every expert handle's watch() rides ONE entry in the shared poll
  // (botsTurns' `_poll`, as a turn does, not a roster watcher: those fire only
  // after /api/bots/roster answers, which it does not while Bots is off or on
  // a Mac-less server, and experts run there). Each tick makes one
  // /api/experts/owned read for every watcher on the page, then hands each
  // its row. A subscription is its own object, so unsubscribing and
  // subscribing the same fn again stays two separate things.
  // A failed read never rejects `_poll`: the tick is shared with fused.bots
  // turns, and a failing /api/experts/owned must not back them off. A page
  // outside an app (the no-app refusal, which no later read changes) drops
  // every watch after that one failed read instead of polling forever.
  const ownedSubs = new Set();
  const ownedPoll = {
    _poll: function () {
      // The tick's snapshot: a watcher added during the read waits for the next tick.
      const subs = Array.from(ownedSubs);
      if (!subs.length) return Promise.resolve();
      return ownedRowsOrOff().then(
        (rows) => ownedDeliver(subs, rows),
        (e) => {
          if (e && e.status === 400 && e.message === EXPERT_NO_APP) {
            for (const sub of ownedSubs) sub.on = false;
            ownedSubs.clear();
            botsTurns.delete(ownedPoll);
            console.warn("[fused.experts] watch() stopped: " + EXPERT_NO_APP);
          }
        },
      );
    },
  };

  function ownedDeliver(subs, rows) {
    for (const sub of subs) {
      // Checked right before each call: an earlier callback may have unsubscribed this one.
      if (!sub.on) continue;
      const next = rows.find((r) => r && r.declared === sub.declared);
      try {
        sub.fn(expertHandle(next || { declared: sub.declared, state: "missing", expert: null }));
      } catch (e) {
        console.error("[fused.experts] a watch callback threw:", e);
      }
    }
  }

  // A handle on one owned expert. `row` is the server's {declared, state,
  // expert, name, error...}: a ready one spreads its roster row (id, name,
  // description, busy...) onto the handle, so it reads like a fused.bots row.
  function expertHandle(row) {
    const state = EXPERT_STATES[row && row.state] ? row.state : "missing";
    const ready = state === "ready" && row.expert && row.expert.id;
    // `name` for one not here yet is its packed file's, so a page can say which expert is coming.
    const h = Object.assign({}, ready ? row.expert : { name: (row && row.name) || null }, {
      declared: (row && row.declared) || null,
      state: ready ? "ready" : state === "ready" ? "missing" : state,
    });
    // Why one is not here (a failed install), when the server knows.
    const why = !ready && row && typeof row.error === "string" && row.error.trim() ? row.error.trim() : null;
    if (why) h.error = why;
    let last = null; // the turn this handle last started
    h.send = function (text, opts) {
      if (!ready) {
        const said =
          (h.state === "missing" && why) || EXPERT_NOT_READY[h.state] || "this app's expert is not ready";
        const err = taskError(409, said);
        err.reason = h.state;
        return Promise.reject(err);
      }
      return botsSendTo(Object.assign({}, row.expert, { kind: "expert" }), text, opts).then((t) => {
        last = t;
        return t;
      });
    };
    // fn(handle) on every shared poll (1.5 s): the expert's state as the
    // server reads it now (pending -> ready after an install, busy, removed).
    // Never called after the unsubscribe returns, even with a read in flight.
    h.watch = function (fn) {
      if (typeof fn !== "function") throw new Error("expert.watch needs a function");
      const sub = { declared: h.declared, fn: fn, on: true };
      ownedSubs.add(sub);
      botsTurns.add(ownedPoll);
      botsSchedule(0);
      return () => {
        if (!sub.on) return;
        sub.on = false;
        ownedSubs.delete(sub);
        if (!ownedSubs.size) botsTurns.delete(ownedPoll);
        botsSchedule(BOTS_POLL_MS);
      };
    };
    // Stops the turn THIS handle started with send(), if it is still going.
    // A fresh handle (from watch, restore, mine) has started none.
    h.stop = function () {
      return last && last.state !== "done" && last.state !== "failed" && last.state !== "cancelled"
        ? last.stop()
        : Promise.resolve(undefined);
    };
    // Brings back an expert the user deleted on this Mac (state "removed"),
    // then installs it again from the app's packed file. Only ever this app's.
    h.restore = function () {
      if (!h.declared) return Promise.reject(taskError(400, "this app names no expert to restore"));
      return ownedFetch("POST", "/api/experts/owned/restore", { expert: h.declared })
        .then((d) => (d && Array.isArray(d.experts) ? d.experts : ownedRowsOrOff()))
        .then((rows) => {
          const next = rows.find((r) => r && r.declared === h.declared);
          return expertHandle(next || { declared: h.declared, state: "missing", expert: null });
        });
    };
    return h;
  }

  function expertsList() {
    return Promise.resolve().then(ownedRowsOrOff).then((rows) => rows.map(expertHandle));
  }

  // No name: the first expert the app declares. A name: the declared expert
  // with that name (case-insensitive): its own here, else its packed file's.
  // While Experts is off the server says nothing: the first id this page's
  // own meta lines declare stands as an "off" handle, null when they declare
  // none, and a name is null (names are not known while off).
  function expertsMine(name) {
    const named = !(name === undefined || name === null || name === "");
    return Promise.resolve()
      .then(ownedListing)
      .then((rows) => {
        if (rows === null) {
          const ids = ownedDeclaredInPage();
          return !named && ids.length ? expertHandle({ declared: ids[0], state: "off", expert: null }) : null;
        }
        if (!named) return rows.length ? expertHandle(rows[0]) : null;
        const want = String(name).trim().toLowerCase();
        const nameOf = (r) => String((r.expert && r.expert.name) || r.name || "").toLowerCase();
        const hit = rows.find((r) => r && nameOf(r) === want);
        return hit ? expertHandle(hit) : null;
      });
  }

  const experts = {
    mine: expertsMine,
    list: expertsList,
  };

  // ------------------------------------------------------------ fused.connect
  //
  // fused.connect — Connections (SPEC-connect-oauth.md §4, §11): the services
  // signed in to at Preferences → Integrations, and their tools. A thin door
  // onto `/api/connect`: the server holds the token and makes the vendor
  // call, so nothing here ever sees one — an app page gets tool RESULTS.
  // `login` exists so a page can offer a Connect button of its own, but the
  // card in Preferences is the one place that shows the whole flow (device
  // code, paste fallback, BYO client id); a page's job on a 409 is to point
  // there, which is what the not_connected Error's sentence does.
  function connectPath(key, tail) {
    return "/api/connect/" + encodeURIComponent(String(key)) + (tail || "");
  }

  // Opens the vendor's consent page once per URL a login hands back. A
  // joined flow returns the same URL again; a second tab of it is noise.
  let connectOpened = null;
  function connectOpen(st) {
    if (st && typeof st.url === "string" && st.url && !st.opened && st.url !== connectOpened) {
      connectOpened = st.url;
      try {
        window.open(st.url, "_blank", "noopener");
      } catch (e) {
        /* a blocked popup leaves the url on the status for the page to show */
      }
    }
    return st;
  }

  const connect = {
    list: () =>
      taskFetch("GET", "/api/connect").then((d) => (Array.isArray(d) ? d : (d && d.providers) || [])),
    status: (key) => taskFetch("GET", connectPath(key)),
    login: (key, opts) => {
      const o = opts || {};
      const body = {};
      if (o.kind != null) body.kind = o.kind;
      if (o.value != null) body.value = o.value;
      if (o.client_id != null) body.client_id = o.client_id;
      return taskFetch("POST", connectPath(key, "/login"), body).then(connectOpen);
    },
    logout: (key) => taskFetch("POST", connectPath(key, "/logout"), {}),
    tools: (key) =>
      taskFetch("GET", connectPath(key, "/tools")).then((d) => (Array.isArray(d) ? d : (d && d.tools) || [])),
    call: (key, name, args) => {
      // Same principle as `_daemonRejectPreview`: a picture of the page must not act on the
      // user's account. A preview card boots the real page purely to paint it.
      if (IS_THUMBNAIL) {
        return Promise.reject(new Error(
          "fused.connect.call: refused — this page is rendering as a preview thumbnail " +
          "(a card peek or hover, not a real open), and a page must never act on a connected " +
          "service just by being displayed or hovered. Call tools from an explicit user action."
        ));
      }
      return taskFetch("POST", connectPath(key, "/tools/call"), { name: String(name), args: args || {} }).then(
        (d) => ({
          ok: !!(d && d.ok),
          text: (d && typeof d.text === "string" && d.text) || "",
          content: (d && Array.isArray(d.content) && d.content) || [],
          isError: !!(d && (d.isError != null ? d.isError : d.is_error)),
        }),
        (err) => {
          if (err && err.status === 409) {
            const e = taskError(
              409,
              String(key) +
                " is not connected (" +
                err.message +
                "). Open Preferences → Integrations in Fused and connect it, then try again.",
            );
            e.code = "not_connected";
            throw e;
          }
          throw err;
        },
      );
    },
  };

  // ---------------------------------------------------------------- fused.s3
  //
  // fused.s3.sign("s3://bucket/key") -> {url, expires_at}: a URL that reads
  // that one object with plain HTTPS GETs (Range included), so a template can
  // stream it — DuckDB, GDAL, a range-reading decoder, or fetch() right here
  // (the bucket answers CORS for Range) — instead of downloading it first.
  // A thin door onto POST /api/remote/sign: the SERVER decides what may be
  // signed (remote_access.sign_read_url) and, once private buckets arrive,
  // holds the credentials; a page only ever sees a URL for the object it
  // named. `expires_at` is an ISO-8601 UTC time, or null when the URL does
  // not expire (the public bucket, today). A reader that outlives it, or gets
  // a 403, signs again. Keep the s3:// address as the identity (cache keys,
  // fused.params) — the URL may differ on every call, and must not be put in
  // the page's URL state. Errors carry `.status` and the route's `.code`
  // (disabled | bad_url | unsupported_bucket | forbidden).
  //
  // fused-s3:start
  function s3Sign(url) {
    return fetch("/api/remote/sign", {
      method: "POST",
      headers: callHeaders({ "Content-Type": "application/json", "X-Fused": "1" }),
      body: JSON.stringify({ url: url }),
    }).then((res) =>
      res
        .json()
        .catch(() => ({}))
        .then((data) => {
          if (!res.ok || !data || typeof data.url !== "string") {
            const said =
              (data && typeof data.error === "string" && data.error) || "HTTP " + res.status;
            const err = new Error(said);
            err.status = res.status;
            err.code = (data && typeof data.code === "string" && data.code) || null;
            throw err;
          }
          return { url: data.url, expires_at: data.expires_at || null };
        }),
    );
  }

  const s3 = { sign: s3Sign };
  // fused-s3:end

  // --------------------------------------------------------- fused.workbench
  //
  // fused.workbench.udf(ref) -> a handle on one Fused UDF; .run() runs it in
  // Fused with the user's `fused login` (SPEC §54). The server holds the
  // login and runs through a warm SDK worker per environment; the page never
  // sees a token. Runs ride one socket per page (/api/udf/ws) so a long run
  // never holds one of WebKit's six HTTP connections; a result's bytes are a
  // plain URL (GET /api/udf/results/<token>).
  //
  // The two questions a run can raise are asked HERE, in the runtime's own
  // dialog, never left to the page: a batch job / batch work / map UDF
  // (the hosted workbench's rule — nothing runs without the user's yes), and
  // a result over LARGE_RESULT_BYTES. `{confirm: false}` declines the first
  // without asking (a page that must not interrupt, e.g. on open).
  //
  // fused-workbench:start
  const UDF_LARGE_RESULT_BYTES = 50 * 1024 * 1024;
  let udfSock = null;
  let udfSeq = 0;

  function udfError(code, message, extra) {
    const err = new Error(message || code);
    err.code = code;
    // A run refused for a signed-out Fused account names its fix
    // (fused_render/fixes.py), so an uncaught one gets the overlay's
    // "Sign in to Fused" button rather than vanishing into the console.
    if (code === "signed_out") err.fix = "fused-login";
    if (extra) {
      for (const k of Object.keys(extra)) {
        if (!(k in err) && k !== "type" && k !== "id") err[k] = extra[k];
      }
    }
    return err;
  }

  function openUdfSocket() {
    if (udfSock && udfSock.ws.readyState <= 1) return udfSock;
    const s = { ws: null, handlers: new Map(), ready: null };
    const proto = window.location.protocol === "https:" ? "wss://" : "ws://";
    s.ws = new WebSocket(proto + window.location.host + "/api/udf/ws");
    s.ready = new Promise((resolve, reject) => {
      s.ws.onopen = () => resolve(true);
      s.ws.onerror = () => reject(udfError("unavailable", "could not reach fused-render to run the UDF"));
    });
    s.ready.catch(() => {});
    s.ws.onmessage = (ev) => {
      let data;
      try {
        data = JSON.parse(ev.data);
      } catch (e) {
        return;
      }
      const h = data && s.handlers.get(String(data.id));
      if (h) h(data);
    };
    s.ws.onclose = () => {
      if (udfSock === s) udfSock = null;
      for (const h of s.handlers.values()) {
        h({ type: "error", code: "unavailable", error: "the connection to fused-render closed" });
      }
      s.handlers.clear();
    };
    udfSock = s;
    return s;
  }

  // Send one request; `onFrame` hears every frame for it until it returns
  // true (the request is over).
  function udfRequest(msg, onFrame) {
    const id = "u" + ++udfSeq + "-" + Math.random().toString(36).slice(2, 8);
    let s;
    try {
      s = openUdfSocket();
    } catch (e) {
      onFrame({ type: "error", code: "unavailable", error: "could not reach fused-render to run the UDF" });
      return { id, cancel() {} };
    }
    s.handlers.set(id, (frame) => {
      if (onFrame(frame)) s.handlers.delete(id);
    });
    // Cancelled before the socket opened: the request is never sent.
    let sent = false;
    let dropped = false;
    s.ready.then(
      () => {
        if (dropped) return;
        s.ws.send(JSON.stringify(Object.assign({}, msg, { id })));
        sent = true;
      },
      (err) => {
        const h = s.handlers.get(id);
        if (h) h({ type: "error", code: err.code || "unavailable", error: err.message });
      }
    );
    return {
      id,
      cancel() {
        if (!s.handlers.has(id)) return;
        if (!sent) {
          dropped = true;
          s.handlers.delete(id);
          return;
        }
        try {
          if (s.ws.readyState === 1) s.ws.send(JSON.stringify({ op: "cancel", id }));
        } catch (e) {
          /* the socket is gone; the close handler answers */
        }
      },
    };
  }

  // The runtime's own question over the page: a shadow root, so no page CSS
  // reaches it. Resolves true for the right-hand button.
  function udfAsk(title, body, no, yes) {
    return new Promise((resolve) => {
      const host = document.createElement("div");
      host.style.cssText = "position:fixed;inset:0;z-index:2147483646;";
      const root = host.attachShadow({ mode: "closed" });
      root.innerHTML =
        "<style>" +
        ".back{position:fixed;inset:0;background:rgba(0,0,0,.45);display:flex;align-items:center;justify-content:center;" +
        "font:13px/1.45 -apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif}" +
        ".box{background:#fff;color:#1d1f23;border-radius:10px;padding:18px 20px;max-width:420px;width:calc(100% - 48px);" +
        "box-shadow:0 12px 40px rgba(0,0,0,.35)}" +
        "@media (prefers-color-scheme: dark){.box{background:#24262b;color:#e8eaed}}" +
        "h2{font-size:14px;margin:0 0 8px}p{margin:0 0 16px;white-space:pre-wrap}" +
        ".row{display:flex;gap:8px;justify-content:flex-end}" +
        "button{font:inherit;padding:6px 14px;border-radius:6px;border:1px solid rgba(128,128,128,.4);background:transparent;color:inherit;cursor:pointer}" +
        "button.yes{background:#2b59c3;border-color:#2b59c3;color:#fff}" +
        "button:focus-visible{outline:2px solid #7d9cff;outline-offset:2px}" +
        "</style>" +
        '<div class="back"><div class="box" role="dialog" aria-modal="true">' +
        '<h2></h2><p></p><div class="row"><button class="no"></button><button class="yes"></button></div></div></div>';
      root.querySelector("h2").textContent = title;
      root.querySelector("p").textContent = body;
      root.querySelector(".no").textContent = no;
      root.querySelector(".yes").textContent = yes;
      const done = (value) => {
        document.removeEventListener("keydown", onKey, true);
        host.remove();
        resolve(value);
      };
      const onKey = (e) => {
        if (e.key === "Escape") {
          e.stopPropagation();
          done(false);
        }
      };
      root.querySelector(".no").onclick = () => done(false);
      root.querySelector(".yes").onclick = () => done(true);
      document.addEventListener("keydown", onKey, true);
      (document.body || document.documentElement).appendChild(host);
      root.querySelector(".yes").focus();
    });
  }

  function udfHumanBytes(n) {
    const units = ["B", "KB", "MB", "GB"];
    let i = 0;
    while (n >= 1024 && i < units.length - 1) {
      n /= 1024;
      i++;
    }
    return (i === 0 ? n : n.toFixed(1)) + " " + units[i];
  }

  // What a page gets for a result: the facts, and the bytes on demand.
  function udfResult(r) {
    const fetchBody = () =>
      fetch(r.url).then((res) => {
        if (!res.ok) throw udfError("expired", "this result is no longer available (HTTP " + res.status + ")");
        return res;
      });
    return {
      url: r.url,
      contentType: r.content_type || "",
      size: r.size || 0,
      source: r.source,
      savedAt: typeof r.saved_at === "number" ? new Date(r.saved_at * 1000) : null,
      seconds: typeof r.seconds === "number" ? r.seconds : null,
      fusedCached: !!r.fused_cached,
      hash: r.hash || null,
      stdout: r.stdout || "",
      stderr: r.stderr || "",
      arrayBuffer: () => fetchBody().then((res) => res.arrayBuffer()),
      blob: () => fetchBody().then((res) => res.blob()),
      text: () => fetchBody().then((res) => res.text()),
      json: () => fetchBody().then((res) => res.json()),
    };
  }

  // Whose canvas a {canvas, name} reference names: the user's own ("user",
  // the default) or their team's ("team"). Only "team" is put on the ref, so
  // a reference to the user's own canvas reads exactly as it always has.
  function withUdfScope(norm, scope) {
    if (scope === undefined || scope === null || scope === "user") return norm;
    if (scope !== "team") throw new TypeError('fused.workbench.udf: scope is "user" or "team"');
    return Object.assign(norm, { scope: "team" });
  }

  function normalizeUdfRef(ref, opts) {
    opts = opts || {};
    if (typeof ref === "string") {
      // "team/<canvas>/<udf name>" is a team canvas's UDF. Unambiguous: a
      // UDF name never holds a "/", so "<canvas>/<udf name>" has one.
      const parts = ref.split("/");
      if (parts.length === 3 && parts[0] === "team" && parts[1] && parts[2]) {
        return withUdfScope({ canvas: parts[1], name: parts[2], env: opts.env || null }, "team");
      }
      if (parts.length !== 2 || !parts[0] || !parts[1]) {
        throw new TypeError(
          'fused.workbench.udf: a string reference is "<canvas>/<udf name>" or "team/<canvas>/<udf name>"');
      }
      return withUdfScope({ canvas: parts[0], name: parts[1], env: opts.env || null }, opts.scope);
    }
    if (ref && typeof ref === "object") {
      if (typeof ref.file === "string") return { file: ref.file, env: ref.env || opts.env || null };
      if (typeof ref.canvas === "string" && typeof ref.name === "string") {
        return withUdfScope({ canvas: ref.canvas, name: ref.name, env: ref.env || opts.env || null },
          ref.scope !== undefined ? ref.scope : opts.scope);
      }
    }
    throw new TypeError(
      "fused.workbench.udf: give {file}, {canvas, name, scope?}, \"<canvas>/<udf name>\" or \"team/<canvas>/<udf name>\"");
  }

  function udfRun(ref, params, opts) {
    opts = opts || {};
    const logListeners = [];
    let settleSaved;
    const saved = new Promise((resolve) => (settleSaved = resolve));
    let current = null;
    let cancelled = false;
    let resolveResult, rejectResult;
    const result = new Promise((res, rej) => {
      resolveResult = res;
      rejectResult = rej;
    });
    result.catch(() => {});
    const emitLog = (r) => {
      if (!r || (!r.stdout && !r.stderr)) return;
      for (const fn of logListeners) {
        try {
          fn({ stdout: r.stdout || "", stderr: r.stderr || "" });
        } catch (e) {
          /* a listener's error is its own */
        }
      }
    };
    const fail = (err) => {
      settleSaved(null);
      rejectResult(err);
    };

    const start = () => {
      if (IS_THUMBNAIL) {
        fail(udfError("preview",
          "fused.workbench.udf: refused — this page is rendering as a preview thumbnail, " +
          "and a page must not run a UDF just by being displayed"));
      } else {
        const send = (confirmed) => {
          if (cancelled) return;
          current = udfRequest(
            {
              op: "run",
              ref,
              params: params || {},
              format: opts.format || "auto",
              cache: opts.cache || "auto",
              confirmed: confirmed === true,
              ...(opts.tile ? { tile: opts.tile } : {}),
            },
            (frame) => {
              // A cancelled run has already rejected: nothing after it is
              // shown or asked about.
              if (cancelled) return true;
              if (frame.type === "saved") {
                settleSaved(udfResult(frame.result));
                return false;
              }
              if (frame.type === "started") return false;
              if (frame.type === "done") {
                settleSaved(null);
                emitLog(frame.result);
                const r = frame.result;
                if (r.source !== "saved" && r.size > UDF_LARGE_RESULT_BYTES) {
                  udfAsk(
                    "Large data warning",
                    "Loading data for this UDF (" + udfHumanBytes(r.size) +
                      ") might be slow or unstable. Would you like to continue loading this data?",
                    "Don't load",
                    "Continue anyway"
                  ).then((yes) => {
                    if (yes) resolveResult(udfResult(r));
                    else fail(udfError("declined", "the result (" + udfHumanBytes(r.size) + ") was not loaded",
                      { size: r.size }));
                  });
                } else {
                  resolveResult(udfResult(r));
                }
                return true;
              }
              if (frame.type === "error") {
                if (frame.code === "needs_confirmation" && !confirmed && !cancelled) {
                  if (opts.confirm === false) {
                    fail(udfError("declined", frame.reason || frame.error, frame));
                    return true;
                  }
                  udfAsk(frame.title || "Confirm execution",
                    "Do you want to run this UDF?\n" + (frame.reason || ""), "Cancel", "Run").then((yes) => {
                    if (yes && !cancelled) send(true);
                    else fail(udfError("declined", frame.reason || "the run was not confirmed", frame));
                  });
                  return true;
                }
                emitLog(frame);
                fail(udfError(frame.code || "failed", frame.error, frame));
                return true;
              }
              return false;
            }
          );
        };
        if (opts.signal) {
          if (opts.signal.aborted) {
            handle.cancel();
            return;
          }
          opts.signal.addEventListener("abort", () => handle.cancel(), { once: true });
        }
        send(false);
      }
    };

    const handle = {
      saved,
      result,
      onLog(fn) {
        if (typeof fn === "function") logListeners.push(fn);
        return handle;
      },
      cancel() {
        if (cancelled) return;
        cancelled = true;
        if (current) current.cancel();
        fail(udfError("cancelled", "the run was cancelled"));
      },
      then: (a, b) => result.then(a, b),
      catch: (b) => result.catch(b),
      finally: (f) => result.finally(f),
    };
    start();
    return handle;
  }

  function udfSchema(ref) {
    return new Promise((resolve, reject) => {
      udfRequest({ op: "schema", ref }, (frame) => {
        if (frame.type === "schema") {
          resolve(frame.schema);
          return true;
        }
        if (frame.type === "error") {
          reject(udfError(frame.code || "failed", frame.error, frame));
          return true;
        }
        return false;
      });
    });
  }

  function workbenchUdf(ref, opts) {
    const norm = normalizeUdfRef(ref, opts);
    return {
      ref: norm,
      run: (params, runOpts) => udfRun(norm, params, runOpts),
      schema: () => udfSchema(norm),
    };
  }

  // fused.workbench.envs() -> the environments `env` may name, so a page can
  // offer a picker or choose one instead of guessing a key. The server reads
  // Preferences and ~/.fused/settings.toml; the page gets no URL or token.
  function workbenchEnvs() {
    return fetch("/api/udf/envs", { headers: { Accept: "application/json" } }).then(
      (res) => {
        if (!res.ok) throw udfError("unavailable", "could not list the Fused environments (HTTP " + res.status + ")");
        return res.json().then((body) =>
          (body && Array.isArray(body.envs) ? body.envs : []).map((e) => ({
            key: e.key,
            label: e.label,
            kind: e.kind,
            host: e.host,
            available: !!e.available,
            signedIn: !!e.signed_in,
            default: !!e.default,
          })),
        );
      },
      () => {
        throw udfError("unavailable", "could not reach fused-render to list the Fused environments");
      },
    );
  }

  const workbench = { udf: workbenchUdf, envs: workbenchEnvs };
  // fused-workbench:end

  // ----------------------------------------------------------- fused.capture
  //
  // Native screen / microphone / still capture (SPEC §45). Named `capture` and
  // not `record` because a screenshot is an instant, not a session: all three
  // calls share one TCC grant, one display list and one output-path rule, so
  // they belong behind one door, and `record.screenshot` would have been a
  // category error. The doc line a reader greps for is here instead — RECORD
  // THE SCREEN, RECORD THE MIC, GRAB A STILL.
  //
  // What this buys over `getDisplayMedia`/`getUserMedia`, which a page can
  // already call: system audio (a browser cannot, on macOS), no picker per
  // recording, and — the one that pays for the rest — the result is a FILE whose
  // path is known BEFORE the recording stops, so `fused.ai.transcribe({path})`
  // is the next line rather than a blob round-trip. A recording is also a job
  // row, so it survives the page being navigated away from.
  //
  // LOCAL AND macOS ONLY today, and it says so rather than throwing something
  // opaque: `sources()` answers `{available: false, reason}` and a start rejects
  // `.type "unavailable"` with the same sentence. Ask `sources()` before drawing
  // a record button.
  function captureFetch(path, body, method) {
    return fetch(path, {
      method: method || "POST",
      headers: callHeaders(
        body === undefined
          ? { "X-Fused": "1" }
          : { "Content-Type": "application/json", "X-Fused": "1" }),
      body: body === undefined ? undefined : JSON.stringify(body || {}),
    }).then(async (res) => {
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        const err = new Error((data && data.error) || res.statusText);
        // 409 is "this machine cannot", 400 is "you asked wrong" — the same
        // split /api/ai/* makes, so one `catch` can branch on `.type` the way
        // pages already do for the AI calls.
        err.type = res.status === 409 ? "unavailable" : "bad_request";
        throw err;
      }
      return data;
    });
  }

  // The page's own path, so a RELATIVE `path` lands beside THIS PAGE — the rule
  // readFile/rawUrl/ai.transcribe already follow (RH-1). Without it "demo.mov"
  // would mean "beside wherever the server was launched from".
  function captureBase(body) {
    const ownPath = new URLSearchParams(window.location.search).get("path");
    if (ownPath) body.base = ownPath;
    return body;
  }

  // -------------------------------------------- the page-side recorder
  //
  // Linux records through the BROWSER, and this server writes the file
  // (`fused_render/capture/_sink.py`): Chromium already writes the movie,
  // hardware-encoded, through the same PipeWire paths a native recorder would
  // use. macOS records natively and never comes through here.
  //
  // A PAGE NEVER LEARNS WHICH IT GOT. Both resolve with the same handle, and
  // the two wire-only fields that steer this (`transport`, `streamToken`) are
  // deleted before the handle is built — CP-8, no `via` field, ever.

  const CAPTURE_SLICE_MS = 1000;

  // mp4 before webm: a fragmented mp4 is what everything else on the machine
  // reads without a remux. Both are playable AS WRITTEN, which is why a
  // recording whose page dies still leaves a valid, shorter file rather than a
  // movie with no index in it.
  const CAPTURE_TYPES = {
    screen: [
      ["mp4", 'video/mp4;codecs="avc1.42E01E,mp4a.40.2"'],
      ["mp4", "video/mp4"],
      ["webm", 'video/webm;codecs="vp9,opus"'],
      ["webm", "video/webm"],
    ],
    audio: [
      ["mp4", 'audio/mp4;codecs="mp4a.40.2"'],
      ["mp4", "audio/mp4"],
      ["webm", "audio/webm;codecs=opus"],
      ["webm", "audio/webm"],
    ],
  };

  // The recorder, its stream and its socket live in the TOPMOST same-origin
  // window, not in this frame. A MediaRecorder belongs to the realm that made
  // it, so one created here ends when this iframe navigates — and a recording
  // that stops because the user clicked another file is not a recording. Param
  // boundaries (D72) decide which URL owns a param and are deliberately NOT
  // honoured here: this is about object lifetime, not about params.
  function captureHost() {
    let host = window;
    try {
      while (host.parent && host.parent !== host) {
        void host.parent.location.href;
        host = host.parent;
      }
    } catch (e) {
      /* reached a cross-origin ancestor; host is the topmost same-origin one */
    }
    return host;
  }

  function captureType(host, mode) {
    const Recorder = host.MediaRecorder;
    if (!Recorder || !Recorder.isTypeSupported) return null;
    for (const [container, mimeType] of CAPTURE_TYPES[mode] || []) {
      if (Recorder.isTypeSupported(mimeType)) return { container, mimeType };
    }
    return null;
  }

  function captureMediaOk(host) {
    const devices = host.navigator && host.navigator.mediaDevices;
    return !!(host.MediaRecorder && devices && devices.getDisplayMedia
              && devices.getUserMedia);
  }

  function captureTracksOff(streams) {
    for (const stream of streams) {
      if (!stream) continue;
      for (const track of stream.getTracks()) {
        try { track.stop(); } catch (e) { /* already ended */ }
      }
    }
  }

  // Ask for the media BEFORE the server allocates anything: the share picker is
  // a human decision that can end in "cancel", and a cancelled picker must
  // leave no job row and no empty file behind. The path is still decided before
  // the first frame exists, which is what CP-2 actually promises.
  async function captureOpenMedia(host, body) {
    const devices = host.navigator.mediaDevices;
    const wantsSystem = body.audio === "system" || body.audio === "both";
    const wantsMic = body.mode === "audio"
      || body.audio === "mic" || body.audio === "both" || body.audio === true;
    let display = null;
    let mic = null;
    try {
      if (body.mode === "screen") {
        display = await devices.getDisplayMedia({
          video: true,
          audio: wantsSystem,
          // The standard hint for "put system audio in the choices". Without it
          // Chromium may offer tab audio only, which is not what `"system"`
          // asked for.
          systemAudio: wantsSystem ? "include" : "exclude",
        });
      }
      if (wantsMic) {
        mic = await devices.getUserMedia({
          audio: body.device ? { deviceId: { exact: body.device } } : true,
        });
      }
    } catch (err) {
      captureTracksOff([display, mic]);
      const wrapped = new Error(
        err && err.name === "NotAllowedError"
          ? "the capture was not allowed — the share dialog was dismissed or "
            + "the permission was denied"
          : (err && err.message) || "could not open the capture stream");
      wrapped.type = "bad_request";
      throw wrapped;
    }

    const video = display ? display.getVideoTracks() : [];
    const sound = [];
    if (display) sound.push(...display.getAudioTracks());
    if (mic) sound.push(...mic.getAudioTracks());
    if (body.mode === "audio" && !sound.length) {
      captureTracksOff([display, mic]);
      const err = new Error("no microphone track was produced");
      err.type = "bad_request";
      throw err;
    }

    // `audio: "both"` is the one case needing a mixer: MediaRecorder takes ONE
    // audio track, and system audio and the microphone arrive as two. WebAudio
    // sums them into a single destination track.
    let context = null;
    let track = sound[0] || null;
    if (sound.length > 1) {
      const Ctx = host.AudioContext || host.webkitAudioContext;
      context = new Ctx();
      const mixed = context.createMediaStreamDestination();
      for (const one of sound) {
        const holder = new host.MediaStream([one]);
        context.createMediaStreamSource(holder).connect(mixed);
      }
      track = mixed.stream.getAudioTracks()[0];
    }

    const stream = new host.MediaStream(
      [...video, ...(track ? [track] : [])]);
    return { stream, sources: [display, mic], context };
  }

  // The socket. Opened before the recorder starts, because a chunk produced
  // before it is open is a chunk missing from the middle of the file.
  function captureSocket(host, started) {
    const where = host.location;
    const scheme = where.protocol === "https:" ? "wss:" : "ws:";
    const url = scheme + "//" + where.host + "/api/capture/"
      + encodeURIComponent(started.id) + "/stream?token="
      + encodeURIComponent(started.streamToken || "");
    const ws = new host.WebSocket(url);
    ws.binaryType = "arraybuffer";
    return new Promise((resolve, reject) => {
      ws.onopen = () => resolve(ws);
      // The server closes with 1008 and a reason when it refuses — a token that
      // does not match, a recording already streaming. That sentence is the
      // only thing a page would ever see, so it becomes the error.
      ws.onclose = (event) => {
        const why = (event && event.reason)
          || "the capture stream closed before it opened";
        const err = new Error(why);
        err.type = "bad_request";
        reject(err);
      };
      ws.onerror = () => {
        const err = new Error("could not open the capture stream");
        err.type = "bad_request";
        reject(err);
      };
    });
  }

  function captureRecorder(host, started, media) {
    const recorder = new host.MediaRecorder(media.stream,
                                            { mimeType: media.mimeType });
    let closed = false;
    let ws = null;
    // ONE chain, not one promise per chunk: `Blob.arrayBuffer()` is async, so
    // two chunks read in parallel can be sent out of order — and two swapped
    // clusters are a corrupt container, not a glitch.
    let queue = Promise.resolve();

    recorder.ondataavailable = (event) => {
      if (!event.data || !event.data.size) return;
      queue = queue
        .then(() => event.data.arrayBuffer())
        .then((bytes) => {
          if (ws && ws.readyState === 1) ws.send(bytes);
        })
        .catch(() => { /* a closed socket is an ending, not a chunk error */ });
    };

    return {
      async begin() {
        ws = await captureSocket(host, started);
        ws.onclose = () => {
          // The server ended it: the cap, the manager's ✕, or a write that
          // could not continue. Stop producing bytes nothing will read.
          closed = true;
          try { recorder.stop(); } catch (e) { /* already stopped */ }
          captureTracksOff(media.sources);
        };
        recorder.start(CAPTURE_SLICE_MS);
        return this;
      },
      // Everything the server must have BEFORE the stop request lands. The
      // `eos` round-trip is the only thing that actually proves it: frames are
      // ordered on the socket, so a reply to `eos` means every chunk before it
      // was already appended — whereas the stop request travels on a different
      // connection and could otherwise close the file first and lose the tail.
      async flush() {
        if (recorder.state !== "inactive") {
          await new Promise((done) => {
            recorder.onstop = done;
            try { recorder.stop(); } catch (e) { done(); }
          });
        }
        await queue;
        if (closed || !ws || ws.readyState !== 1) return;
        await new Promise((done) => {
          const timer = setTimeout(done, 5000);
          ws.onmessage = (event) => {
            if (event.data === "flushed") { clearTimeout(timer); done(); }
          };
          try { ws.send("eos"); } catch (e) { clearTimeout(timer); done(); }
        });
      },
      dispose() {
        captureTracksOff(media.sources);
        if (media.context) {
          try { media.context.close(); } catch (e) { /* already closed */ }
        }
        if (ws) {
          ws.onclose = null;
          try { ws.close(); } catch (e) { /* already closed */ }
        }
      },
    };
  }

  // The streamed half of `screen()`/`audio()`. Media first, then the row, then
  // the socket, then the encoder — each step undoing the ones before it if it
  // fails, so a failure never leaves a recording nobody can stop.
  async function captureStreamed(host, body) {
    const type = captureType(host, body.mode);
    if (!captureMediaOk(host) || !type) {
      const err = new Error(
        "this browser cannot record: it has no MediaRecorder with a container "
        + "this app can store. Chrome, Edge or a recent Firefox can");
      err.type = "unavailable";
      throw err;
    }
    const media = await captureOpenMedia(host, body);
    media.mimeType = type.mimeType;
    let started;
    try {
      started = await captureFetch(
        "/api/capture/start",
        captureBase(Object.assign({}, body, { container: type.container })));
    } catch (err) {
      captureTracksOff(media.sources);
      throw err;
    }
    const streamer = captureRecorder(host, started, media);
    try {
      await streamer.begin();
    } catch (err) {
      streamer.dispose();
      // The row exists and the file is open, so this cancels rather than
      // leaking a recording the page has no handle for.
      captureFetch("/api/capture/" + encodeURIComponent(started.id) + "/cancel")
        .catch(() => {});
      throw err;
    }
    return captureHandle(started, streamer);
  }

  // A handle, not a promise that resolves at the end: a recording is a session
  // of unknown length under the user's control, so the same shape trackJob and
  // watchJob use. `state` and `seconds` are GETTERS — a page polling them in a
  // rAF loop must not read a copy that went stale.
  // There is deliberately NO `onTick` here. Elapsed seconds are on the job row
  // this recording already publishes, and `fused.watchJob(rec.jobId)` is the
  // documented way to read a row — a second, private spelling of it would be a
  // forever contract that only wrapped a public one.
  function captureHandle(started, streamer) {
    let state = "recording";
    let result = null;
    // The PROMISE is memoized, not the settled value: a double-clicked stop
    // button fired the request twice and the second one 404s (the registry
    // entry is already gone) as an unhandled rejection. Both callers now await
    // the same in-flight request. Cleared on failure, so a stop that really
    // failed — a dropped connection — can be retried.
    let ending = null;
    function end(action) {
      if (ending) return ending;
      // A streamed recording has to be FLUSHED first: the encoder is in this
      // browser, and the last timeslice is still in flight when the button is
      // clicked. `flush()` also waits for the server to acknowledge it, so the
      // stop request cannot close the file ahead of the tail (see
      // `captureRecorder`). Native recordings have no streamer and go straight
      // to the request.
      ending = (streamer ? streamer.flush() : Promise.resolve())
        .catch(() => {})
        .then(() => captureFetch(
          "/api/capture/" + encodeURIComponent(started.id) + "/" + action))
        .then((done) => {
          // AFTER the request, not before: disposing closes the socket, and a
          // socket closing is itself an ending (`_sink.detach`) — one that
          // KEEPS the file. Racing it ahead of a `cancel` would answer from the
          // finished-record cache and leave the file the caller asked to
          // delete.
          if (streamer) streamer.dispose();
          state = done.state
            || (action === "cancel" ? "cancelled" : "stopped");
          // A stop whose file failed to write reports the failure rather than
          // handing back a path to something unplayable.
          if (done.error) {
            const err = new Error(done.error);
            err.type = "capture_error";
            throw err;
          }
          result = done;
          return done;
        })
        .catch((err) => {
          if (streamer) streamer.dispose();
          ending = null;
          throw err;
        });
      return ending;
    }
    let paused = !!started.paused;
    // The server's reply carries the new `paused`. A recording the browser
    // encodes has nothing here to hold, so it refuses in one sentence (typed
    // like every "this machine cannot" error); a screen recording, or a platform
    // with no pause, gets the server's own 409 the same way.
    function ctl(action) {
      if (streamer) {
        const err = new Error(
          "pausing is not available when this browser does the recording");
        err.type = "unavailable";
        return Promise.reject(err);
      }
      if (ending) return Promise.resolve();
      return captureFetch(
        "/api/capture/" + encodeURIComponent(started.id) + "/" + action)
        .then((reply) => {
          paused = reply && typeof reply.paused === "boolean"
            ? reply.paused : action === "pause";
        });
    }
    const handle = {
      id: started.id,
      mode: started.mode,
      path: started.path,
      jobId: started.jobId,
      maxSeconds: started.maxSeconds,
      // Stop recording until resume(); the file stays open and its length is
      // only the time spent recording. The menu-bar pill drives the same call.
      pause: () => ctl("pause"),
      resume: () => ctl("resume"),
      // Keeps the file. This is the ending a page asks for.
      stop: () => end("stop"),
      // Stops AND DELETES — the same meaning the manager's ✕ has, spelled out
      // here so nobody has to discover it from a row.
      cancel: () => end("cancel"),
    };
    Object.defineProperty(handle, "state", { get: () => state });
    Object.defineProperty(handle, "paused", { get: () => paused });
    Object.defineProperty(handle, "url", {
      get: () => (result ? result.url : rawUrl(started.path)),
    });
    return handle;
  }

  // fused.capture.screen({display, rect, audio, device, cursor, path,
  //                       maxSeconds, title}) -> Promise<handle>
  //
  // `audio` is false (silent), "mic", "system" or "both" — NAMED, and refused
  // rather than coerced: "microphone" would otherwise record silence and read as
  // the app ignoring the request. `rect` is [x, y, w, h] in points on the chosen
  // display; the movie is written at that display's real pixel scale, so a
  // Retina recording is not half-size.
  function captureScreen(opts) {
    opts = opts || {};
    const body = { mode: "screen" };
    for (const key of ["display", "rect", "audio", "device", "cursor", "path",
                       "maxSeconds", "title"]) {
      if (opts[key] !== undefined) body[key] = opts[key];
    }
    return captureStart(body);
  }

  // WHERE THE TWO PATHS FORK, and the only place they do. `sources().client`
  // says the recording is the browser's to make on this platform — the same
  // flag `captureSources` strips before a page can read it — so the decision is
  // made once, from the server's own answer, rather than by sniffing a user
  // agent. `sources().audioNative` narrows that to audio mode on Linux, where
  // audio records natively over PipeWire/pulse even though the screen still
  // goes through the browser. A page calls `screen()`; what happens under it
  // is not its business (CP-8).
  function captureStart(body) {
    return captureFetch("/api/capture", undefined, "GET").then((data) => {
      const sources = (data && data.sources) || {};
      const native = !sources.client || (body.mode === "audio" && sources.audioNative);
      if (native) {
        return captureFetch("/api/capture/start", captureBase(body))
          .then((started) => captureHandle(started));
      }
      // An unavailable machine must reject with the server's own sentence
      // rather than opening a share dialog that cannot lead anywhere.
      const gate = body.mode === "audio" ? sources.audio : sources.video;
      if (gate && gate.available === false) {
        const err = new Error(gate.reason || "capture is unavailable here");
        err.type = "unavailable";
        return Promise.reject(err);
      }
      return captureStreamed(captureHost(), body);
    });
  }

  // fused.capture.audio({source, path, maxSeconds, title})
  //
  // Sound to a file (.m4a on macOS, .wav on Linux when recorded natively, or
  // whatever container the browser picks when it falls back to one). `source`
  // is "mic" (the default), "system" (what the machine is playing) or "both"
  // (mixed). On macOS 14.2+ system audio is a Core Audio process tap — no
  // Screen Recording permission, its own "System Audio Recording" one;
  // 13.0-14.1 uses ScreenCaptureKit and needs Screen Recording. On 13.0-14.1
  // that grant is sound only (no picture), the app must be quit and reopened
  // after granting it, and the file holds ALL system sound, notifications
  // included. Linux records "system"/"both" natively over PipeWire/pulse —
  // no picker, no screen-share hack — and refuses them with a sentence saying
  // so only when that session is unreachable; "mic" there falls back to the
  // browser in that case.
  //
  // `device` picks the microphone for "mic" and "both" — except that macOS
  // audio-only "mic" records the system's current input and REFUSES a `device`
  // rather than ignoring it, and "system" has no microphone to choose (also
  // refused). It is always forwarded, so the refusal is the server's one good
  // sentence rather than two. A tap (or, on Linux, a silent monitor stream)
  // cannot tell a denied permission from a machine that is simply quiet, so a
  // stop() on a system/both recording that heard nothing carries a `warning`
  // sentence next to the file — the file itself is still valid.
  //
  // On macOS and on native Linux audio a floating recording pill (app icon,
  // level meter, pause/resume, stop) shows for the length of an audio
  // recording; its stop is the same request as rec.stop(), so a page's own
  // stop() afterwards just answers with the finished record. rec.pause() /
  // rec.resume() hold the recording (paused time is not in the file and does
  // not count toward maxSeconds); rec.paused reads the state. Linux falling
  // back to the browser rejects them with `.type "unavailable"`.
  function captureAudio(opts) {
    opts = opts || {};
    const body = { mode: "audio" };
    for (const key of ["source", "device", "path", "maxSeconds", "title"]) {
      if (opts[key] !== undefined) body[key] = opts[key];
    }
    return captureStart(body);
  }

  // fused.capture.screenshot({display, rect, cursor, path})
  //   -> Promise<{path, url, width, height, bytes, mime}>
  //
  // The one call here with no handle and no job row: it is milliseconds, so a
  // promise resolving with the file is the whole contract. Native, so unlike a
  // tab capture it needs no readable document and no share prompt — which is
  // what makes a cross-origin pane shootable at all.
  function captureScreenshot(opts) {
    opts = opts || {};
    const body = {};
    // No `format`: the file's own extension decides png vs jpeg, so a `path`
    // and a `format` can never disagree about what was written.
    for (const key of ["display", "rect", "cursor", "path"]) {
      if (opts[key] !== undefined) body[key] = opts[key];
    }
    return captureFetch("/api/capture/screenshot", captureBase(body));
  }

  // What can be captured, and what it is waiting for — permission included, and
  // WITHOUT prompting for it (the prompt rides the first real capture). Carries
  // the display and microphone lists in the same payload, because a page opening
  // a recorder UI reads all of it in one paint.
  function captureSources() {
    return captureFetch("/api/capture", undefined, "GET")
      .then((data) => captureMerge(data.sources));
  }

  // On the platforms where the BROWSER records, whether a recording is possible
  // is a fact about this browser and not about the machine — and a server route
  // cannot know which browser is asking. So the server answers `client: true`
  // and the three recording keys get replaced here, from what this window can
  // actually do. Both flags are DELETED on the way out: a page reads
  // `{available, reason}` exactly as it does on macOS and has nothing
  // transport-shaped to branch on (CP-8).
  //
  // `audioNative` (Linux only) leaves `audio`/`systemAudio` and
  // `microphones` exactly as the server answered them — its own truth about
  // whether PipeWire/pulse is reachable and about the (empty) device list a
  // native recording can choose from, which this window's MediaRecorder
  // support has nothing to say about. `video` stays unconditional: screen
  // recording is the browser's on every `client: true` platform regardless
  // of audio's own path.
  //
  // `systemAudio` is only ever NARROWED by this browser, never widened: this
  // is the only place that can catch a browser with no usable MediaRecorder.
  // Linux's own `false` — no PipeWire/pulse session reachable,
  // with no browser equivalent to fall back to — must survive untouched;
  // this window's unrelated screen-recording capability has no business
  // overriding that honest unavailability with a `true`.
  async function captureMerge(sources) {
    if (!sources || !sources.client) return sources;
    delete sources.client;
    const audioNative = sources.audioNative;
    delete sources.audioNative;
    const host = captureHost();
    const type = captureType(host, "screen");
    const ok = captureMediaOk(host) && !!type;
    const why = ok ? null
      : "this browser cannot record — it has no MediaRecorder with a container "
        + "this app can store. Chrome, Edge or a recent Firefox can";
    sources.video = { available: ok, granted: ok, reason: why };
    if (!audioNative) {
      sources.audio = {
        available: ok && !!captureType(host, "audio"),
        granted: ok,
        reason: why,
      };
      if (sources.systemAudio && sources.systemAudio.available) {
        sources.systemAudio = { available: ok, reason: why };
      }
    }
    if (ok && !audioNative) {
      try {
        const devices = await host.navigator.mediaDevices.enumerateDevices();
        // `label` is EMPTY until the microphone permission has been granted
        // once — a browser rule, not a bug here. A page shows what it gets and
        // the names appear after the first recording.
        sources.microphones = devices
          .filter((device) => device.kind === "audioinput")
          .map((device, index) => ({
            id: device.deviceId,
            name: device.label || "Microphone " + (index + 1),
            default: device.deviceId === "default" || index === 0,
          }));
      } catch (e) {
        sources.microphones = [];
      }
    }
    return sources;
  }

  // Live recordings on this machine — including ones ANOTHER page started, which
  // is the point: a recording outlives the tab that began it, so a page that
  // reloads mid-recording finds it here and `attach`es rather than starting a
  // second one.
  function captureList() {
    return captureFetch("/api/capture", undefined, "GET")
      .then((data) => data.active || []);
  }

  function captureAttach(id) {
    return captureList().then((rows) => {
      const found = rows.find((row) => row.id === id);
      if (!found) {
        const err = new Error("no live capture with id " + id);
        err.type = "bad_request";
        throw err;
      }
      return captureHandle(found);
    });
  }

  const capture = {
    screen: captureScreen,
    audio: captureAudio,
    screenshot: captureScreenshot,
    sources: captureSources,
    list: captureList,
    attach: captureAttach,
  };

  window.fused = {
    // Runtime identity: "local" here (the fused-render app). The hosted/exported
    // runtime sets "hosted", so a page can branch on where it runs (EXPORT.md).
    env: "local",
    // Which kind of client this runtime is driving. "desktop" here; the
    // native iOS shell's bridge (ios/FusedRender/Resources/runtime-ios.js)
    // sets "ios-app" and swaps the members that mean something else on a
    // phone (capture.*, fileIndex). Apps branch on this, never on user-agent
    // sniffing.
    device: "desktop",
    runPython,
    daemon,
    rawUrl,
    stat,
    readFile,
    writeFile,
    uploadFile,
    mkdir,
    ai,
    capture,
    terminal,
    fileIndex,
    tasks,
    bots,
    experts,
    connect,
    s3,
    workbench,
    trackJob,
    watchJob,
    autoReload,
    onFileChanged,
    // Whether THIS frame is inside a git snapshot, and what it resolved to —
    // `null` when there is none (no `_snapshot` on this frame's url, or the
    // resolve failed: no app folder here, git trouble),
    // else `{sha, dir, app_dir}`. A function returning the one resolve this
    // module already kicked off at init (`snapshotReady`), not a bare value:
    // the resolve is a network round trip, so there is no synchronous answer
    // to hand back the first time a template asks. Most templates never need
    // this at all — `readFile`/`rawUrl`/`stat`/`runPython` already read the
    // right bytes with no template-side change — it exists for the rare one
    // that wants to say out loud that it is showing history.
    snapshot: () => snapshotReady,
    params: { get, getAll, set, onChange },
  };

  // The git sidebar's snapshot hop, internal plumbing — deliberately not on
  // `window.fused` (see the file header). Not present in the hosted runtime
  // (see noteSnapshotSelected): the built-in git template calls this with the
  // sha of the commit the user clicked, or null to go back to live content,
  // and the shell writes `_snapshot=<sha>` onto its own address bar — every
  // frame under it inherits the param from there (Preview.tsx forwards it
  // onto each frame's src). A window with no `_fusedSnapshotSelected` hook is
  // simply not a shell that can show one, and the call does nothing.
  window._fusedSelectSnapshot = noteSnapshotSelected;

  // The git sidebar's "fix this error" hop, the same internal plumbing as
  // `_fusedSelectSnapshot` just above and for the same reason it is not on
  // `window.fused`: the built-in git template calls this with the prompt it
  // built for a failed operation, and the shell (if it has a Claude sidebar to
  // drive) switches to it and remembers the text. Not present in the hosted
  // runtime, same as `_fusedSelectSnapshot` — a window with no `_fusedClaudeAsk`
  // hook is simply not a shell that can open one, and the call returns `false`
  // rather than doing nothing quietly: the git template uses that to show a
  // real failure instead of a button that looked like it worked.
  window._fusedAskClaude = noteAskClaude;

  // Error overlay: shows for unhandled runPython rejections the page didn't
  // catch itself (identified by carrying a `.traceback`).
  function showOverlay(err) {
    const overlay = document.createElement("div");
    overlay.style.cssText = [
      "position:fixed", "inset:0", "z-index:2147483647",
      "background:rgba(20,0,0,0.92)", "color:#ffdede",
      "font-family:ui-monospace,Menlo,Consolas,monospace",
      "font-size:13px", "padding:24px", "overflow:auto",
      "border:4px solid #c0392b", "box-sizing:border-box",
      "white-space:pre-wrap",
    ].join(";");
    const title = document.createElement("div");
    title.style.cssText = "font-size:16px;font-weight:bold;margin-bottom:12px;color:#ff6b6b;";
    title.textContent = `${err.type || "Error"}: ${err.message || ""}`;
    const pre = document.createElement("pre");
    pre.style.cssText = "margin:0;white-space:pre-wrap;word-break:break-word;";
    pre.textContent = err.traceback || "";
    overlay.appendChild(title);
    const action = overlayAction(err);
    if (action) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.textContent = action.label;
      btn.title = action.title;
      btn.style.cssText = [
        "font:600 13px system-ui,-apple-system,sans-serif", "color:#1a0000",
        "background:#ffdede", "border:0", "border-radius:6px",
        "padding:6px 12px", "margin:0 0 14px", "cursor:pointer",
      ].join(";");
      btn.addEventListener("click", action.run);
      overlay.appendChild(btn);
    }
    overlay.appendChild(pre);
    document.body.appendChild(overlay);
  }

  // The overlay's one button, for an error whose cause the app can fix
  // (fused_render/fixes.py names it as `fix`; the shell's
  // frontend/src/platform/lib/fixes.ts is the full map — KEEP IN SYNC BY HAND).
  // It opens the SHELL screen that fixes it through the nearest ancestor's
  // `_fusedOpenShell` hook (main.tsx; same climb as noteAskClaude), so a page
  // with no shell around it (standalone /render, the hosted stub) shows no
  // button rather than one that does nothing. Two fixes need no shell: Full
  // Disk Access opens System Settings, and an environment install that failed
  // or was cancelled is retried by reloading the page (the install starts
  // again on the next runPython).
  const FIX_LINKS = {
    "git": ["Install git", "/onboarding?step=git"],
    "github": ["Sign in to GitHub", "/preferences?s=github"],
    "fused-login": ["Sign in to Fused", "/preferences?tab=integrations"],
    "hf-login": ["Sign in to Hugging Face", "/preferences?s=huggingface"],
    "registry": ["Repair template registry", "/templates"],
    "screen-recording": ["Screen Recording settings", "/preferences?s=canvas-screenshots"],
    "engine": ["Choose engine", "/ai-models/engines"],
    "connect": ["Reconnect", "/preferences?s=connections"],
    "agent-install": ["Install the agent", "/preferences?tab=ai"],
    "agent-login": ["Sign in to the agent", "/preferences?tab=ai"],
  };

  function noteOpenShell(url) {
    let t = window;
    try {
      for (;;) {
        if (typeof t._fusedOpenShell === "function") { return !!t._fusedOpenShell(url); }
        if (!t.parent || t.parent === t) break;
        void t.parent.location.href; // throws when cross-origin — chain ends
        t = t.parent;
      }
    } catch (e) {
      /* hit a cross-origin ancestor; the same-origin chain is done */
    }
    return false;
  }

  function hasShell() {
    let t = window;
    try {
      for (;;) {
        if (typeof t._fusedOpenShell === "function") return true;
        if (!t.parent || t.parent === t) return false;
        void t.parent.location.href;
        t = t.parent;
      }
    } catch (e) {
      return false;
    }
  }

  // The same button for a built-in template that draws its own refusal (the
  // git template's "git is not available"): `_fusedFixAction("git")` answers
  // `{label, title, run}` or null — null when there is no fix or no shell to
  // open it in. Internal plumbing, not on `fused` (see `_fusedAskClaude`).
  window._fusedFixAction = (fix) => (typeof fix === "string" && fix ? overlayAction({ fix: fix }) : null);

  function overlayAction(err) {
    if ((err.type === "EnvInstallError" && !err.platformIncompatible) || err.type === "EnvInstallCancelled") {
      return {
        label: "Try again",
        title: "Reloads the page; the environment install starts again.",
        run: () => window.location.reload(),
      };
    }
    const fix = typeof err.fix === "string" ? err.fix : "";
    if (!fix) return null;
    // git install and Full Disk Access are macOS screens (fixes.ts guards the
    // same two): elsewhere the error stands alone rather than lead to "n/a".
    const mac = /Mac/i.test(navigator.platform || navigator.userAgent || "");
    if ((fix === "git" || fix === "fda") && !mac) return null;
    if (fix === "fda") {
      return {
        label: "Open Full Disk Access",
        title: "Opens System Settings → Privacy & Security → Full Disk Access. Turn Fused Render on there, then reload.",
        run: () => {
          fetch("/api/fda/settings", { method: "POST", headers: { "X-Fused": "1", "Content-Type": "application/json" }, body: "{}" })
            .catch(() => {});
        },
      };
    }
    const kind = fix.split(":")[0];
    const arg = fix.slice(kind.length + 1);
    const link = FIX_LINKS[kind];
    if (!link || !hasShell()) return null;
    let url = link[1];
    if ((kind === "agent-install" || kind === "agent-login") && arg) url = "/preferences?s=agent-" + encodeURIComponent(arg);
    return { label: link[0], title: "Opens the screen in Fused Render that fixes this.", run: () => noteOpenShell(url) };
  }

  // ---- page-error records (docs/CALL_LOG_DESIGN.md §9.2a) -------------------
  // The call log's most informative record is the one where NO call happened:
  // a page whose JS threw before it ever reached runPython looks, to anyone
  // reading the log, exactly like a page nobody opened. Reporting page-level
  // errors turns "zero calls, cause unknown" into a message and a line number.
  //
  // Capped per page load — a broken render loop can throw thousands of times,
  // and the first few are the diagnosis; the rest are noise that would spend
  // the store's rate budget. Fire-and-forget with a swallowed rejection: a
  // failed report must never itself trigger the unhandledrejection path.
  const PAGE_ERROR_CAP = 5;
  let pageErrorsSent = 0;

  function reportPageError(fields) {
    if (pageErrorsSent >= PAGE_ERROR_CAP) return;
    pageErrorsSent += 1;
    const page = ownQuery("path");
    if (!page) return; // not a rendered page (no attribution to record it under)
    try {
      fetch("/api/calls/event", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Fused": "1" },
        body: JSON.stringify(
          Object.assign({ kind: "page-error", page: page, target_file: ownQuery("_file") }, fields)
        ),
        keepalive: true,
      }).catch(() => {});
    } catch (e) {
      /* reporting is best-effort; never let it break the page */
    }
  }

  window.addEventListener("error", (event) => {
    // Uncaught synchronous errors. A resource-load failure (a bad <img> src)
    // also fires this event but carries no `error` object and targets an
    // element rather than the window — skip those: they are not the page's
    // code failing, and they would drown the real ones.
    if (!event || event.target !== window) return;
    const err = event.error;
    reportPageError({
      type: (err && err.name) || "Error",
      message: (err && err.message) || event.message || "uncaught error",
      source: event.filename || null,
      line: typeof event.lineno === "number" ? event.lineno : null,
      col: typeof event.colno === "number" ? event.colno : null,
      stack: (err && err.stack) || null,
    });
  });

  window.addEventListener("unhandledrejection", (event) => {
    const err = event.reason;
    // A superseded/aborted runPython (D113) rejects with a benign AbortError:
    // swallow it so a fire-and-forget re-render that lost the race neither shows
    // the overlay nor logs an "uncaught (in promise)" to the console.
    if (err && err.name === "AbortError") {
      event.preventDefault();
      return;
    }
    // A rejection that names its fix (a signed-out UDF run, …) is one the
    // user can act on, so it gets the overlay too — with its button — even
    // without a traceback; any other non-runPython rejection stays a console
    // line plus a page-error record, as before.
    if (err && (err.traceback || (typeof err.fix === "string" && overlayAction(err)))) {
      showOverlay(err);
      // A runPython failure the page didn't catch: the server already recorded
      // it against the /api/run call (with the real traceback), so recording it
      // again here would double-count the same failure. A fix-only rejection
      // (no traceback) was never recorded there: it still gets its record.
      if (err.traceback) return;
    }
    reportPageError({
      type: (err && err.name) || "UnhandledRejection",
      message: (err && err.message) || String(err),
      stack: (err && err.stack) || null,
    });
  });

  // Start watching after inline page scripts have run, so an opt-out via
  // fused.autoReload(false) (e.g. the code editor) wins the race (LR-5).
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", startAutoReload);
  } else {
    startAutoReload();
  }
})();
