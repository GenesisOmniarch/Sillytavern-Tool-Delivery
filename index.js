// Sillytavern-tool-delivery-extension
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

const EXTENSION_NAME = 'tool_delivery';

const defaultSettings = {
    enabled: true,
    toolName: 'write_reply',
    // 'function' = force the named function, 'required' = force any tool,
    // 'auto' = let the model decide (no forcing).
    forceMode: 'function',
    salvage: true,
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

function log(...args) {
    if (getSettings().debug) {
        console.log('[ToolDelivery]', ...args);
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

// Captured reply text, or null when nothing usable was captured.
function getCapturedText() {
    const parts = [];
    const allowSalvage = getSettings().salvage !== false;
    for (const source of delivery.sources) {
        const result = parseDeliveryArgs(getRawArgs(source), { allowSalvage });
        if (result && result.text.length > 0) {
            if (!result.complete) {
                log('arguments were truncated; salvaged length', result.text.length);
            }
            parts.push(result.text);
        }
    }
    if (delivery.sources.length > 1) {
        log('multiple delivery calls captured:', delivery.sources.length);
    }
    return parts.length > 0 ? parts.join('\n\n') : null;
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
    const text = getCapturedText();
    if (text === null) {
        log('delivery call seen but no usable text argument');
        return false;
    }
    const chat = getCtx().chat;
    const message = delivery.targetId === null ? undefined : chat?.[delivery.targetId];
    const targetIsLive = !!message && message === delivery.targetRef;

    if (targetIsLive && !message.is_user && !message.is_system) {
        delivery.applied = true;
        writeIntoMessage(delivery.targetId, message, text);
        await saveChat();
        return true;
    }
    if (targetIsLive || allowNew) {
        // Either the target is a user/system message (guard) or no
        // target can be expected any more.
        delivery.applied = true;
        log(targetIsLive ? 'target is not a character message; adding a new one' : 'no live target; adding a new message');
        await appendNewMessage(text);
        await saveChat();
        return true;
    }
    return false;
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

// Strips our call from non-streaming response data and captures its raw
// arguments. Returns true when something was captured.
function captureFromResponseData(data) {
    let captured = false;

    // OpenAI-compatible: choices[index 0].message.tool_calls
    if (Array.isArray(data?.choices)) {
        const choice = data.choices.find(c => c?.index === 0) ?? data.choices[0];
        const toolCalls = choice?.message?.tool_calls;
        if (Array.isArray(toolCalls)) {
            const remaining = [];
            for (const call of toolCalls) {
                if (isDeliveryCall(call)) {
                    addSource(call);
                    captured = true;
                } else {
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
                addSource({ raw: part.functionCall.args ?? '' });
                captured = true;
                return false;
            }
            return true;
        });
    }

    // Claude: content[] of type tool_use
    if (Array.isArray(data?.content)) {
        data.content = data.content.filter((block) => {
            if (block?.type === 'tool_use' && isDeliveryCall(block)) {
                addSource({ raw: block.input ?? '' });
                captured = true;
                return false;
            }
            return true;
        });
    }

    return captured;
}

function installToolManagerOverrides() {
    const ctx = getCtx();
    const toolManager = ctx.ToolManager ?? SillyTavern.ToolManager;
    if (!toolManager) {
        log('ToolManager not available; relying on tool action capture');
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
                log('parseToolCalls sync failed, passing through', error);
                toolCalls.length = 0;
                shadow.forEach((calls, index) => { toolCalls[index] = calls; });
            }
            return result;
        };
        override.__toolDelivery = true;
        toolManager.parseToolCalls = override;
        log('parseToolCalls override installed');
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
                    log('hasToolCalls capture failed, passing through', error);
                }
            }
            const otherCalls = vanillaHasToolCalls.call(self, data, ...rest);
            if (captured && !otherCalls) {
                // Non-streaming: saveReply has already created the reply
                // message and MESSAGE_RECEIVED recorded it.
                tryDeliver().catch(error => log('delivery failed', error));
            } else if (captured) {
                // Other tools were called too. SillyTavern may now delete the
                // reply message (it still holds the empty text), so writing
                // here could be lost. Deliver after the tools ran instead.
                log('other tool calls in the same reply; delivery deferred');
            }
            return otherCalls;
        };
        override.__toolDelivery = true;
        toolManager.hasToolCalls = override;
        log('hasToolCalls override installed');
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
                    log('delivery after tool calls failed', error);
                }
            }
            return result;
        };
        override.__toolDelivery = true;
        toolManager.invokeFunctionTools = override;
        log('invokeFunctionTools override installed');
    }
}

function registerDeliveryTool() {
    const ctx = getCtx();
    const settings = getSettings();
    ctx.registerFunctionTool({
        name: settings.toolName,
        displayName: 'Write Reply',
        description: 'Deliver your complete reply. Put the entire reply text, in full, into the text argument. This is the only channel for your reply.',
        parameters: {
            $schema: 'http://json-schema.org/draft-04/schema#',
            type: 'object',
            properties: {
                text: {
                    type: 'string',
                    description: 'The complete reply text, exactly as it should appear in the chat.',
                },
            },
            required: ['text'],
        },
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
            log('Claude request with extended thinking; not forcing a tool call');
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
    if (!settings.enabled || settings.forceMode === 'auto') {
        return;
    }
    const target = settingsReadyEvent?.settings ?? settingsReadyEvent;
    if (!target || typeof target !== 'object') {
        return;
    }
    // Only force when our tool is actually in the request (quiet,
    // impersonate and continue generations carry no tools).
    const hasOurTool = Array.isArray(target.tools)
        && target.tools.some(tool => tool?.function?.name === settings.toolName);
    if (!hasOurTool) {
        return;
    }
    const toolChoice = resolveToolChoice(settings, target);
    if (toolChoice === null) {
        return;
    }
    target.tool_choice = toolChoice;
    log('tool_choice set to', target.tool_choice);
}

function onGenerationStarted(type, _options, dryRun) {
    // Dry runs (prompt itemization) and background quiet generations must
    // not disturb the state of the generation in progress.
    if (dryRun || type === 'quiet') {
        return;
    }
    resetDelivery();
    if (type === 'swipe') {
        // The swiped message already exists and is the target.
        const chat = getCtx().chat;
        rememberTarget((chat?.length ?? 0) - 1);
    }
}

async function onMessageReceived(messageId) {
    if (!delivery.targetLocked) {
        delivery.targetLocked = true;
        rememberTarget(messageId);
    }
    await tryDeliver();
}

async function onGenerationEnded() {
    // Covers streams that end without MESSAGE_RECEIVED (an errored swipe).
    // Only delivers when a target is already recorded.
    if (delivery.targetId !== null) {
        await tryDeliver();
    }
}

function addSettingsUi() {
    const settings = getSettings();
    const html = `
    <div class="tool-delivery-settings">
        <div class="inline-drawer">
            <div class="inline-drawer-toggle inline-drawer-header">
                <b>Sillytavern-tool-delivery-extension</b>
                <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
            </div>
            <div class="inline-drawer-content">
                <label class="checkbox_label" for="tool_delivery_enabled">
                    <input type="checkbox" id="tool_delivery_enabled" ${settings.enabled ? 'checked' : ''}>
                    <span>Enable tool delivery</span>
                </label>
                <label for="tool_delivery_force_mode">Forced call mode</label>
                <select id="tool_delivery_force_mode" class="text_pole">
                    <option value="function" ${settings.forceMode === 'function' ? 'selected' : ''}>Force write_reply</option>
                    <option value="required" ${settings.forceMode === 'required' ? 'selected' : ''}>Force any tool</option>
                    <option value="auto" ${settings.forceMode === 'auto' ? 'selected' : ''}>Auto (no forcing)</option>
                </select>
                <label class="checkbox_label" for="tool_delivery_debug">
                    <input type="checkbox" id="tool_delivery_debug" ${settings.debug ? 'checked' : ''}>
                    <span>Debug logging (never logs message bodies)</span>
                </label>
                <div class="tool-delivery-note">Requires function calling enabled and Prompt Post-Processing set to None.</div>
            </div>
        </div>
    </div>`;
    $('#extensions_settings2').append(html);

    $('#tool_delivery_enabled').on('change', function () {
        settings.enabled = !!$(this).prop('checked');
        getCtx().saveSettingsDebounced();
    });
    $('#tool_delivery_force_mode').on('change', function () {
        settings.forceMode = String($(this).val());
        getCtx().saveSettingsDebounced();
    });
    $('#tool_delivery_debug').on('change', function () {
        settings.debug = !!$(this).prop('checked');
        getCtx().saveSettingsDebounced();
    });
}

jQuery(async () => {
    const ctx = getCtx();
    getSettings();
    addSettingsUi();
    registerDeliveryTool();
    installToolManagerOverrides();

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
    if (eventTypes.CHAT_CHANGED) {
        // A capture from the previous chat must never be written into, or
        // added to, the chat that is opened now.
        ctx.eventSource.on(eventTypes.CHAT_CHANGED, resetDelivery);
    }
    log('initialized');
});
