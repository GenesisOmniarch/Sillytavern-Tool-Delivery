// Tool Delivery (Sillytavern-Tool-Delivery)
// The model writes its whole reply into the `text` argument of the
// `write_reply` function call. This extension captures that argument and
// puts it back into the chat as ordinary message text, so history never
// contains a function call. If the model answers in plain text instead,
// the reply passes through untouched (fallback).
//
// Capture happens at the parse stage, before SillyTavern decides what to do
// with tool calls:
// - Streaming: ToolManager.parseToolCalls accumulates deltas into an array.
//   We let it accumulate into a shadow array and expose only the other
//   tools' calls to SillyTavern, so our call never reaches the tool loop.
// - Non-streaming: ToolManager.hasToolCalls(data) is the first place the
//   response is checked for tool calls. We strip our call from `data` there.
// Because SillyTavern never sees our call, it never deletes the (empty)
// reply message, and we write the captured text into that message.
//
// The written text goes through SillyTavern's own reply clean-up
// (cleanUpMessage: "AI Output" regex scripts, trimming, ...), exactly like a
// reply the model wrote as plain text.
//
// Gemini sends function call arguments as a finished object, never as a
// growing string, so a reply cut off inside the call cannot be salvaged from
// the arguments. When Gemini fails to produce a well-formed call (finish
// reason MALFORMED_FUNCTION_CALL, common with long string arguments), its
// finishMessage carries the call it tried to write; the reply is salvaged
// from there instead.

const EXTENSION_NAME = 'tool_delivery';
// Keep in sync with manifest.json (the mock test checks it).
const EXTENSION_VERSION = '0.5.9';

const defaultSettings = {
    enabled: true,
    toolName: 'write_reply',
    // 'required' = force any tool (default), 'function' = force the named
    // function, 'auto' = let the model decide (no forcing).
    forceMode: 'required',
    salvage: true,
    // Show the reply while it streams in (arguments that arrive as a
    // growing string only; Gemini sends them whole).
    streamPreview: true,
    // Verify & retry: when a forced request comes back without a call
    // (plain text, empty or blocked), send it again before anything is
    // shown, up to retryMax more times. For connections that drop the
    // forcing setting (tool_choice / toolConfig).
    retry: true,
    retryMax: 3,
    debug: false,
};

// Per-generation delivery state. Reset on every real (non-dry, non-quiet)
// generation start.
const delivery = {
    // Captured sources of our call: live call objects (streaming arguments
    // keep growing while the stream runs) or { raw } argument values.
    sources: [],
    applied: false,
    // Target message, identified by id and object reference so that a
    // deleted or replaced message is never written to by mistake.
    targetId: null,
    targetRef: null,
    targetLocked: false,
    // The user pressed Stop: SillyTavern skips its auto-swipe then, and so
    // do we.
    stopped: false,
};

// Real toolCalls array (owned by SillyTavern) -> shadow array (ours).
const shadowCalls = new WeakMap();

function getCtx() {
    return SillyTavern.getContext();
}

function getSettings() {
    const ctx = getCtx();
    if (!ctx.extensionSettings[EXTENSION_NAME]) {
        ctx.extensionSettings[EXTENSION_NAME] = { ...defaultSettings };
    }
    return ctx.extensionSettings[EXTENSION_NAME];
}

// Fills in settings added after the user's settings were first saved.
function fillMissingSettings() {
    const settings = getSettings();
    for (const [key, value] of Object.entries(defaultSettings)) {
        if (!Object.hasOwn(settings, key) || settings[key] === undefined) {
            settings[key] = value;
        }
    }
}

// ---- Debug log ----------------------------------------------------------------
// Debug messages go to the browser console and to a log box in the settings
// panel, so that they can be read where no developer tools are available
// (phones).
//
// What is logged: states, decisions and their reasons, character counts,
// the chat completion source, the model name, tool names and finish
// reasons. What is never logged: message text (replies, user messages,
// prompts, finishMessage), and preset names or values (temperature, Min P,
// max tokens, reasoning effort, ...). Error messages can quote the text that
// caused them, so quoted parts are masked before logging.
//
// Levels: info and summary are recorded with debug logging on; warn and
// error are always recorded.
const LOG_LIMIT = 300;
const logEntries = [];
const LOG_PREFIX = { info: '', summary: '== ', warn: '[!] ', error: '[x] ' };

// Error messages can echo the text that caused them. Keep a message only
// when it cannot hold such text: one short line of plain ASCII whose only
// quoted parts are identifiers (as in "reading 'mes'"). Otherwise only the
// error type is logged.
const HIDDEN_DETAILS = '(details hidden: may contain text)';

function maskText(text) {
    const message = String(text);
    const withoutIdentifiers = message.replace(/'[A-Za-z_$][\w$.]*'/g, '');
    if (message.length > 160 || /[\r\n]/.test(message) || /[^\x20-\x7E]/.test(message) || /["'`]/.test(withoutIdentifiers)) {
        return HIDDEN_DETAILS;
    }
    return message;
}

function formatLogArg(arg) {
    if (typeof arg === 'string') {
        return arg;
    }
    if (arg instanceof Error) {
        return `${arg.name}: ${maskText(arg.message)}`;
    }
    if (arg === undefined) {
        return 'undefined';
    }
    try {
        return JSON.stringify(arg);
    } catch {
        return String(arg);
    }
}

function addLogEntry(level, args) {
    const time = new Date().toTimeString().slice(0, 8);
    const line = `${time} ${LOG_PREFIX[level] ?? ''}${args.map(formatLogArg).join(' ')}`;
    // The console gets the same formatted line, never raw objects.
    const consoleMethod = level === 'warn' || level === 'error' ? console.warn : console.log;
    consoleMethod('[ToolDelivery]', line.slice(9));
    logEntries.push({ level, line });
    if (logEntries.length > LOG_LIMIT) {
        logEntries.splice(0, logEntries.length - LOG_LIMIT);
    }
    renderLogBox();
}

function log(...args) {
    if (getSettings().debug) {
        addLogEntry('info', args);
    }
}

// One line per generation: what happened in the end.
function logSummary(...args) {
    if (getSettings().debug) {
        addLogEntry('summary', args);
    }
}

function showLogPanel() {
    if (typeof document !== 'undefined') {
        document.getElementById('tool_delivery_log_panel')?.style.removeProperty('display');
    }
}

// Problems the user should know about: always logged, debug or not.
function warn(...args) {
    addLogEntry('warn', args);
    showLogPanel();
}

function logError(...args) {
    addLogEntry('error', args);
    showLogPanel();
}

let logFilter = 'all';

function getVisibleLogLines() {
    return logEntries
        .filter(entry => logFilter === 'all' || entry.level !== 'info')
        .map(entry => entry.line);
}

function getLogBox() {
    return typeof document === 'undefined' ? null : document.getElementById('tool_delivery_log');
}

function renderLogBox() {
    const box = getLogBox();
    if (!box) {
        return;
    }
    const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 4;
    box.value = getVisibleLogLines().join('\n');
    if (atBottom) {
        box.scrollTop = box.scrollHeight;
    }
}

function clearLog() {
    logEntries.length = 0;
    renderLogBox();
}

// Versions, this extension's settings and the last request's connection,
// put on top of a copied log so that a report is complete. No presets.
function getEnvironmentLines() {
    const settings = getSettings();
    const lines = [
        `Tool Delivery ${EXTENSION_VERSION}`,
        `SillyTavern ${getClientVersion() ?? 'unknown'}`,
        `settings: enabled=${settings.enabled}, mode=${settings.forceMode}, salvage=${settings.salvage}, preview=${settings.streamPreview}, debug=${settings.debug}, retry=${settings.retry} (max ${getRetryLimit()})`,
        `ToolManager hooks: ${installedHooks.length ? installedHooks.join(', ') : 'none (fallback: tool action)'}`,
        `SillyTavern modules: clean-up=${stModules.cleanUpMessage ? 'yes' : 'no'}, auto-swipe check=${stModules.generatedTextFiltered ? 'yes' : 'no'}`,
        `requests from other extensions: ${requestHookInstalled ? `yes (streaming ${canStreamExternal() ? 'yes' : 'no'})` : 'no'}`,
    ];
    if (lastRequest) {
        lines.push(`last request: source=${lastRequest.source}, model=${lastRequest.model}, ${lastRequest.stream ? 'streaming' : 'non-streaming'}`);
    }
    return lines;
}

async function copyLog() {
    const text = [...getEnvironmentLines(), '', ...getVisibleLogLines()].join('\n');
    try {
        await navigator.clipboard.writeText(text);
    } catch {
        // No clipboard API (plain http on a phone): select the text so it
        // can be copied by hand, and try the legacy command.
        const box = getLogBox();
        box?.focus();
        box?.select();
        try {
            document.execCommand('copy');
        } catch {
            // nothing more to try
        }
    }
    globalThis.toastr?.info?.(getUiText().logCopied);
}

// ---- Generation trace ---------------------------------------------------------
// What happened during the current generation, for the debug log summary.
// Holds no text, only states, names and counts.
let traceCounter = 0;
let trace = null;
// Connection of the last chat completion request (source, model, streaming).
let lastRequest = null;
const SUMMARY_DELAY_MS = 1500;

function newTrace(type) {
    flushSummary();
    trace = {
        id: ++traceCounter,
        type,
        startedAt: Date.now(),
        expectingRequest: true,
        request: null,
        toolChoice: null,
        chunks: 0,
        callSeen: false,
        otherCalls: new Set(),
        finishReasons: new Set(),
        format: null,
        deferred: false,
        result: null,
        summaryTimer: null,
        summarized: false,
    };
    return trace;
}

function scheduleSummary() {
    if (!trace || trace.summarized) {
        return;
    }
    if (trace.summaryTimer !== null) {
        clearTimeout(trace.summaryTimer);
    }
    trace.summaryTimer = setTimeout(flushSummary, SUMMARY_DELAY_MS);
}

function noteFinishReason(reason) {
    if (!trace || typeof reason !== 'string' || !reason || trace.finishReasons.has(reason)) {
        return;
    }
    trace.finishReasons.add(reason);
    log(`#${trace.id} finish reason: ${reason}`);
}

function noteOtherCall(name) {
    if (!trace || !name || trace.otherCalls.has(name)) {
        return;
    }
    trace.otherCalls.add(name);
    log(`#${trace.id} other tool call in the reply: ${name}`);
}

function describeOutcome() {
    if (delivery.applied && trace.result) {
        const { method, kind, length, cleanedLength } = trace.result;
        const how = method === 'written' ? 'written into the reply' : 'added as a new message';
        const salvage = kind === 'complete' ? '' : kind === 'truncated' ? ', salvaged from cut-off arguments' : ', salvaged from a failed Gemini call';
        const cleanUp = cleanedLength === length ? '' : `, ${length} -> ${cleanedLength} chars after clean-up`;
        return `delivered: ${how}${salvage} (${cleanedLength} chars${cleanUp})`;
    }
    if (delivery.sources.length > 0) {
        return 'write_reply seen, but it held no usable text: nothing written';
    }
    const message = delivery.targetId === null ? null : getCtx().chat?.[delivery.targetId];
    const length = typeof message?.mes === 'string' ? message.mes.length : 0;
    if (length > 0) {
        return `passed through: no write_reply call, the model wrote plain text (${length} chars)`;
    }
    return 'empty: no write_reply call and no text';
}

function flushSummary() {
    if (!trace || trace.summarized) {
        return;
    }
    if (trace.summaryTimer !== null) {
        clearTimeout(trace.summaryTimer);
        trace.summaryTimer = null;
    }
    trace.summarized = true;
    const parts = [describeOutcome()];
    if (trace.request) {
        parts.push(`${trace.request.source}, ${trace.request.stream ? 'streaming' : 'non-streaming'}`);
    }
    if (trace.toolChoice !== null) {
        parts.push(`tool_choice ${JSON.stringify(trace.toolChoice)}`);
    }
    if (trace.finishReasons.size) {
        parts.push(`finish: ${[...trace.finishReasons].join(', ')}`);
    }
    if (trace.otherCalls.size) {
        parts.push(`other tools: ${[...trace.otherCalls].join(', ')}`);
    }
    if (delivery.stopped) {
        parts.push('stopped by the user');
    }
    parts.push(`${((Date.now() - trace.startedAt) / 1000).toFixed(1)}s`);
    logSummary(`#${trace.id} ${trace.type}: ${parts.join(' | ')}`);
    // Hints for the outcomes that need the user's attention.
    if (!delivery.applied && delivery.sources.length === 0 && trace.finishReasons.has('MALFORMED_FUNCTION_CALL')) {
        log(`#${trace.id} hint: Gemini failed to write a function call, and it was not write_reply (or salvage is off)`);
    }
    if (trace.request && !trace.request.hasOurTool) {
        log(`#${trace.id} hint: write_reply was not in the request; check that function calling is enabled`);
    }
}

const SIMPLE_ESCAPES = { '"': '"', '\\': '\\', '/': '/', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' };

// Decodes a JSON string body starting at `start` (just after the opening
// quote). Stops at the closing quote or at the end of input. An escape cut
// off by truncation (a lone backslash, an incomplete \uXXXX, or a high
// surrogate without its pair) is dropped rather than guessed.
function readJsonString(src, start) {
    let out = '';
    let i = start;
    while (i < src.length) {
        const ch = src[i];
        if (ch === '"') {
            return { value: out, end: i + 1, complete: true };
        }
        if (ch !== '\\') {
            out += ch;
            i++;
            continue;
        }
        if (i + 1 >= src.length) {
            break; // lone backslash at the cut
        }
        const esc = src[i + 1];
        if (esc in SIMPLE_ESCAPES) {
            out += SIMPLE_ESCAPES[esc];
            i += 2;
            continue;
        }
        if (esc === 'u') {
            const hex = src.slice(i + 2, i + 6);
            if (hex.length < 4) {
                break; // incomplete \u escape at the cut
            }
            if (/^[0-9a-fA-F]{4}$/.test(hex)) {
                out += String.fromCharCode(parseInt(hex, 16));
                i += 6;
                continue;
            }
        }
        // Invalid escape: keep the character as written.
        out += esc;
        i += 2;
    }
    // Truncated: drop a dangling high surrogate.
    if (/[\uD800-\uDBFF]$/.test(out)) {
        out = out.slice(0, -1);
    }
    return { value: out, end: src.length, complete: false };
}

function skipWhitespace(src, i) {
    while (i < src.length && /\s/.test(src[i])) {
        i++;
    }
    return i;
}

// Skips one JSON value starting at i. Returns the index after it, or -1
// when the input ends first.
function skipJsonValue(src, i) {
    if (src[i] === '"') {
        const str = readJsonString(src, i + 1);
        return str.complete ? str.end : -1;
    }
    if (src[i] === '{' || src[i] === '[') {
        let depth = 0;
        while (i < src.length) {
            const ch = src[i];
            if (ch === '"') {
                const str = readJsonString(src, i + 1);
                if (!str.complete) {
                    return -1;
                }
                i = str.end;
                continue;
            }
            if (ch === '{' || ch === '[') {
                depth++;
            } else if (ch === '}' || ch === ']') {
                depth--;
                if (depth === 0) {
                    return i + 1;
                }
            }
            i++;
        }
        return -1;
    }
    // Number, true, false, null
    while (i < src.length && !/[,}\]\s]/.test(src[i])) {
        i++;
    }
    return i < src.length ? i : -1;
}

// Finds the top-level "text" string in a possibly truncated JSON object.
// Keys of nested objects are never mistaken for it.
function scanTopLevelText(src) {
    let i = src.indexOf('{');
    if (i < 0) {
        return null;
    }
    i++;
    while (i < src.length) {
        i = skipWhitespace(src, i);
        if (src[i] === ',') {
            i++;
            continue;
        }
        if (src[i] !== '"') {
            return null; // end of object, or not JSON we understand
        }
        const key = readJsonString(src, i + 1);
        if (!key.complete) {
            return null;
        }
        i = skipWhitespace(src, key.end);
        if (src[i] !== ':') {
            return null;
        }
        i = skipWhitespace(src, i + 1);
        if (key.value === 'text') {
            return src[i] === '"' ? readJsonString(src, i + 1) : null;
        }
        i = skipJsonValue(src, i);
        if (i < 0) {
            return null;
        }
    }
    return null;
}

// Extracts the reply from the delivery call's raw arguments.
// Returns { text, complete } or null when nothing usable is found.
// complete=false means the arguments were truncated and the text was
// salvaged up to the cut.
function parseDeliveryArgs(rawArgs, { allowSalvage = true } = {}) {
    let raw = rawArgs;
    if (raw && typeof raw === 'object') {
        return typeof raw.text === 'string' ? { text: raw.text, complete: true } : null;
    }
    if (typeof raw !== 'string' || raw.trim() === '') {
        return null;
    }
    try {
        let parsed = JSON.parse(raw);
        // Some gateways double-encode the arguments.
        if (typeof parsed === 'string') {
            raw = parsed;
            parsed = JSON.parse(parsed);
        }
        if (typeof parsed?.text === 'string') {
            return { text: parsed.text, complete: true };
        }
        return null; // valid JSON without a text string: nothing to salvage
    } catch {
        // truncated or malformed: fall through to the scanner
    }
    if (!allowSalvage) {
        return null;
    }
    const found = scanTopLevelText(raw);
    if (!found) {
        return null;
    }
    return { text: found.value, complete: found.complete };
}

// Python escapes, plus JSON's \/ so that a JSON-style body
// ({"text": "..."}) decodes the same way.
const PYTHON_ESCAPES = { '\n': '', '\\': '\\', "'": "'", '"': '"', '/': '/', a: '\x07', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v', 0: '\0' };

// Decodes a Python-style string literal body starting at `start` (just
// after the opening quote). `quote` is ", ', """ or '''. Stops at the
// closing quote or at the end of input; an escape cut off at the end is
// dropped.
function readPythonString(src, start, quote) {
    let out = '';
    let i = start;
    while (i < src.length) {
        if (src.startsWith(quote, i)) {
            return { value: out, end: i + quote.length, complete: true };
        }
        const ch = src[i];
        if (ch !== '\\') {
            out += ch;
            i++;
            continue;
        }
        if (i + 1 >= src.length) {
            break;
        }
        const esc = src[i + 1];
        if (esc in PYTHON_ESCAPES) {
            out += PYTHON_ESCAPES[esc];
            i += 2;
            continue;
        }
        const hexLength = { x: 2, u: 4, U: 8 }[esc];
        if (hexLength) {
            const hex = src.slice(i + 2, i + 2 + hexLength);
            if (hex.length < hexLength) {
                break;
            }
            if (/^[0-9a-fA-F]+$/.test(hex)) {
                out += String.fromCodePoint(parseInt(hex, 16));
                i += 2 + hexLength;
                continue;
            }
        }
        // Unknown escape: Python keeps the backslash.
        out += ch + esc;
        i += 2;
    }
    if (/[\uD800-\uDBFF]$/.test(out)) {
        out = out.slice(0, -1);
    }
    return { value: out, end: src.length, complete: false };
}

// Gemini's internal string delimiter, seen in finishMessage of some models.
const GEMINI_STRING_DELIMITER = '<ctrl46>';

// Extracts the text argument from the call text Gemini reports in
// finishMessage with finish reason MALFORMED_FUNCTION_CALL, e.g.
//   Malformed function call: print(default_api.write_reply(text="..."))
//   Malformed function call: call:default_api:write_reply{text:<ctrl46>...<ctrl46>}
// Returns { text, complete } or null when no text argument is found.
function parseMalformedCall(message, toolName) {
    if (typeof message !== 'string') {
        return null;
    }
    const nameIndex = message.indexOf(toolName);
    if (nameIndex < 0) {
        return null;
    }
    const rest = message.slice(nameIndex + toolName.length);
    const start = findTextArgument(rest);
    if (start < 0) {
        return null;
    }
    for (const quote of ['"""', "'''", '"', "'"]) {
        if (rest.startsWith(quote, start)) {
            const str = readPythonString(rest, start + quote.length, quote);
            return { text: str.value, complete: str.complete };
        }
    }
    if (rest.startsWith(GEMINI_STRING_DELIMITER, start)) {
        const bodyStart = start + GEMINI_STRING_DELIMITER.length;
        const end = rest.indexOf(GEMINI_STRING_DELIMITER, bodyStart);
        return end < 0
            ? { text: rest.slice(bodyStart), complete: false }
            : { text: rest.slice(bodyStart, end), complete: true };
    }
    return null;
}

// Where the value of the text argument starts in a call written as code
// (after the tool name), or -1. Other arguments (continuity…) come before it;
// their string values are skipped, so a "text" inside them is never taken
// for the argument.
function findTextArgument(rest) {
    const key = /text\s*[:=]\s*/y;
    const quotedKey = /\s*[:=]\s*/y;
    let i = 0;
    while (i < rest.length) {
        if (rest.startsWith(GEMINI_STRING_DELIMITER, i)) {
            const end = rest.indexOf(GEMINI_STRING_DELIMITER, i + GEMINI_STRING_DELIMITER.length);
            if (end < 0) {
                return -1;
            }
            i = end + GEMINI_STRING_DELIMITER.length;
            continue;
        }
        const quote = ['"""', "'''", '"', "'"].find(q => rest.startsWith(q, i));
        if (quote) {
            const str = readPythonString(rest, i + quote.length, quote);
            if (!str.complete) {
                return -1;
            }
            if (str.value === 'text') {
                quotedKey.lastIndex = str.end;
                const m = quotedKey.exec(rest);
                if (m) {
                    return str.end + m[0].length;
                }
            }
            i = str.end;
            continue;
        }
        if (i === 0 || /[\s({,]/.test(rest[i - 1])) {
            key.lastIndex = i;
            const m = key.exec(rest);
            if (m) {
                return i + m[0].length;
            }
        }
        i++;
    }
    return -1;
}

// String-only convenience wrapper (salvage always on).
function salvageText(rawArgs) {
    return parseDeliveryArgs(rawArgs)?.text ?? null;
}

function resetDelivery() {
    delivery.sources = [];
    delivery.applied = false;
    delivery.targetId = null;
    delivery.targetRef = null;
    delivery.targetLocked = false;
    delivery.stopped = false;
    delivery.captureKind = 'complete';
}

function getCallName(call) {
    return call?.function?.name ?? call?.name ?? null;
}

function isDeliveryCall(call) {
    return getCallName(call) === getSettings().toolName;
}

// Raw arguments of a captured source, untouched: a string (possibly
// truncated JSON) or an already-parsed object. Never parsed here, so a
// truncated string reaches the salvage step intact.
function getRawArgs(source) {
    if (source && Object.hasOwn(source, 'raw')) {
        return source.raw;
    }
    if (source?.function && 'arguments' in source.function) {
        return source.function.arguments;
    }
    // Claude-style streaming keeps the raw JSON here until it parses.
    if (typeof source?.__input_json_delta === 'string') {
        return source.__input_json_delta;
    }
    return source?.input ?? source?.args ?? source?.arguments ?? '';
}

function addSource(source) {
    if (!delivery.sources.includes(source)) {
        delivery.sources.push(source);
    }
}

// Reply text of one captured source: { text, complete } or null.
function readSource(source, allowSalvage) {
    if (source && Object.hasOwn(source, 'malformed')) {
        // Gemini MALFORMED_FUNCTION_CALL: only used with salvage on.
        return allowSalvage ? parseMalformedCall(source.malformed, getSettings().toolName) : null;
    }
    return parseDeliveryArgs(getRawArgs(source), { allowSalvage });
}

// Reply text of a list of captured sources, joined by blank lines.
// Returns { text, kind } (text null when nothing usable was captured).
// kind: 'complete', 'truncated' (cut-off arguments) or 'malformed' (failed
// Gemini call). `onSalvage(source, result)` is told about salvaged parts.
function combineSources(sources, { allowSalvage, onSalvage = null } = {}) {
    const parts = [];
    let kind = 'complete';
    for (const source of sources) {
        const result = readSource(source, allowSalvage);
        if (result && result.text.length > 0) {
            if (Object.hasOwn(source, 'malformed')) {
                kind = 'malformed';
                onSalvage?.(source, result);
            } else if (!result.complete) {
                kind = kind === 'malformed' ? kind : 'truncated';
                onSalvage?.(source, result);
            }
            parts.push(result.text);
        }
    }
    return { text: parts.length > 0 ? parts.join('\n\n') : null, kind };
}

// Captured reply text, or null when nothing usable was captured.
// `quiet` suppresses logging (used for the streaming preview).
function getCapturedText({ quiet = false } = {}) {
    const { text, kind } = combineSources(delivery.sources, {
        allowSalvage: getSettings().salvage !== false,
        onSalvage: quiet ? null : (source, result) => {
            if (Object.hasOwn(source, 'malformed')) {
                log('text salvaged from a failed Gemini function call; length', result.text.length, result.complete ? '' : '(cut off)');
            } else {
                log('arguments were cut off; salvaged length', result.text.length);
            }
        },
    });
    if (!quiet) {
        delivery.captureKind = kind;
    }
    if (!quiet && delivery.sources.length > 1) {
        log('multiple delivery calls captured:', delivery.sources.length);
    }
    return text;
}

// ---- SillyTavern modules ----------------------------------------------------
// Functions SillyTavern does not put on getContext(). Loaded once at start;
// when a module cannot be loaded the matching step is skipped.
const stModules = {
    cleanUpMessage: null,
    generatedTextFiltered: null,
    script: null,
};

// SillyTavern's version, e.g. "1.19.0" (from CLIENT_VERSION in script.js,
// "SillyTavern:1.19.0:...").
function getClientVersion() {
    const clientVersion = stModules.script?.CLIENT_VERSION;
    return typeof clientVersion === 'string' ? (clientVersion.split(':')[1] ?? null) : null;
}

// Names of the ToolManager functions this extension hooks into.
const installedHooks = [];

// Third-party extensions are served from /scripts/extensions/third-party/<name>/.
const ST_SCRIPT_PATH = '../../../../script.js';
const ST_POWER_USER_PATH = '../../../power-user.js';

// The mock test passes its own loader; SillyTavern loads this file as an ES
// module, where import() resolves paths relative to this file.
// eslint-disable-next-line no-undef
const importModule = typeof __toolDeliveryImport === 'function' ? __toolDeliveryImport : path => import(path);

async function loadStModules() {
    try {
        const script = await importModule(ST_SCRIPT_PATH);
        stModules.script = script ?? null;
        if (typeof script?.cleanUpMessage === 'function') {
            stModules.cleanUpMessage = script.cleanUpMessage;
        }
    } catch (error) {
        logError('script.js not loadable; replies are written without clean-up', error);
    }
    try {
        const powerUser = await importModule(ST_POWER_USER_PATH);
        if (typeof powerUser?.generatedTextFiltered === 'function') {
            stModules.generatedTextFiltered = powerUser.generatedTextFiltered;
        }
    } catch (error) {
        logError('power-user.js not loadable; auto-swipe is not checked', error);
    }
    if (!stModules.cleanUpMessage) {
        warn('cleanUpMessage is not available: "AI Output" regex scripts and trimming are not applied to delivered replies.');
    }
    // For streamed requests from other extensions (see "Requests from other
    // extensions").
    try {
        const sseStream = await importModule(ST_SSE_STREAM_PATH);
        if (typeof sseStream?.default === 'function') {
            streamModules.EventSourceStream = sseStream.default;
        }
    } catch (error) {
        logError('sse-stream.js not loadable', error);
    }
    try {
        const openai = await importModule(ST_OPENAI_PATH);
        if (typeof openai?.getStreamingReply === 'function') {
            streamModules.getStreamingReply = openai.getStreamingReply;
        }
        if (typeof openai?.tryParseStreamingError === 'function') {
            streamModules.tryParseStreamingError = openai.tryParseStreamingError;
        }
    } catch (error) {
        logError('openai.js not loadable', error);
    }
    if (!canStreamExternal()) {
        warn('Streamed requests from other extensions (SceneVault, ...) are sent without write_reply: SillyTavern\'s streaming reader is not loadable.');
    }
}

// Applies SillyTavern's reply clean-up, the same call Generate() makes for a
// normal reply: stopping strings, "AI Output" regex scripts, name prefixes,
// trailing spaces, sentence and whitespace trimming per the user's settings.
// `final=false` keeps incomplete sentences (streaming preview).
function postProcess(text, { final = true } = {}) {
    if (!stModules.cleanUpMessage) {
        return text;
    }
    try {
        return stModules.cleanUpMessage({
            getMessage: text,
            isImpersonate: false,
            isContinue: false,
            displayIncompleteSentences: !final,
        });
    } catch (error) {
        logError('cleanUpMessage failed; writing the text as captured', error);
        return text;
    }
}

function rememberTarget(messageId) {
    const chat = getCtx().chat;
    const message = chat?.[messageId];
    if (!message) {
        return;
    }
    delivery.targetId = messageId;
    delivery.targetRef = message;
    log('target message recorded, id', messageId);
}

function writeIntoMessage(messageId, message, text) {
    const ctx = getCtx();
    message.mes = text;
    // Keep the active swipe in sync, otherwise switching swipes would bring
    // back the empty text SillyTavern stored there.
    if (Array.isArray(message.swipes) && Number.isInteger(message.swipe_id)
        && message.swipe_id >= 0 && message.swipe_id < message.swipes.length) {
        message.swipes[message.swipe_id] = text;
    }
    if (typeof ctx.updateMessageBlock === 'function') {
        ctx.updateMessageBlock(messageId, message);
    }
    log('message text written, id', messageId, 'length', text.length);
}

async function appendNewMessage(text) {
    const ctx = getCtx();
    // saveReply with type 'normal' always pushes a new character message
    // (group chats included) and renders it.
    await ctx.saveReply({ type: 'normal', getMessage: text });
    log('new reply message added, length', text.length);
}

async function saveChat() {
    const ctx = getCtx();
    if (typeof ctx.saveChat === 'function') {
        await ctx.saveChat();
    }
}

// Writes the captured text into the recorded target message.
// - Target is a live character message: write into it.
// - Target is a user (or system) message: never overwrite it; add a new
//   reply message instead.
// - Target unknown or gone: wait, unless allowNew (the caller knows no
//   target message will arrive any more), in which case add a new message.
async function tryDeliver({ allowNew = false } = {}) {
    if (delivery.applied || delivery.sources.length === 0) {
        return false;
    }
    const captured = getCapturedText();
    if (captured === null) {
        log('delivery call seen but no usable text argument');
        return false;
    }
    const text = postProcess(captured);
    if (trace) {
        trace.result = { kind: delivery.captureKind, length: captured.length, cleanedLength: text.length };
    }
    const chat = getCtx().chat;
    const message = delivery.targetId === null ? undefined : chat?.[delivery.targetId];
    const targetIsLive = !!message && message === delivery.targetRef;

    if (targetIsLive && !message.is_user && !message.is_system) {
        delivery.applied = true;
        stopPreview();
        const messageId = delivery.targetId;
        if (trace?.result) {
            trace.result.method = 'written';
        }
        writeIntoMessage(messageId, message, text);
        await saveChat();
        scheduleAutoSwipe(messageId, message, text);
        scheduleSummary();
        return true;
    }
    if (targetIsLive || allowNew) {
        // Either the target is a user/system message (guard) or no
        // target can be expected any more.
        delivery.applied = true;
        stopPreview();
        log(targetIsLive ? 'target is not a character message; adding a new one' : 'no live target; adding a new message');
        if (trace?.result) {
            trace.result.method = 'added';
        }
        await appendNewMessage(text);
        await saveChat();
        scheduleSummary();
        return true;
    }
    return false;
}

// SillyTavern judges auto-swipe on the reply text it finalized, which is
// empty for a delivered reply. Repeat the judgement on the delivered text,
// after SillyTavern is done with the message, the way it would have.
function scheduleAutoSwipe(messageId, message, text) {
    const ctx = getCtx();
    if (!ctx.powerUserSettings?.auto_swipe || !stModules.generatedTextFiltered || delivery.stopped) {
        return;
    }
    let filtered = false;
    try {
        filtered = stModules.generatedTextFiltered(text);
    } catch (error) {
        logError('auto-swipe check failed', error);
    }
    if (!filtered) {
        log('auto-swipe: delivered reply passes the filter; kept');
        return;
    }
    setTimeout(() => {
        const chat = getCtx().chat;
        // Only if the reply is still the last message and unchanged.
        if (chat?.[messageId] !== message || chat.length - 1 !== messageId || message.mes !== text) {
            return;
        }
        log('delivered reply matches the auto-swipe filter; swiping');
        getCtx().swipe?.to?.(null, 'right', { source: 'auto_swipe', repeated: true, forceMesId: messageId });
    }, 0);
}

// ---- Streaming preview --------------------------------------------------------
// SillyTavern renders the (empty) streamed text on every tick. While our
// arguments stream in, put the reply so far into the message instead, and
// put it back whenever SillyTavern overwrites it. The message data is never
// touched here; the final text is written on delivery.
const PREVIEW_INTERVAL_MS = 100;
const preview = {
    active: false,
    timer: null,
    text: null,
    element: null,
    html: null,
    observer: null,
};

function startPreview() {
    stopPreview();
    preview.active = getSettings().streamPreview !== false;
}

function stopPreview() {
    preview.active = false;
    if (preview.timer !== null) {
        clearTimeout(preview.timer);
        preview.timer = null;
    }
    preview.observer?.disconnect();
    preview.observer = null;
    preview.element = null;
    preview.html = null;
}

function schedulePreview() {
    if (!preview.active || preview.timer !== null || delivery.sources.length === 0) {
        return;
    }
    preview.timer = setTimeout(renderPreview, PREVIEW_INTERVAL_MS);
}

function renderPreview() {
    preview.timer = null;
    if (!preview.active || delivery.applied) {
        return;
    }
    const captured = getCapturedText({ quiet: true });
    if (captured === null) {
        return;
    }
    const text = postProcess(captured, { final: false });
    preview.text = text;
    if (typeof document === 'undefined') {
        return;
    }
    const ctx = getCtx();
    // The message being streamed is always the last one.
    const messageId = (ctx.chat?.length ?? 0) - 1;
    const message = ctx.chat?.[messageId];
    if (!message || message.is_user || message.is_system || typeof ctx.messageFormatting !== 'function') {
        return;
    }
    const element = document.querySelector(`#chat .mes[mesid="${messageId}"] .mes_text`);
    if (!element) {
        return;
    }
    element.innerHTML = ctx.messageFormatting(text, message.name, message.is_system, message.is_user, messageId);
    // Compare with the browser's own serialization, not our input string.
    preview.html = element.innerHTML;
    if (preview.element !== element) {
        preview.observer?.disconnect();
        preview.element = element;
        preview.observer = new MutationObserver(() => {
            if (preview.active && preview.element && preview.element.innerHTML !== preview.html) {
                preview.element.innerHTML = preview.html;
                preview.html = preview.element.innerHTML;
            }
        });
        preview.observer.observe(element, { childList: true, characterData: true, subtree: true });
    }
}

// Rebuilds SillyTavern's toolCalls array from the shadow, without our call.
function syncVisibleCalls(realCalls, shadow) {
    realCalls.length = 0;
    shadow.forEach((calls, choiceIndex) => {
        if (!Array.isArray(calls)) {
            return;
        }
        const visible = [];
        for (const call of calls) {
            if (!call) {
                continue;
            }
            if (!getCallName(call)) {
                // Name not streamed yet; keep it hidden until we know
                // whether it is ours.
                continue;
            }
            if (isDeliveryCall(call)) {
                if (choiceIndex === 0) {
                    addSource(call);
                }
                continue;
            }
            visible.push(call);
        }
        if (visible.length > 0) {
            realCalls[choiceIndex] = visible;
        }
    });
}

// Debug trace of one streamed chunk: our call appearing, other tools'
// calls, finish reasons. Names and reasons only.
function traceStreamChunk(parsed, visibleCalls) {
    if (!trace || !getSettings().debug) {
        return;
    }
    trace.chunks++;
    if (!trace.callSeen && delivery.sources.length > 0) {
        trace.callSeen = true;
        log(`#${trace.id} write_reply call started (streaming, chunk ${trace.chunks})`);
    }
    for (const call of visibleCalls[0] ?? []) {
        noteOtherCall(getCallName(call));
    }
    for (const choice of Array.isArray(parsed?.choices) ? parsed.choices : []) {
        noteFinishReason(choice?.finish_reason);
    }
    if (Array.isArray(parsed?.candidates)) {
        noteFinishReason(parsed.candidates[0]?.finishReason);
    }
    noteFinishReason(parsed?.delta?.stop_reason);
}

// Gemini streaming: a chunk finishing with MALFORMED_FUNCTION_CALL carries
// the call the model tried to write in finishMessage. SillyTavern ignores it
// (the reply ends up empty); keep it as a source to salvage the text from.
function captureMalformedGeminiCall(parsed) {
    const candidate = Array.isArray(parsed?.candidates) ? parsed.candidates[0] : null;
    if (candidate?.finishReason !== 'MALFORMED_FUNCTION_CALL' || typeof candidate.finishMessage !== 'string') {
        return;
    }
    if (!candidate.finishMessage.includes(getSettings().toolName)) {
        log('Gemini reported a failed (malformed) call of another tool; ignored');
        return;
    }
    log('Gemini reported a failed (malformed) write_reply call; salvaging from finishMessage');
    addSource({ malformed: candidate.finishMessage });
}

// Strips our call from non-streaming response data (in place). For each
// call of ours, onCapture(source, format) receives its raw arguments; for
// each other tool call, onOther(name). Returns the format of the last
// captured call, or null when none was found.
function stripDeliveryCalls(data, { onCapture, onOther = () => {} }) {
    let format = null;
    const capture = (source, name) => {
        onCapture(source, name);
        format = name;
    };

    // OpenAI-compatible: choices[index 0].message.tool_calls
    if (Array.isArray(data?.choices)) {
        const choice = data.choices.find(c => c?.index === 0) ?? data.choices[0];
        const toolCalls = choice?.message?.tool_calls;
        if (Array.isArray(toolCalls)) {
            const remaining = [];
            for (const call of toolCalls) {
                if (isDeliveryCall(call)) {
                    capture(call, 'OpenAI-compatible');
                } else {
                    onOther(getCallName(call));
                    remaining.push(call);
                }
            }
            choice.message.tool_calls = remaining;
        }
    }

    // Google AI Studio: responseContent.parts[].functionCall
    if (Array.isArray(data?.responseContent?.parts)) {
        data.responseContent.parts = data.responseContent.parts.filter((part) => {
            if (part?.functionCall && isDeliveryCall(part.functionCall)) {
                capture({ raw: part.functionCall.args ?? '' }, 'Gemini');
                return false;
            }
            if (part?.functionCall) {
                onOther(getCallName(part.functionCall));
            }
            return true;
        });
    }

    // Cohere: message.tool_calls (an array, or a single call)
    if (data?.message && typeof data.message.tool_calls === 'object' && data.message.tool_calls !== null) {
        const calls = Array.isArray(data.message.tool_calls) ? data.message.tool_calls : [data.message.tool_calls];
        const remaining = calls.filter((call) => {
            if (isDeliveryCall(call)) {
                capture(call, 'Cohere');
                return false;
            }
            onOther(getCallName(call));
            return true;
        });
        if (remaining.length !== calls.length) {
            data.message.tool_calls = remaining;
        }
    }

    // Claude: content[] of type tool_use
    if (Array.isArray(data?.content)) {
        data.content = data.content.filter((block) => {
            if (block?.type === 'tool_use' && isDeliveryCall(block)) {
                capture({ raw: block.input ?? '' }, 'Claude');
                return false;
            }
            if (block?.type === 'tool_use') {
                onOther(getCallName(block));
            }
            return true;
        });
    }
    return format;
}

// Strips our call from non-streaming response data and captures its raw
// arguments. Returns true when something was captured.
function captureFromResponseData(data) {
    if (trace && Array.isArray(data?.choices)) {
        noteFinishReason(data.choices[0]?.finish_reason);
    }
    const format = stripDeliveryCalls(data, { onCapture: addSource, onOther: noteOtherCall });
    if (format && trace) {
        trace.format = format;
        log(`#${trace.id} write_reply captured from the non-streaming response (${format})`);
    }
    return format !== null;
}

function installToolManagerOverrides() {
    const ctx = getCtx();
    const toolManager = ctx.ToolManager ?? SillyTavern.ToolManager;
    if (!toolManager) {
        warn('ToolManager is not available; falling back to the tool action (no salvage of cut-off replies)');
        return;
    }

    if (typeof toolManager.parseToolCalls === 'function' && !toolManager.parseToolCalls.__toolDelivery) {
        const vanillaParseToolCalls = toolManager.parseToolCalls;
        const override = function (toolCalls, parsed, ...rest) {
            const self = this ?? toolManager;
            if (!getSettings().enabled || !Array.isArray(toolCalls)) {
                return vanillaParseToolCalls.call(self, toolCalls, parsed, ...rest);
            }
            let shadow = shadowCalls.get(toolCalls);
            if (!shadow) {
                // Carry over anything already accumulated before we took over.
                shadow = toolCalls.slice();
                shadowCalls.set(toolCalls, shadow);
            }
            // SillyTavern 1.19.x mutates the array in place and returns void.
            const result = vanillaParseToolCalls.call(self, shadow, parsed, ...rest);
            try {
                syncVisibleCalls(toolCalls, shadow);
            } catch (error) {
                logError('parseToolCalls sync failed, passing through', error);
                toolCalls.length = 0;
                shadow.forEach((calls, index) => { toolCalls[index] = calls; });
            }
            try {
                traceStreamChunk(parsed, toolCalls);
            } catch (error) {
                logError('stream trace failed', error);
            }
            try {
                captureMalformedGeminiCall(parsed);
            } catch (error) {
                logError('malformed call capture failed', error);
            }
            schedulePreview();
            return result;
        };
        override.__toolDelivery = true;
        toolManager.parseToolCalls = override;
        installedHooks.push('parseToolCalls');
    }

    if (typeof toolManager.hasToolCalls === 'function' && !toolManager.hasToolCalls.__toolDelivery) {
        const vanillaHasToolCalls = toolManager.hasToolCalls;
        const override = function (data, ...rest) {
            const self = this ?? toolManager;
            let captured = false;
            if (getSettings().enabled) {
                try {
                    captured = captureFromResponseData(data);
                } catch (error) {
                    logError('hasToolCalls capture failed, passing through', error);
                }
            }
            const otherCalls = vanillaHasToolCalls.call(self, data, ...rest);
            if (captured && !otherCalls) {
                // Non-streaming: saveReply has already created the reply
                // message and MESSAGE_RECEIVED recorded it.
                tryDeliver().catch(error => logError('delivery failed', error));
            }
            scheduleSummary();
            if (captured && otherCalls) {
                if (trace) {
                    trace.deferred = true;
                }
                // Other tools were called too. SillyTavern may now delete the
                // reply message (it still holds the empty text), so writing
                // here could be lost. Deliver after the tools ran instead.
                log('other tool calls in the same reply; delivery deferred');
            }
            return otherCalls;
        };
        override.__toolDelivery = true;
        toolManager.hasToolCalls = override;
        installedHooks.push('hasToolCalls');
    }

    if (typeof toolManager.invokeFunctionTools === 'function' && !toolManager.invokeFunctionTools.__toolDelivery) {
        const vanillaInvokeFunctionTools = toolManager.invokeFunctionTools;
        const override = async function (...args) {
            const self = this ?? toolManager;
            const result = await vanillaInvokeFunctionTools.apply(self, args);
            // SillyTavern only gets here with tool calls other than ours (or
            // non-streaming, where ours was delivered already). It has either
            // kept the reply message (then MESSAGE_RECEIVED recorded it) or
            // deleted it, and it will start a follow-up generation next,
            // which resets the delivery state. Deliver now so that the reply
            // is not lost: into the kept message, or as a new one.
            if (getSettings().enabled && delivery.sources.length > 0 && !delivery.applied) {
                try {
                    await tryDeliver({ allowNew: true });
                } catch (error) {
                    logError('delivery after tool calls failed', error);
                }
            }
            return result;
        };
        override.__toolDelivery = true;
        toolManager.invokeFunctionTools = override;
        installedHooks.push('invokeFunctionTools');
    }
}

const DELIVERY_TOOL_DESCRIPTION = 'Deliver your complete reply. Fill in scene_state and continuity first, then put the entire reply text, in full, into the text argument. This is the only channel for your reply.';

// The fields come in this order on purpose: the first one is fixed to
// "continuing" and the second is one short line, so that by the time the
// model writes text it has already committed to continuing the scene (in
// place of a prefill). Only text is read; the other fields are never shown
// or stored.
function getDeliveryToolParameters() {
    return {
        $schema: 'http://json-schema.org/draft-04/schema#',
        type: 'object',
        properties: {
            scene_state: {
                type: 'string',
                enum: ['continuing'],
            },
            continuity: {
                type: 'string',
                description: 'One short line: where the scene stands now.',
            },
            text: {
                type: 'string',
                description: 'The complete reply, exactly as instructed.',
            },
        },
        required: ['scene_state', 'continuity', 'text'],
    };
}

function registerDeliveryTool() {
    const ctx = getCtx();
    const settings = getSettings();
    ctx.registerFunctionTool({
        name: settings.toolName,
        displayName: 'Write Reply',
        description: DELIVERY_TOOL_DESCRIPTION,
        parameters: getDeliveryToolParameters(),
        action: async (args) => {
            // Last-resort path: only reached when the parse-stage capture did
            // not run. SillyTavern may already have deleted the empty reply
            // message here, and it stops the generation right after this
            // stealth call, so no target message will arrive any more.
            addSource({ raw: args ?? '' });
            await tryDeliver({ allowNew: true });
            return '';
        },
        formatMessage: () => '',
        shouldRegister: () => getSettings().enabled,
        stealth: true,
    });
}

// Whether SillyTavern's server will turn on extended thinking for this
// Claude request. Mirrors sendClaudeRequest in SillyTavern 1.19.1
// (src/endpoints/backends/chat-completions.js): thinking-capable models
// think unless the reasoning effort is 'auto', and Fable / Claude 5 models
// think even then. Anthropic rejects forced tool use while thinking.
function isClaudeThinkingRequest(request) {
    const model = String(request?.model ?? '');
    const alwaysThinks = /claude-fable/.test(model) || /claude-(opus-5|sonnet-5)/.test(model);
    const canThink = alwaysThinks || /^claude-(3-7|opus-4|sonnet-4|haiku-4-5)/.test(model);
    if (!canThink) {
        return false;
    }
    return alwaysThinks || request?.reasoning_effort !== 'auto';
}

// The tool_choice value to send for this request, in the form SillyTavern's
// server expects for its chat completion source, or null to leave the
// request as it is (no forcing).
function resolveToolChoice(settings, request) {
    if (settings.forceMode !== 'function' && settings.forceMode !== 'required') {
        return null;
    }
    if (request?.chat_completion_source === 'claude') {
        // The server wraps the value as { type: tool_choice }, so only a
        // plain string works, and naming a function is not possible.
        // 'any' becomes Anthropic's { type: 'any' }.
        if (isClaudeThinkingRequest(request)) {
            log('Claude request with extended thinking: Anthropic rejects forced tool calls, so not forcing');
            return null;
        }
        return 'any';
    }
    if (settings.forceMode === 'function') {
        return { type: 'function', function: { name: settings.toolName } };
    }
    return 'required';
}

function applyToolChoice(settingsReadyEvent) {
    const settings = getSettings();
    const target = settingsReadyEvent?.settings ?? settingsReadyEvent;
    if (!target || typeof target !== 'object') {
        return;
    }
    // Only force when our tool is actually in the request (quiet,
    // impersonate and continue generations carry no tools).
    const toolNames = Array.isArray(target.tools) ? target.tools.map(tool => tool?.function?.name).filter(Boolean) : [];
    const hasOurTool = toolNames.includes(settings.toolName);
    traceRequest(target, toolNames, hasOurTool);
    const label = trace && trace.request?.target === target ? `#${trace.id} ` : '';
    if (!settings.enabled) {
        log(`${label}extension disabled: request left as it is`);
        return;
    }
    if (!hasOurTool) {
        log(`${label}write_reply is not in this request (function calling off, or a quiet / impersonate / continue generation): nothing forced`);
        return;
    }
    if (settings.forceMode === 'auto') {
        log(`${label}mode Auto: tool_choice left as ${JSON.stringify(target.tool_choice ?? null)}, the model decides`);
        noteToolChoice(target);
        return;
    }
    const toolChoice = resolveToolChoice(settings, target);
    if (toolChoice !== null) {
        target.tool_choice = toolChoice;
        log(`${label}tool_choice set to`, target.tool_choice);
    } else {
        log(`${label}tool_choice left as ${JSON.stringify(target.tool_choice ?? null)}`);
    }
    noteToolChoice(target);
}

function noteToolChoice(target) {
    if (trace && trace.request?.target === target) {
        trace.toolChoice = target.tool_choice ?? null;
    }
}

// Records the connection of a request: source, model, streaming, tool
// names. Nothing from the preset (no sampler values, no prompt).
function traceRequest(target, toolNames, hasOurTool) {
    const source = String(target.chat_completion_source ?? 'unknown');
    const model = String(target.model ?? 'unknown');
    const stream = !!target.stream;
    lastRequest = { source, model, stream };
    if (trace && trace.expectingRequest) {
        trace.expectingRequest = false;
        trace.request = { target, source, model, stream, hasOurTool };
        log(`#${trace.id} request: source=${source}, model=${model}, ${stream ? 'streaming' : 'non-streaming'}, tools=[${toolNames.join(', ')}]`);
    } else {
        log(`background request (not a chat reply): source=${source}, model=${model}, tools=[${toolNames.join(', ')}]`);
    }
}

function onGenerationStarted(type, _options, dryRun) {
    // Dry runs (prompt itemization) and background quiet generations must
    // not disturb the state of the generation in progress.
    if (dryRun || type === 'quiet') {
        return;
    }
    resetDelivery();
    startPreview();
    newTrace(type);
    log(`#${trace.id} generation started: ${type}`);
    if (type === 'swipe') {
        // The swiped message already exists and is the target.
        const chat = getCtx().chat;
        rememberTarget((chat?.length ?? 0) - 1);
    }
}

async function onMessageReceived(messageId) {
    stopPreview();
    if (!delivery.targetLocked) {
        delivery.targetLocked = true;
        rememberTarget(messageId);
    }
    await tryDeliver();
    scheduleSummary();
}

function onGenerationStopped() {
    delivery.stopped = true;
    if (trace && !trace.summarized) {
        log(`#${trace.id} stopped by the user`);
    }
}

async function onGenerationEnded() {
    // Covers streams that end without MESSAGE_RECEIVED (an errored swipe).
    // Only delivers when a target is already recorded.
    if (delivery.targetId !== null) {
        await tryDeliver();
    }
    scheduleSummary();
}

// ---- Requests from other extensions -------------------------------------------
// Other extensions (SceneVault, ...) send their own Chat Completion requests
// through SillyTavern's ChatCompletionService, outside of a chat generation.
// SillyTavern puts no tools into those requests, so the model answers them in
// plain text. A caller that wants its reply delivered through write_reply as
// well marks its request data with `tool_delivery: { caller: '<name>' }`.
// For a marked request this extension:
// - removes the mark, adds write_reply and sets tool_choice with the same
//   settings as for chat replies (enabled, forced call mode, salvage),
// - sends the request itself and takes the reply out of the call,
// - hands the reply back as ordinary text, in the shapes
//   ChatCompletionService.sendRequest returns: a response object
//   (extractData = false; the text is put where extractMessageFromData
//   reads it), { content, reasoning } (extractData = true), or for a
//   streamed request a function creating an async generator that yields
//   { text, swipes, state } with the reply text so far.
// Nothing is written into the chat, and no clean-up (regex, trimming) is
// applied: the caller gets the text the model wrote. Requests without the
// mark are not touched.
const REQUEST_FLAG = 'tool_delivery';
const ST_SSE_STREAM_PATH = '../../../sse-stream.js';
const ST_OPENAI_PATH = '../../../openai.js';
const CHAT_COMPLETION_URL = '/api/backends/chat-completions/generate';
// Pieces of SillyTavern's streaming reader (same as ChatCompletionService
// uses), loaded with the other modules.
const streamModules = {
    EventSourceStream: null,
    getStreamingReply: null,
    tryParseStreamingError: null,
};
let requestHookInstalled = false;
let externalCounter = 0;

function canStreamExternal() {
    return !!(streamModules.EventSourceStream && streamModules.getStreamingReply && streamModules.tryParseStreamingError);
}

function getCallerName(flag) {
    const name = String(flag?.caller ?? '').replace(/[^\w .-]/g, '').trim().slice(0, 40);
    return name || 'extension';
}

// Why a marked request is sent without write_reply, or null when it gets it.
// Follows what decides it for chat replies: the extension switch, and
// SillyTavern's own check of function calling for the request's connection
// (Enable function calling, Prompt Post-Processing, the model).
function getExternalSkipReason(request) {
    const settings = getSettings();
    if (!settings.enabled) {
        return 'extension disabled';
    }
    if (!request.chat_completion_source) {
        return 'not a Chat Completion request';
    }
    if (request.json_schema) {
        return 'structured output request';
    }
    if (request.stream && !canStreamExternal()) {
        return 'SillyTavern streaming modules not loadable';
    }
    const ctx = getCtx();
    const toolManager = ctx.ToolManager ?? SillyTavern.ToolManager;
    const connection = { ...(ctx.chatCompletionSettings ?? {}), chat_completion_source: request.chat_completion_source };
    if (!connection.function_calling) {
        return 'function calling is off (Enable function calling in the AI Response Configuration)';
    }
    // SillyTavern refuses function calling with a Prompt Post-Processing
    // type without "tools", because it turns earlier tool calls in the chat
    // into plain text. The request's own type is what the server applies;
    // a request without earlier tool calls (SceneVault, other extensions)
    // loses nothing to it, so it is checked as "None" then.
    // Connection profiles store "None" as 'none' (the /prompt-post-processing
    // command's value), which SillyTavern's own check does not take for None.
    const rawPostProcessing = request.custom_prompt_post_processing;
    const postProcessing = rawPostProcessing === 'none' || rawPostProcessing === null ? '' : rawPostProcessing;
    if (postProcessing !== undefined) {
        connection.custom_prompt_post_processing = hasToolHistory(request.messages) || POST_PROCESSING_WITH_TOOLS.includes(postProcessing)
            ? postProcessing
            : '';
    }
    if (typeof toolManager?.isToolCallingSupported === 'function') {
        try {
            if (!toolManager.isToolCallingSupported(connection, request.model)) {
                if (!POST_PROCESSING_WITH_TOOLS.includes(connection.custom_prompt_post_processing ?? '')) {
                    return `Prompt Post-Processing "${connection.custom_prompt_post_processing}" removes tool calls, and this request has earlier tool calls`;
                }
                return `SillyTavern reports no function calling for source ${request.chat_completion_source}, model ${request.model ?? 'unknown'} (main API ${ctx.mainApi ?? 'unknown'})`;
            }
        } catch (error) {
            logError('function calling check failed', error);
            return `function calling check failed: ${error?.message ?? error}`;
        }
    }
    return null;
}

// Prompt Post-Processing types that keep tool calls ('' = None).
const POST_PROCESSING_WITH_TOOLS = ['', 'merge_tools', 'semi_tools', 'strict_tools'];

// Whether a prompt carries earlier tool calls or their results.
function hasToolHistory(messages) {
    return Array.isArray(messages) && messages.some(m => m?.role === 'tool' || (Array.isArray(m?.tool_calls) && m.tool_calls.length > 0));
}

// Adds write_reply and the tool_choice for the connection to a request.
function addDeliveryTool(request) {
    const settings = getSettings();
    const tools = Array.isArray(request.tools) ? request.tools.filter(tool => tool?.function?.name !== settings.toolName) : [];
    tools.push({
        type: 'function',
        function: { name: settings.toolName, description: DELIVERY_TOOL_DESCRIPTION, parameters: getDeliveryToolParameters() },
    });
    request.tools = tools;
    // Auto (and Claude with thinking) still sends a value: SillyTavern's
    // server always passes one on for Claude.
    request.tool_choice = resolveToolChoice(settings, request) ?? 'auto';
}

// Reasoning of a non-streaming response, for extractData = true.
function getResponseReasoning(data) {
    const message = (data?.choices?.find?.(c => c?.index === 0) ?? data?.choices?.[0])?.message;
    if (typeof message?.reasoning_content === 'string') {
        return message.reasoning_content;
    }
    if (typeof message?.reasoning === 'string') {
        return message.reasoning;
    }
    if (Array.isArray(data?.content)) {
        return data.content.filter(block => block?.type === 'thinking').map(block => block.thinking ?? '').join('\n\n');
    }
    return '';
}

// Puts the reply text where SillyTavern's extractMessageFromData reads it
// for Chat Completion: Claude's text blocks, choices[0].message.content
// (OpenAI-compatible, and Gemini as SillyTavern's server wraps it), or
// Cohere's message.content.
function putReplyText(data, text) {
    if (Array.isArray(data.content)) {
        data.content = [...data.content.filter(block => block?.type !== 'text'), { type: 'text', text }];
        return;
    }
    if (Array.isArray(data.choices) && data.choices.length > 0) {
        const choice = data.choices.find(c => c?.index === 0) ?? data.choices[0];
        choice.message = { ...(choice.message ?? {}), content: text };
        if (Array.isArray(choice.message.tool_calls) && choice.message.tool_calls.length === 0) {
            delete choice.message.tool_calls;
        }
        return;
    }
    if (data.message && typeof data.message === 'object') {
        data.message.content = [{ type: 'text', text }];
        return;
    }
    data.choices = [{ index: 0, message: { role: 'assistant', content: text } }];
}

function finishExternalResponse(data, extractData, label, forced = false) {
    const sources = [];
    let format = null;
    if (data && typeof data === 'object') {
        format = stripDeliveryCalls(data, { onCapture: source => sources.push(source) });
    }
    const { text, kind } = combineSources(sources, { allowSalvage: getSettings().salvage !== false });
    if (text !== null) {
        putReplyText(data, text);
        logSummary(`${label}: delivered${kind === 'complete' ? '' : ', salvaged from cut-off arguments'} (${text.length} chars, ${format}, non-streaming)`);
    } else if (sources.length > 0) {
        logSummary(`${label}: write_reply seen, but it held no usable text`);
    } else {
        logSummary(`${label}: passed through (no write_reply call, non-streaming)`);
    }
    const status = getDeliveryStatus({ text, kind }, sources, forced);
    if (data && typeof data === 'object') {
        data.tool_delivery = status;
    }
    if (!extractData) {
        return data;
    }
    const ctx = getCtx();
    const content = text ?? (typeof ctx.extractMessageFromData === 'function' ? ctx.extractMessageFromData(data, 'openai') : '');
    return { content, reasoning: getResponseReasoning(data), tool_delivery: status };
}

// Streamed tool calls of choice 0, as { name, args } by stream position.
// Same formats SillyTavern's ToolManager.parseToolCalls reads: OpenAI-
// compatible deltas (arguments concatenated), Cohere tool-call events,
// Claude tool_use blocks with input_json_delta, Gemini functionCall parts
// (whole arguments). A Gemini call that failed (MALFORMED_FUNCTION_CALL) is
// kept from finishMessage.
function collectStreamedCalls(collected, parsed) {
    for (const choice of Array.isArray(parsed?.choices) ? parsed.choices : []) {
        const deltas = choice?.delta?.tool_calls;
        if ((choice?.index ?? 0) !== 0 || !Array.isArray(deltas)) {
            continue;
        }
        deltas.forEach((delta, position) => {
            const key = `oai:${typeof delta?.index === 'number' ? delta.index : position}`;
            let entry = collected.calls.get(key);
            if (!entry) {
                entry = { name: null, args: '' };
                collected.calls.set(key, entry);
            }
            entry.name = entry.name || delta?.function?.name || null;
            const args = delta?.function?.arguments;
            if (typeof args === 'string') {
                entry.args = (typeof entry.args === 'string' ? entry.args : '') + args;
            } else if (args && typeof args === 'object') {
                entry.args = args;
            }
        });
    }
    const cohereCall = parsed?.delta?.message?.tool_calls;
    if (typeof parsed?.type === 'string' && parsed.type.startsWith('tool-call-') && cohereCall && typeof cohereCall === 'object') {
        const key = `cohere:${parsed.index ?? 0}`;
        let entry = collected.calls.get(key);
        if (!entry) {
            entry = { name: null, args: '' };
            collected.calls.set(key, entry);
        }
        entry.name = entry.name || cohereCall.function?.name || null;
        const args = cohereCall.function?.arguments;
        if (typeof args === 'string') {
            entry.args += args;
        }
    }
    if (parsed?.content_block?.type === 'tool_use') {
        collected.calls.set(`claude:${parsed.index ?? 0}`, { name: parsed.content_block.name ?? null, args: '', input: parsed.content_block.input });
    }
    if (parsed?.delta?.type === 'input_json_delta') {
        const entry = collected.calls.get(`claude:${parsed.index ?? 0}`);
        if (entry) {
            entry.args += parsed.delta.partial_json ?? '';
        }
    }
    if (Array.isArray(parsed?.candidates)) {
        const candidate = parsed.candidates[0];
        for (const part of candidate?.content?.parts ?? []) {
            if (part?.functionCall) {
                collected.calls.set(`gemini:${collected.calls.size}`, { name: part.functionCall.name ?? null, args: part.functionCall.args ?? '' });
            }
        }
        if (candidate?.finishReason === 'MALFORMED_FUNCTION_CALL' && typeof candidate.finishMessage === 'string'
            && candidate.finishMessage.includes(getSettings().toolName)) {
            collected.malformed.push(candidate.finishMessage);
        }
    }
}

function getStreamedSources(collected) {
    const toolName = getSettings().toolName;
    const sources = [];
    for (const entry of collected.calls.values()) {
        if (entry.name === toolName) {
            const hasDeltas = typeof entry.args === 'string' && entry.args !== '';
            sources.push({ raw: hasDeltas || entry.input === undefined ? entry.args : entry.input });
        }
    }
    for (const message of collected.malformed) {
        sources.push({ malformed: message });
    }
    return sources;
}

// What a caller sees of the delivery: on every streamed chunk (toolDelivery)
// and on a non-streamed response (tool_delivery).
//   delivered: the text is the reply taken out of write_reply
//   kind:      'complete', 'truncated' or 'malformed' (salvaged), else null
//   seen:      a write_reply call came (it may have held no usable text)
//   forced:    tool_choice forced a call
function getDeliveryStatus(result, sources, forced, outcome = null) {
    const delivered = result.text !== null;
    const status = { delivered, kind: delivered ? result.kind : null, seen: sources.length > 0, forced };
    // Verify & retry gave up: what the attempts came back with.
    if (outcome && !outcome.delivered) {
        status.retry = outcome;
    }
    return status;
}

function isForcedChoice(toolChoice) {
    return toolChoice !== undefined && toolChoice !== null && toolChoice !== 'auto' && toolChoice !== 'none';
}

// Sends a marked streaming request and reads it the way
// ChatCompletionService.sendRequest does (SillyTavern 1.19.1), yielding the
// reply taken out of write_reply (or the plain text when the model wrote no
// call). When a call is forced, plain text the model writes before the call
// is not passed on (callers append what they receive, so a switch from plain
// text to the call's text would mix the two); it is given only at the end,
// when no call came.
async function sendExternalStream(request, signal, label, record = null) {
    const forced = isForcedChoice(request.tool_choice);
    const response = await fetch(CHAT_COMPLETION_URL, {
        method: 'POST',
        headers: getCtx().getRequestHeaders(),
        cache: 'no-cache',
        body: JSON.stringify(request),
        signal: signal ?? new AbortController().signal,
    });
    if (!response.ok) {
        const text = await response.text();
        streamModules.tryParseStreamingError(response, text, { quiet: true });
        throw new Error(`Got response status ${response.status}`);
    }
    const outcome = response.toolDeliveryOutcome ?? null;
    if (record) {
        record.retry = outcome;
    }
    const eventStream = new streamModules.EventSourceStream();
    response.body.pipeThrough(eventStream);
    const reader = eventStream.readable.getReader();
    return async function* streamData() {
        let plain = '';
        const state = { reasoning: '', images: [], signature: '', toolSignatures: {} };
        const collected = { calls: new Map(), malformed: [] };
        let result = { text: null, kind: 'complete' };
        let sources = [];
        try {
            while (true) {
                const { done, value } = await reader.read();
                if (done) {
                    break;
                }
                const rawData = value.data;
                if (rawData === '[DONE]') {
                    break;
                }
                streamModules.tryParseStreamingError(response, rawData, { quiet: true });
                const parsed = JSON.parse(rawData);
                const reply = streamModules.getStreamingReply(parsed, state, {
                    chatCompletionSource: request.chat_completion_source,
                    overrideShowThoughts: true,
                });
                if (!(Array.isArray(parsed?.choices) && parsed.choices[0]?.index > 0)) {
                    plain += reply;
                }
                collectStreamedCalls(collected, parsed);
                sources = getStreamedSources(collected);
                result = combineSources(sources, { allowSalvage: getSettings().salvage !== false });
                yield {
                    text: result.text ?? (forced ? '' : plain),
                    swipes: [],
                    state,
                    toolDelivery: getDeliveryStatus(result, sources, forced, outcome),
                };
            }
            if (forced && result.text === null && sources.length === 0 && plain !== '') {
                // A forced call never came: the model's plain text is the reply.
                yield { text: plain, swipes: [], state, toolDelivery: getDeliveryStatus(result, sources, forced, outcome) };
            }
        } finally {
            if (result.text !== null) {
                const salvaged = result.kind === 'complete' ? '' : result.kind === 'truncated' ? ', salvaged from cut-off arguments' : ', salvaged from a failed Gemini call';
                logSummary(`${label}: delivered${salvaged} (${result.text.length} chars, streaming)`);
            } else if (sources.length > 0) {
                logSummary(`${label}: write_reply seen, but it held no usable text`);
            } else {
                logSummary(`${label}: passed through (no write_reply call, ${plain.length} chars, streaming)`);
            }
        }
    };
}

function installRequestServiceOverride() {
    const service = getCtx().ChatCompletionService;
    if (typeof service?.sendRequest !== 'function') {
        warn('ChatCompletionService is not available; requests from other extensions are sent without write_reply');
        return;
    }
    if (service.sendRequest.__toolDelivery) {
        requestHookInstalled = true;
        return;
    }
    const vanillaSendRequest = service.sendRequest;
    const override = async function (data, extractData = true, signal = null) {
        const self = this ?? service;
        if (!data || typeof data !== 'object' || !Object.hasOwn(data, REQUEST_FLAG)) {
            return vanillaSendRequest.call(self, data, extractData, signal);
        }
        const request = { ...data };
        const caller = getCallerName(request[REQUEST_FLAG]);
        delete request[REQUEST_FLAG];
        const label = `request from ${caller} #${++externalCounter}`;
        const skipReason = getExternalSkipReason(request);
        const record = { id: externalCounter, writeReply: !skipReason, reason: skipReason, retry: null };
        lastExternalRequests.set(caller, record);
        if (skipReason) {
            log(`${label}: sent without write_reply (${skipReason})`);
            return vanillaSendRequest.call(self, request, extractData, signal);
        }
        addDeliveryTool(request);
        log(`${label}: source=${request.chat_completion_source}, model=${request.model ?? 'unknown'}, ${request.stream ? 'streaming' : 'non-streaming'}, tool_choice ${JSON.stringify(request.tool_choice)}`);
        if (request.stream) {
            return sendExternalStream(request, signal, label, record);
        }
        const json = await vanillaSendRequest.call(self, request, false, signal);
        return finishExternalResponse(json, extractData, label, isForcedChoice(request.tool_choice));
    };
    override.__toolDelivery = true;
    service.sendRequest = override;
    requestHookInstalled = true;
}

// The last marked request of each caller (for lastRequest()).
const lastExternalRequests = new Map();

// What other extensions see of this one: globalThis.ToolDelivery.
function exposePublicApi() {
    globalThis.ToolDelivery = Object.freeze({
        version: EXTENSION_VERSION,
        apiVersion: 1,
        // The key to put into Chat Completion request data, with
        // { caller: '<extension name>' } as its value.
        requestFlag: REQUEST_FLAG,
        // Whether marked requests are delivered through write_reply now.
        // Off when the extension is disabled. (Function calling and the
        // connection are checked per request.)
        acceptsRequests: () => requestHookInstalled && getSettings().enabled !== false,
        // How the last marked request of a caller was sent:
        // { id, writeReply, reason, retry } (reason: why write_reply was not
        // added; retry: what the attempts came back with when verify & retry
        // gave up, streaming), or null when there was none.
        lastRequest: (caller) => {
            const record = lastExternalRequests.get(String(caller ?? ''));
            return record ? Object.freeze({ ...record }) : null;
        },
    });
}

// ---- Verify & retry -----------------------------------------------------------
// Some connections (relays such as Kie.ai) drop tool_choice / toolConfig, so
// a "forced" call is up to the model. When a request that carries
// write_reply comes back without a call, it is sent again before
// SillyTavern (or the calling extension) reads anything, up to retryMax
// more times; the last attempt is passed on as it is.
//
// The hook is the global fetch, for POST requests to SillyTavern's Chat
// Completion endpoint whose body carries write_reply: chat replies
// (sendOpenAIRequest), ChatCompletionService requests and this extension's
// own requests for other extensions all go through it.
//   Non-streaming: the response is read whole and checked for a call.
//   Streaming: events are held back until the first one that decides:
//     a tool call -> the held events and the rest of the stream are passed on;
//     visible text, an error event, or the end without a call -> the
//     attempt is cancelled at once (no more output is generated for it)
//     and the request is sent again.
// Reasoning (thoughts) never decides. Responses with an HTTP error status
// (bad request, key, quota, server down) are passed on, never retried:
// they say nothing about the call, and callers handle them (SceneVault
// retries 502 / 503 itself). Error bodies sent with HTTP 200 (Kie.ai's
// {"code", "msg"}) count as "no call" and are retried.
const CHAT_COMPLETION_GENERATE_PATH = '/api/backends/chat-completions/generate';
let retryCounter = 0;
// Waits before resending after a connection error (before anything was
// generated). Its own budget, besides retryMax.
// eslint-disable-next-line no-undef
const testHooks = typeof __toolDeliveryTestHooks === 'object' && __toolDeliveryTestHooks ? __toolDeliveryTestHooks : {};
const ERROR_RETRY_DELAYS = testHooks.errorRetryDelays ?? [2000, 4000, 6000, 8000];

function getRetryLimit() {
    const value = Number(getSettings().retryMax);
    return Number.isFinite(value) ? Math.min(Math.max(Math.round(value), 1), 10) : 3;
}

// The request a retry applies to, or null to send it untouched.
function getRetryRequest(input, init) {
    const settings = getSettings();
    if (!settings.enabled || !settings.retry || settings.forceMode === 'auto') {
        return null;
    }
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input?.url;
    if (typeof url !== 'string' || !url.includes(CHAT_COMPLETION_GENERATE_PATH) || typeof init?.body !== 'string') {
        return null;
    }
    if (String(init.method ?? 'GET').toUpperCase() !== 'POST') {
        return null;
    }
    let body;
    try {
        body = JSON.parse(init.body);
    } catch {
        return null;
    }
    const toolNames = Array.isArray(body?.tools) ? body.tools.map(tool => tool?.function?.name) : [];
    if (!toolNames.includes(settings.toolName)) {
        return null;
    }
    return { stream: !!body.stream, source: String(body.chat_completion_source ?? 'unknown') };
}

// What one parsed event (or a whole non-streamed response) shows:
// 'call', 'text', 'error' or null (nothing decisive yet).
function classifyResponseEvent(parsed) {
    if (!parsed || typeof parsed !== 'object') {
        return null;
    }
    if (parsed.error) {
        return 'error';
    }
    const hasText = value => typeof value === 'string' && value.trim() !== '';
    // OpenAI-compatible
    if (Array.isArray(parsed.choices)) {
        const choice = parsed.choices.find(c => (c?.index ?? 0) === 0);
        const toolCalls = choice?.delta?.tool_calls ?? choice?.message?.tool_calls;
        if (Array.isArray(toolCalls) && toolCalls.length > 0) {
            return 'call';
        }
        if (hasText(choice?.delta?.content) || hasText(choice?.message?.content)) {
            return 'text';
        }
    }
    // Claude
    if (parsed.content_block?.type === 'tool_use') {
        return 'call';
    }
    if ((parsed.content_block?.type === 'text' && hasText(parsed.content_block.text))
        || (parsed.delta?.type === 'text_delta' && hasText(parsed.delta.text))) {
        return 'text';
    }
    // Cohere
    if (parsed.type === 'tool-call-start') {
        return 'call';
    }
    if (parsed.type === 'content-delta' && hasText(parsed.delta?.message?.content?.text)) {
        return 'text';
    }
    // Gemini
    if (Array.isArray(parsed.candidates)) {
        const candidate = parsed.candidates[0];
        const parts = candidate?.content?.parts ?? [];
        if (parts.some(part => part?.functionCall)) {
            return 'call';
        }
        // A failed call of ours is salvaged from finishMessage.
        if (candidate?.finishReason === 'MALFORMED_FUNCTION_CALL' && String(candidate.finishMessage ?? '').includes(getSettings().toolName)) {
            return 'call';
        }
        if (parts.some(part => !part?.thought && hasText(part?.text))) {
            return 'text';
        }
    }
    return null;
}

// The parsed JSON of one SSE event, or null. A body that is not SSE at all
// (a JSON error sent instead of a stream) is read as one event.
function parseSseEvent(eventText, info = null) {
    const lines = eventText.split(/\r?\n/);
    const dataLines = lines.filter(line => line.startsWith('data:'));
    let data = dataLines.map(line => line.slice(5).replace(/^ /, '')).join('\n').trim();
    if (dataLines.length === 0 && eventText.trim().startsWith('{')) {
        data = eventText.trim();
        if (info) {
            info.notSse = true;
        }
    }
    if (data === '' || data === '[DONE]') {
        return null;
    }
    try {
        return JSON.parse(data);
    } catch {
        if (info) {
            info.unreadable++;
        }
        return null;
    }
}

function classifySseEvent(eventText) {
    return classifyResponseEvent(parseSseEvent(eventText));
}

// What one attempt without a call brought, for the debug log. Never text:
// counts, finish / block reasons, token counts, error codes and the names
// of the fields that came (not their values).
function newAttemptInfo() {
    return { events: 0, unreadable: 0, notSse: false, finish: new Set(), block: new Set(), reasoningChars: 0, tokens: null, credits: null, errors: [], fields: new Set() };
}

function collectFieldNames(value, path, fields, depth = 0) {
    if (fields.size >= 16 || depth > 4 || !value || typeof value !== 'object') {
        return;
    }
    const target = Array.isArray(value) ? value[0] : value;
    if (!target || typeof target !== 'object') {
        if (path) {
            fields.add(path);
        }
        return;
    }
    for (const key of Object.keys(target)) {
        const child = target[key];
        const childPath = (path ? `${path}.` : '') + key + (Array.isArray(child) ? '[]' : '');
        if (child && typeof child === 'object') {
            collectFieldNames(child, childPath, fields, depth + 1);
        } else {
            fields.add(childPath);
        }
        if (fields.size >= 16) {
            return;
        }
    }
}

function noteAttemptEvent(info, parsed) {
    if (!parsed || typeof parsed !== 'object') {
        return;
    }
    info.events++;
    collectFieldNames(parsed, '', info.fields);
    const short = value => String(value).slice(0, 120);
    // Errors: { error: {...} } and Kie.ai's { code, msg } (code 200 = success).
    if (parsed.error) {
        const e = parsed.error;
        info.errors.push(typeof e === 'object' ? `${e.code ?? e.type ?? e.status ?? ''} ${short(e.message ?? '')}`.trim() : short(e));
    }
    if (parsed.code !== undefined && parsed.code !== 200 && (parsed.msg !== undefined || parsed.message !== undefined)) {
        info.errors.push(`code ${parsed.code}: ${short(parsed.msg ?? parsed.message)}`);
    }
    for (const choice of Array.isArray(parsed.choices) ? parsed.choices : []) {
        for (const reason of [choice?.finish_reason, choice?.native_finish_reason]) {
            if (reason) {
                info.finish.add(String(reason));
            }
        }
        for (const field of ['reasoning_content', 'reasoning']) {
            const value = choice?.delta?.[field] ?? choice?.message?.[field];
            if (typeof value === 'string') {
                info.reasoningChars += value.length;
            }
        }
    }
    for (const candidate of Array.isArray(parsed.candidates) ? parsed.candidates : []) {
        if (candidate?.finishReason) {
            info.finish.add(String(candidate.finishReason));
        }
        for (const part of candidate?.content?.parts ?? []) {
            if (part?.thought && typeof part.text === 'string') {
                info.reasoningChars += part.text.length;
            }
        }
    }
    const block = parsed.promptFeedback?.blockReason ?? parsed.prompt_feedback?.block_reason;
    if (block) {
        info.block.add(String(block));
    }
    if (parsed.delta?.stop_reason) {
        info.finish.add(String(parsed.delta.stop_reason));
    }
    if (parsed.delta?.type === 'thinking_delta' && typeof parsed.delta.thinking === 'string') {
        info.reasoningChars += parsed.delta.thinking.length;
    }
    if (parsed.usage && typeof parsed.usage === 'object') {
        info.tokens = {
            out: parsed.usage.completion_tokens ?? parsed.usage.output_tokens ?? null,
            reasoning: parsed.usage.completion_tokens_details?.reasoning_tokens ?? null,
        };
    }
    // Kie.ai reports what a response cost.
    if (typeof parsed.credits_consumed === 'number') {
        info.credits = (info.credits ?? 0) + parsed.credits_consumed;
    }
    if (parsed.usageMetadata && typeof parsed.usageMetadata === 'object') {
        info.tokens = {
            out: parsed.usageMetadata.candidatesTokenCount ?? null,
            reasoning: parsed.usageMetadata.thoughtsTokenCount ?? null,
        };
    }
}

function describeAttempt(info) {
    if (!info) {
        return '';
    }
    const parts = [`events ${info.events}`];
    if (info.notSse) {
        parts.push('not a stream (JSON body)');
    }
    if (info.unreadable) {
        parts.push(`unreadable events ${info.unreadable}`);
    }
    if (info.finish.size) {
        parts.push(`finish ${[...info.finish].join('/')}`);
    }
    if (info.block.size) {
        parts.push(`blocked ${[...info.block].join('/')}`);
    }
    parts.push(`reasoning ${info.reasoningChars} chars`);
    if (info.tokens) {
        parts.push(`output tokens ${info.tokens.out ?? '?'}${info.tokens.reasoning !== null ? ` (reasoning ${info.tokens.reasoning})` : ''}`);
    }
    if (info.credits !== null) {
        parts.push(`credits ${Math.round(info.credits * 10000) / 10000}`);
    }
    if (info.errors.length) {
        parts.push(`error ${info.errors.slice(0, 2).join('; ')}`);
    }
    if (info.fields.size) {
        parts.push(`fields ${[...info.fields].join(', ')}`);
    }
    return ` [${parts.join(', ')}]`;
}

// One attempt's result as the provider gave it: finish / block reasons,
// errors, tokens (what callers show; no reply text).
function summarizeAttempt(result, seconds = null) {
    const info = result.info;
    return Object.freeze({
        verdict: result.verdict,
        // From sending to the verdict (a stream is cancelled at that point).
        seconds: seconds === null ? null : Math.round(seconds),
        finish: info ? [...info.finish] : [],
        block: info ? [...info.block] : [],
        errors: info ? info.errors.slice(0, 2) : (result.error ? [String(result.error?.message ?? result.error)] : []),
        outputTokens: info?.tokens?.out ?? null,
        reasoningTokens: info?.tokens?.reasoning ?? null,
    });
}

function copyResponse(response, body) {
    return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
}

// Reads a streamed response until an event decides. Returns
// { verdict, response } where response (for 'call') replays the held
// bytes and then the rest of the stream.
// Reads a streamed response until an event decides. Returns { verdict,
// info, pass, discard }: pass() gives the response as it came (the held
// bytes, then the rest of the stream), discard() drops it.
async function checkStreamedResponse(response) {
    if (!response.body) {
        return { verdict: 'end', info: newAttemptInfo(), pass: () => response, discard: () => {} };
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    const info = newAttemptInfo();
    const held = [];
    let pending = '';
    let verdict = null;
    const readEvent = (eventText) => {
        const parsed = parseSseEvent(eventText, info);
        noteAttemptEvent(info, parsed);
        return classifyResponseEvent(parsed);
    };
    while (!verdict) {
        const { done, value } = await reader.read();
        if (done) {
            verdict = readEvent(pending + decoder.decode()) ?? 'end';
            break;
        }
        held.push(value);
        pending += decoder.decode(value, { stream: true });
        const events = pending.split(/\r?\n\r?\n/);
        pending = events.pop();
        for (const event of events) {
            verdict = readEvent(event);
            if (verdict) {
                break;
            }
        }
    }
    let next = 0;
    const body = new ReadableStream({
        async pull(controller) {
            if (next < held.length) {
                controller.enqueue(held[next++]);
                return;
            }
            try {
                const { done, value } = await reader.read();
                if (done) {
                    controller.close();
                } else {
                    controller.enqueue(value);
                }
            } catch (error) {
                controller.error(error);
            }
        },
        cancel(reason) {
            return reader.cancel(reason);
        },
    }, { highWaterMark: 0 });
    return {
        verdict,
        info,
        // The response as it came: the held bytes, then the rest.
        pass: () => copyResponse(response, body),
        discard: () => { reader.cancel().catch(() => {}); },
    };
}

async function checkJsonResponse(response) {
    const raw = await response.text();
    const info = newAttemptInfo();
    let data;
    try {
        data = JSON.parse(raw);
    } catch {
        info.unreadable++;
        return { verdict: 'not JSON', info, pass: () => copyResponse(response, raw), discard: () => {} };
    }
    noteAttemptEvent(info, data);
    let calls = 0;
    // A copy: stripDeliveryCalls removes what it finds.
    stripDeliveryCalls(JSON.parse(raw), { onCapture: () => { calls++; }, onOther: () => { calls++; } });
    const pass = () => copyResponse(response, raw);
    if (calls > 0) {
        return { verdict: 'call', info, pass, discard: () => {} };
    }
    return { verdict: classifyResponseEvent(data) ?? 'end', info, pass, discard: () => {} };
}

const RETRY_REASONS = {
    text: 'plain text instead of a call',
    end: 'no call (empty or blocked)',
    error: 'error instead of a call',
    'not JSON': 'unreadable response',
    'connection error': 'connection lost while reading',
};

// An error from the connection (Kie.ai's {"code", "msg"} with HTTP 200, an
// error event, an unreadable body, a dropped connection) before anything
// was generated. Such attempts are not charged (Kie.ai reports no
// credits_consumed for them), so they get their own, longer budget.
function isProviderError(result) {
    const info = result.info;
    const generated = info && (info.reasoningChars > 0 || Number(info.tokens?.out) > 0 || Number(info.credits) > 0);
    if (generated) {
        return false;
    }
    return result.verdict === 'error' || result.verdict === 'not JSON' || result.verdict === 'connection error'
        || (result.verdict === 'end' && info?.errors.length > 0);
}

function abortableDelay(ms, signal) {
    return new Promise((resolve, reject) => {
        if (signal?.aborted) {
            reject(signal.reason ?? new DOMException('The operation was aborted.', 'AbortError'));
            return;
        }
        const timer = setTimeout(() => {
            signal?.removeEventListener('abort', onAbort);
            resolve();
        }, ms);
        const onAbort = () => {
            clearTimeout(timer);
            reject(signal.reason ?? new DOMException('The operation was aborted.', 'AbortError'));
        };
        signal?.addEventListener('abort', onAbort, { once: true });
    });
}

async function fetchWithRetry(originalFetch, input, init, request) {
    const limit = getRetryLimit();
    const label = `retry check #${++retryCounter}`;
    const outer = init.signal ?? null;
    const body = init.body;
    let noCallRetries = 0;
    // What each attempt came back with, for the caller (lastRequest / status).
    const history = [];
    let errorRetries = 0;
    for (let attempt = 0; ; attempt++) {
        if (outer?.aborted) {
            throw outer.reason ?? new DOMException('The operation was aborted.', 'AbortError');
        }
        const controller = new AbortController();
        const onAbort = () => controller.abort(outer.reason);
        outer?.addEventListener('abort', onAbort, { once: true });
        const attemptStart = Date.now();
        const response = await originalFetch.call(globalThis, input, { ...init, body, signal: controller.signal });
        if (!response.ok) {
            log(`${label}: HTTP ${response.status}, passed on (not retried)`);
            return response;
        }
        let result;
        try {
            result = request.stream ? await checkStreamedResponse(response) : await checkJsonResponse(response);
        } catch (error) {
            if (outer?.aborted) {
                throw error;
            }
            result = { verdict: 'connection error', info: null, error };
        }
        if (result.verdict === 'call') {
            if (attempt > 0) {
                logSummary(`${label}: write_reply call came on attempt ${attempt + 1} (${request.source}, ${request.stream ? 'streaming' : 'non-streaming'})`);
            } else {
                log(`${label}: write_reply call came on the first attempt`);
            }
            // The attempts before this one (empty on the first), with their seconds and waits.
            const passed = result.pass();
            passed.toolDeliveryOutcome = Object.freeze({ attempts: attempt + 1, delivered: true, history: Object.freeze(history.slice()) });
            return passed;
        }
        const providerError = isProviderError(result);
        const reason = (RETRY_REASONS[result.verdict] ?? result.verdict) + (providerError ? ', connection error before generating' : '');
        const details = describeAttempt(result.info);
        history.push(summarizeAttempt(result, (Date.now() - attemptStart) / 1000));
        if (providerError ? errorRetries >= ERROR_RETRY_DELAYS.length : noCallRetries >= limit) {
            logSummary(`${label}: ${reason} (${request.source})${details}; gave up after ${noCallRetries} resend(s) for no call and ${errorRetries} for connection errors, passed on as it is`);
            const outcome = Object.freeze({ attempts: attempt + 1, last: history.at(-1), history: Object.freeze(history.slice()) });
            if (result.pass) {
                const passed = result.pass();
                passed.toolDeliveryOutcome = outcome;
                return passed;
            }
            throw Object.assign(result.error, { toolDeliveryOutcome: outcome });
        }
        result.discard?.();
        outer?.removeEventListener('abort', onAbort);
        controller.abort();
        if (providerError) {
            const wait = ERROR_RETRY_DELAYS[errorRetries++];
            history[history.length - 1] = Object.freeze({ ...history.at(-1), waitSeconds: wait / 1000 });
            logSummary(`${label}: ${reason} (${request.source})${details}; sending again in ${wait / 1000}s (connection error ${errorRetries}/${ERROR_RETRY_DELAYS.length})`);
            globalThis.toastr?.info?.(getUiText().errorRetryToast(wait / 1000, errorRetries, ERROR_RETRY_DELAYS.length));
            await abortableDelay(wait, outer);
        } else {
            noCallRetries++;
            logSummary(`${label}: ${reason} (${request.source})${details}; sending again (${noCallRetries}/${limit})`);
            globalThis.toastr?.info?.(getUiText().retryToast(noCallRetries, limit));
        }
    }
}

function installFetchRetry() {
    const originalFetch = globalThis.fetch;
    if (typeof originalFetch !== 'function') {
        warn('fetch is not available; verify & retry is off');
        return;
    }
    if (originalFetch.__toolDeliveryRetry) {
        return;
    }
    const wrapped = function (input, init) {
        let request = null;
        try {
            request = getRetryRequest(input, init);
        } catch (error) {
            logError('retry check failed; request sent as it is', error);
        }
        return request
            ? fetchWithRetry(originalFetch, input, init, request)
            : originalFetch.call(globalThis, input, init);
    };
    wrapped.__toolDeliveryRetry = true;
    globalThis.fetch = wrapped;
}

const UI_TEXT = {
    en: {
        enabled: 'Enable Tool Delivery',
        forceMode: 'Forced call mode',
        forceFunction: 'Force write_reply',
        forceRequired: 'Force any tool',
        forceAuto: 'Auto (no forcing)',
        salvage: 'Salvage cut-off replies',
        streamPreview: 'Show the reply while streaming',
        retry: 'Resend when no call comes back (verify & retry)',
        retryMax: 'Max resends',
        retryToast: (n, max) => `No write_reply call came back. Sending again (${n}/${max})`,
        errorRetryToast: (sec, n, max) => `The connection returned an error. Sending again in ${sec}s (${n}/${max})`,
        debug: 'Debug logging (never logs message bodies)',
        note: 'Requires function calling enabled and Prompt Post-Processing set to None. With Gemini, keep streaming on: a failed (malformed) call can only be salvaged while streaming.',
        logTitle: 'Debug log (newest at the bottom). No message text and no preset values are recorded.',
        logFilterAll: 'Everything',
        logFilterImportant: 'Summaries and problems only',
        logCopy: 'Copy',
        logClear: 'Clear',
        logCopied: 'Debug log copied',
    },
    ja: {
        enabled: 'Tool Deliveryを有効にする',
        forceMode: '呼び出しの強制',
        forceFunction: 'write_replyを強制',
        forceRequired: 'いずれかのtoolを強制',
        forceAuto: '自動（強制しない）',
        salvage: '途中で切れた返答を救済する',
        streamPreview: 'ストリーミング中に本文を表示する',
        retry: '呼び出しが返らなければ送り直す（確認・やり直し）',
        retryMax: '送り直す上限回数',
        retryToast: (n, max) => `write_replyの呼び出しが返らなかったため、送り直しています（${n}/${max}）`,
        errorRetryToast: (sec, n, max) => `接続先がエラーを返したため、${sec}秒後に送り直します（${n}/${max}）`,
        debug: 'デバッグログ（本文は記録しません）',
        note: 'Function callingを有効にし、Prompt Post-ProcessingをNoneにしてください。Geminiではストリーミングを有効にしてください。失敗した（不正な形式の）呼び出しから救済できるのはストリーミング時だけです。',
        logTitle: 'デバッグログ（下が新しい）。本文とプリセットの値は記録しません。',
        logFilterAll: 'すべて表示',
        logFilterImportant: '要約と問題だけ表示',
        logCopy: 'コピー',
        logClear: 'クリア',
        logCopied: 'デバッグログをコピーしました',
    },
};

function getUiText() {
    const locale = String(getCtx().getCurrentLocale?.() ?? '').toLowerCase();
    return locale.startsWith('ja') ? UI_TEXT.ja : UI_TEXT.en;
}

function addSettingsUi() {
    const settings = getSettings();
    const text = getUiText();
    const checkbox = (key, label) => `
                <label class="checkbox_label" for="tool_delivery_${key}">
                    <input type="checkbox" id="tool_delivery_${key}" ${settings[key] ? 'checked' : ''}>
                    <span>${label}</span>
                </label>`;
    const html = `
    <div class="tool-delivery-settings">
        <div class="inline-drawer">
            <div class="inline-drawer-toggle inline-drawer-header">
                <b>Tool Delivery</b>
                <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
            </div>
            <div class="inline-drawer-content">${checkbox('enabled', text.enabled)}
                <label for="tool_delivery_force_mode">${text.forceMode}</label>
                <select id="tool_delivery_force_mode" class="text_pole">
                    <option value="function" ${settings.forceMode === 'function' ? 'selected' : ''}>${text.forceFunction}</option>
                    <option value="required" ${settings.forceMode === 'required' ? 'selected' : ''}>${text.forceRequired}</option>
                    <option value="auto" ${settings.forceMode === 'auto' ? 'selected' : ''}>${text.forceAuto}</option>
                </select>${checkbox('salvage', text.salvage)}${checkbox('streamPreview', text.streamPreview)}${checkbox('retry', text.retry)}
                <label for="tool_delivery_retry_max">${text.retryMax}</label>
                <input type="number" id="tool_delivery_retry_max" class="text_pole" min="1" max="10" step="1" value="${getRetryLimit()}">${checkbox('debug', text.debug)}
                <div id="tool_delivery_log_panel" class="tool-delivery-log-panel"${settings.debug || logEntries.length ? '' : ' style="display: none;"'}>
                    <small>${text.logTitle}</small>
                    <select id="tool_delivery_log_filter" class="text_pole">
                        <option value="all">${text.logFilterAll}</option>
                        <option value="important">${text.logFilterImportant}</option>
                    </select>
                    <textarea id="tool_delivery_log" class="text_pole tool-delivery-log" rows="10" readonly spellcheck="false"></textarea>
                    <div class="tool-delivery-log-buttons">
                        <div id="tool_delivery_log_copy" class="menu_button">${text.logCopy}</div>
                        <div id="tool_delivery_log_clear" class="menu_button">${text.logClear}</div>
                    </div>
                </div>
                <div class="tool-delivery-note">${text.note}</div>
            </div>
        </div>
    </div>`;
    $('#extensions_settings2').append(html);

    for (const key of ['enabled', 'salvage', 'streamPreview', 'retry', 'debug']) {
        $(`#tool_delivery_${key}`).on('change', function () {
            settings[key] = !!$(this).prop('checked');
            getCtx().saveSettingsDebounced();
            if (key === 'debug') {
                $('#tool_delivery_log_panel').toggle(settings.debug || logEntries.length > 0);
                if (settings.debug) {
                    for (const line of getEnvironmentLines()) {
                        log(line);
                    }
                }
            }
        });
    }
    $('#tool_delivery_log_copy').on('click', () => { copyLog(); });
    $('#tool_delivery_log_clear').on('click', clearLog);
    $('#tool_delivery_log_filter').on('change', function () {
        logFilter = String($(this).val());
        renderLogBox();
    });
    renderLogBox();
    $('#tool_delivery_force_mode').on('change', function () {
        settings.forceMode = String($(this).val());
        getCtx().saveSettingsDebounced();
    });
    $('#tool_delivery_retry_max').on('change', function () {
        settings.retryMax = Number($(this).val());
        settings.retryMax = getRetryLimit();
        $(this).val(settings.retryMax);
        getCtx().saveSettingsDebounced();
    });
}

jQuery(async () => {
    const ctx = getCtx();
    fillMissingSettings();
    addSettingsUi();
    await loadStModules();
    registerDeliveryTool();
    installToolManagerOverrides();
    installRequestServiceOverride();
    installFetchRetry();
    exposePublicApi();

    const eventTypes = ctx.eventTypes ?? {};
    if (eventTypes.GENERATION_STARTED) {
        ctx.eventSource.on(eventTypes.GENERATION_STARTED, onGenerationStarted);
    }
    if (eventTypes.CHAT_COMPLETION_SETTINGS_READY) {
        ctx.eventSource.on(eventTypes.CHAT_COMPLETION_SETTINGS_READY, applyToolChoice);
    }
    if (eventTypes.MESSAGE_RECEIVED) {
        // Run before other listeners, so that extensions reacting to the
        // reply (translation, TTS, ...) see the delivered text, not the empty
        // text SillyTavern finalized the message with.
        if (typeof ctx.eventSource.makeFirst === 'function') {
            ctx.eventSource.makeFirst(eventTypes.MESSAGE_RECEIVED, onMessageReceived);
        } else {
            ctx.eventSource.on(eventTypes.MESSAGE_RECEIVED, onMessageReceived);
        }
    }
    if (eventTypes.GENERATION_ENDED) {
        ctx.eventSource.on(eventTypes.GENERATION_ENDED, onGenerationEnded);
    }
    if (eventTypes.GENERATION_STOPPED) {
        ctx.eventSource.on(eventTypes.GENERATION_STOPPED, onGenerationStopped);
    }
    if (eventTypes.CHAT_CHANGED) {
        // A capture from the previous chat must never be written into, or
        // added to, the chat that is opened now.
        ctx.eventSource.on(eventTypes.CHAT_CHANGED, () => {
            flushSummary();
            stopPreview();
            resetDelivery();
            log('chat changed: state reset');
        });
    }
    for (const line of getEnvironmentLines()) {
        log(line);
    }
});
