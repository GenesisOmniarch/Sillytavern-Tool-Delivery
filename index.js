// Tool Delivery (Anti-Truncation) for SillyTavern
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
    // Captured sources of our call: live streaming call objects (their
    // arguments keep growing while the stream runs) or raw argument values.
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

// Best-effort extraction of the `text` value from a possibly truncated
// JSON arguments string. Returns null when nothing usable is found.
function salvageText(rawArgs) {
    if (typeof rawArgs !== 'string') {
        return null;
    }
    try {
        const parsed = JSON.parse(rawArgs);
        if (typeof parsed?.text === 'string') {
            return parsed.text;
        }
    } catch {
        // fall through to partial extraction
    }
    const match = rawArgs.match(/"text"\s*:\s*"((?:\\.|[^"\\])*)"?/s);
    if (!match) {
        return null;
    }
    try {
        return JSON.parse(`"${match[1]}"`);
    } catch {
        return match[1]
            .replace(/\\n/g, '\n')
            .replace(/\\t/g, '\t')
            .replace(/\\"/g, '"')
            .replace(/\\\\/g, '\\');
    }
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

// Raw arguments of a captured source, as a string.
function getRawArgs(source) {
    const raw = source?.function?.arguments ?? source?.arguments ?? source;
    if (typeof raw === 'string') {
        return raw;
    }
    if (raw && typeof raw === 'object') {
        return JSON.stringify(raw);
    }
    return '';
}

function addSource(source) {
    if (!delivery.sources.includes(source)) {
        delivery.sources.push(source);
    }
}

// Captured reply text, or null when nothing usable was captured.
function getCapturedText() {
    const parts = [];
    for (const source of delivery.sources) {
        const text = salvageText(getRawArgs(source));
        if (typeof text === 'string' && text.length > 0) {
            parts.push(text);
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
                addSource(part.functionCall.args ?? '');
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
                addSource(block.input ?? '');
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
            if (getSettings().enabled) {
                try {
                    if (captureFromResponseData(data)) {
                        // Non-streaming: saveReply has already created the
                        // reply message and MESSAGE_RECEIVED recorded it.
                        tryDeliver().catch(error => log('delivery failed', error));
                    }
                } catch (error) {
                    log('hasToolCalls capture failed, passing through', error);
                }
            }
            return vanillaHasToolCalls.call(self, data, ...rest);
        };
        override.__toolDelivery = true;
        toolManager.hasToolCalls = override;
        log('hasToolCalls override installed');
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
            addSource(args ?? '');
            await tryDeliver({ allowNew: true });
            return '';
        },
        formatMessage: () => '',
        shouldRegister: () => getSettings().enabled,
        stealth: true,
    });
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
    if (settings.forceMode === 'function') {
        target.tool_choice = { type: 'function', function: { name: settings.toolName } };
    } else if (settings.forceMode === 'required') {
        target.tool_choice = 'required';
    }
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
                <b>Tool Delivery (Anti-Truncation)</b>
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
        ctx.eventSource.on(eventTypes.MESSAGE_RECEIVED, onMessageReceived);
    }
    if (eventTypes.GENERATION_ENDED) {
        ctx.eventSource.on(eventTypes.GENERATION_ENDED, onGenerationEnded);
    }
    log('initialized');
});
