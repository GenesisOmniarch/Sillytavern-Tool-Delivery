// Tool Delivery (Anti-Truncation) for SillyTavern
// The model writes its whole reply into the `text` argument of the
// `write_reply` function call. This extension captures that argument and
// puts it back into the chat as ordinary message text, so history never
// contains a function call. If the model answers in plain text instead,
// the reply passes through untouched (fallback).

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

let pendingText = null; // captured reply text for the current generation
let vanillaParseToolCalls = null;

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

function captureFromToolCalls(toolCalls) {
    const settings = getSettings();
    if (!Array.isArray(toolCalls)) {
        return toolCalls;
    }
    const remaining = [];
    for (const call of toolCalls) {
        const name = call?.function?.name ?? call?.name;
        if (name === settings.toolName) {
            const rawArgs = call?.function?.arguments ?? call?.arguments ?? '';
            const text = salvageText(typeof rawArgs === 'string' ? rawArgs : JSON.stringify(rawArgs));
            if (typeof text === 'string' && text.length > 0) {
                pendingText = text;
                log('captured reply text, length', text.length);
            } else {
                log('tool call seen but no usable text argument');
            }
            // Drop our delivery call so SillyTavern does not run the
            // tool-result regeneration loop for it.
            continue;
        }
        remaining.push(call);
    }
    return remaining;
}

function installParseToolCallsOverride() {
    const ctx = getCtx();
    const toolManager = ctx.ToolManager ?? SillyTavern.ToolManager;
    if (!toolManager || typeof toolManager.parseToolCalls !== 'function') {
        log('ToolManager.parseToolCalls not available; relying on tool action capture');
        return;
    }
    if (vanillaParseToolCalls) {
        return;
    }
    vanillaParseToolCalls = toolManager.parseToolCalls.bind(toolManager);
    toolManager.parseToolCalls = function (...args) {
        const result = vanillaParseToolCalls(...args);
        if (!getSettings().enabled) {
            return result;
        }
        try {
            if (Array.isArray(result)) {
                return captureFromToolCalls(result);
            }
            if (result && Array.isArray(result.tool_calls)) {
                result.tool_calls = captureFromToolCalls(result.tool_calls);
            }
        } catch (error) {
            log('parseToolCalls override failed, passing through', error);
        }
        return result;
    };
    log('parseToolCalls override installed');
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
        action: async ({ text }) => {
            // Fallback capture path when the parseToolCalls override is
            // unavailable. Returning an empty string keeps the follow-up
            // generation as short as possible; the captured text is
            // written into the message on MESSAGE_RECEIVED.
            if (typeof text === 'string' && text.length > 0) {
                pendingText = text;
                log('captured reply text via tool action, length', text.length);
            }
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
    if (settings.forceMode === 'function') {
        target.tool_choice = { type: 'function', function: { name: settings.toolName } };
    } else if (settings.forceMode === 'required') {
        target.tool_choice = 'required';
    }
    log('tool_choice set to', target.tool_choice);
}

function applyPendingText(messageId) {
    if (pendingText === null) {
        return;
    }
    const ctx = getCtx();
    const message = ctx.chat?.[messageId];
    if (!message) {
        return;
    }
    const text = pendingText;
    pendingText = null;
    message.mes = text;
    if (typeof ctx.updateMessageBlock === 'function') {
        ctx.updateMessageBlock(messageId, message);
    }
    if (typeof ctx.saveChatDebounced === 'function') {
        ctx.saveChatDebounced();
    } else if (typeof ctx.saveChat === 'function') {
        ctx.saveChat();
    }
    log('message text replaced for id', messageId);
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
    installParseToolCallsOverride();

    const eventTypes = ctx.eventTypes ?? {};
    if (eventTypes.GENERATION_STARTED) {
        ctx.eventSource.on(eventTypes.GENERATION_STARTED, () => {
            pendingText = null;
        });
    }
    if (eventTypes.CHAT_COMPLETION_SETTINGS_READY) {
        ctx.eventSource.on(eventTypes.CHAT_COMPLETION_SETTINGS_READY, applyToolChoice);
    }
    if (eventTypes.MESSAGE_RECEIVED) {
        ctx.eventSource.on(eventTypes.MESSAGE_RECEIVED, applyPendingText);
    }
    if (eventTypes.GENERATION_ENDED) {
        ctx.eventSource.on(eventTypes.GENERATION_ENDED, () => {
            // Safety net: if MESSAGE_RECEIVED fired before capture on
            // some versions, apply to the last message here.
            if (pendingText !== null && Array.isArray(ctx.chat) && ctx.chat.length > 0) {
                applyPendingText(ctx.chat.length - 1);
            }
        });
    }
    log('initialized');
});
