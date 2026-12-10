// Minimal simulation of the SillyTavern 1.19.1 pieces this extension
// touches: ToolManager (stream delta accumulation, tool call detection,
// stealth invocation), the event source, saveReply / deleteLastMessage and
// the order in which Generate() emits events for streaming and
// non-streaming Chat Completion replies.
//
// This is an independent re-implementation written for testing, modelled on
// the behavior of public/script.js and public/scripts/tool-calling.js in
// SillyTavern 1.19.1. It is not SillyTavern code.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const EVENTS = {
    GENERATION_STARTED: 'generation_started',
    GENERATION_ENDED: 'generation_ended',
    MESSAGE_RECEIVED: 'message_received',
    CHAT_COMPLETION_SETTINGS_READY: 'chat_completion_settings_ready',
    CHAT_CHANGED: 'chat_id_changed',
};

export const STREAM_ERROR = Symbol('stream error');

function createEventSource() {
    const listeners = new Map();
    return {
        on(event, fn) {
            if (!listeners.has(event)) listeners.set(event, []);
            listeners.get(event).push(fn);
        },
        // Like SillyTavern's EventEmitter.makeFirst.
        makeFirst(event, fn) {
            if (!listeners.has(event)) listeners.set(event, []);
            const list = listeners.get(event);
            const idx = list.indexOf(fn);
            if (idx > -1) list.splice(idx, 1);
            list.unshift(fn);
        },
        // Like SillyTavern: listeners run in order, each one awaited.
        async emit(event, ...args) {
            for (const fn of listeners.get(event) ?? []) {
                await fn(...args);
            }
        },
    };
}

function createToolManager() {
    const tools = new Map();

    function applyDelta(target, delta) {
        for (const key of Object.keys(delta)) {
            const value = delta[key];
            if (value === null || value === undefined) {
                if (!target[key]) target[key] = value;
            } else if (typeof value === 'string') {
                if (key === 'id' || key === 'name' || key === 'type') {
                    if (!target[key]) target[key] = value;
                } else if (typeof target[key] === 'string') {
                    target[key] += value; // arguments are concatenated
                } else {
                    target[key] = value;
                }
            } else if (typeof value === 'object' && !Array.isArray(value)) {
                if (typeof target[key] !== 'object' || target[key] === null) target[key] = {};
                applyDelta(target[key], value);
            } else {
                target[key] = value;
            }
        }
    }

    function getToolCallsFromData(data) {
        // Streaming: array of per-choice arrays, choice 0 only.
        if (Array.isArray(data) && data.length > 0 && Array.isArray(data[0])) {
            return data[0].filter(Boolean);
        }
        if (Array.isArray(data?.choices)) {
            const choice = data.choices.find(c => c.index === 0);
            if (choice && typeof choice.message === 'object' && Array.isArray(choice.message.tool_calls)) {
                return choice.message.tool_calls;
            }
        }
        return undefined;
    }

    class ToolManager {
        static registerFunctionTool(def) {
            tools.set(def.name, def);
        }

        static isToolCallingSupported() {
            return true;
        }

        static getRequestTools() {
            return [...tools.values()]
                .filter(t => (typeof t.shouldRegister === 'function' ? t.shouldRegister() : true))
                .map(t => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.parameters } }));
        }

        // Mutates toolCalls in place, returns void (as in 1.19.1).
        static parseToolCalls(toolCalls, parsed) {
            if (!this.isToolCallingSupported()) return;
            for (const choice of parsed?.choices ?? []) {
                const deltas = choice?.delta?.tool_calls;
                if (typeof choice.index !== 'number' || !Array.isArray(deltas)) continue;
                if (!Array.isArray(toolCalls[choice.index])) toolCalls[choice.index] = [];
                for (const delta of deltas) {
                    const index = delta?.index >= 0 ? delta.index : deltas.indexOf(delta);
                    if (toolCalls[choice.index][index] === undefined) toolCalls[choice.index][index] = {};
                    applyDelta(toolCalls[choice.index][index], delta);
                }
            }
        }

        static hasToolCalls(data) {
            const calls = getToolCallsFromData(data);
            return Array.isArray(calls) && calls.length > 0;
        }

        static async invokeFunctionTools(data) {
            const result = { invocations: [], errors: [], stealthCalls: [] };
            const calls = getToolCallsFromData(data);
            if (!Array.isArray(calls)) return result;
            for (const call of calls) {
                if (!call?.function) continue;
                const name = call.function.name;
                const tool = tools.get(name);
                const stealth = !!tool?.stealth;
                let toolResult;
                try {
                    if (!tool) throw new Error(`No tool with the name "${name}" has been registered.`);
                    const raw = call.function.arguments;
                    const params = raw === '' ? {} : typeof raw === 'string' ? JSON.parse(raw) : raw;
                    toolResult = await tool.action(params);
                } catch (error) {
                    result.errors.push(error);
                    if (stealth) result.stealthCalls.push(name);
                    else result.invocations.push({ name, error: true });
                    continue;
                }
                if (stealth) {
                    result.stealthCalls.push(name);
                    continue;
                }
                result.invocations.push({ name, result: toolResult });
            }
            return result;
        }
    }

    return ToolManager;
}

// Creates a fresh SillyTavern instance with the extension loaded.
// `request` adds fields to every Chat Completion request, e.g.
// { chat_completion_source: 'claude', model: 'claude-...' }.
// `beforeLoad(eventSource, EVENTS)` runs before the extension is loaded, to
// register listeners the way earlier-loaded extensions would.
export async function createSillyTavern({ exposeToolManager = true, settings = {}, request = {}, beforeLoad = null } = {}) {
    const eventSource = createEventSource();
    if (beforeLoad) beforeLoad(eventSource, EVENTS);
    const ToolManager = createToolManager();
    const chat = [];
    const extensionSettings = {};
    const stats = { saves: 0, deletes: 0, toolLoopRegenerations: 0, toolErrors: 0, renders: 0 };
    let stopButtonVisible = false;
    let lastRequest = null;

    function syncSwipe(message) {
        if (typeof message.swipe_id === 'number' && Array.isArray(message.swipes)) {
            message.swipes[message.swipe_id] = message.mes;
        }
    }

    async function saveReply({ type, getMessage }) {
        const last = chat[chat.length - 1];
        if (chat.length && (last.swipe_id === undefined || last.is_user)) {
            type = 'normal';
        }
        if (type === 'swipe') {
            last.mes = getMessage;
            await eventSource.emit(EVENTS.MESSAGE_RECEIVED, chat.length - 1, type);
        } else {
            chat.push({ name: 'Char', is_user: false, is_system: false, mes: getMessage, extra: {} });
            await eventSource.emit(EVENTS.MESSAGE_RECEIVED, chat.length - 1, type);
        }
        const item = chat[chat.length - 1];
        if (item.swipe_id === undefined) {
            item.swipe_id = 0;
            item.swipes = [item.mes];
        } else {
            item.swipes[item.swipe_id] = item.mes;
        }
        return { type, getMessage };
    }

    function deleteLastMessage() {
        chat.length = chat.length - 1;
        stats.deletes++;
    }

    function hideStopButton() {
        if (stopButtonVisible) {
            stopButtonVisible = false;
            // Not awaited in SillyTavern.
            eventSource.emit(EVENTS.GENERATION_ENDED, chat.length);
        }
    }

    const ctx = {
        chat,
        eventSource,
        eventTypes: EVENTS,
        extensionSettings,
        ToolManager: exposeToolManager ? ToolManager : undefined,
        registerFunctionTool: def => ToolManager.registerFunctionTool(def),
        updateMessageBlock: () => { stats.renders++; },
        saveReply,
        saveChat: async () => { stats.saves++; },
        saveSettingsDebounced: () => {},
    };

    // Load index.js the way SillyTavern would (globals + jQuery ready).
    const here = path.dirname(fileURLToPath(import.meta.url));
    const indexPath = process.env.TOOL_DELIVERY_INDEX ?? path.join(here, '..', 'index.js');
    const code = fs.readFileSync(indexPath, 'utf8');
    const readyCallbacks = [];
    const jqStub = () => ({ append() {}, on() {}, prop() {}, val() {} });
    const factory = new Function('SillyTavern', 'jQuery', '$', `${code}\nreturn { salvageText, parseDeliveryArgs: typeof parseDeliveryArgs === 'function' ? parseDeliveryArgs : undefined };`);
    const internals = factory({ getContext: () => ctx }, fn => readyCallbacks.push(fn), jqStub);
    Object.assign(extensionSettings.tool_delivery ?? {}, settings);
    for (const fn of readyCallbacks) await fn();
    Object.assign(extensionSettings.tool_delivery, settings);

    async function startRequest(type) {
        await eventSource.emit(EVENTS.GENERATION_STARTED, type, {}, false);
        stopButtonVisible = true;
        const tools = ['quiet', 'impersonate', 'continue'].includes(type) ? [] : ToolManager.getRequestTools();
        const generateData = { chat_completion_source: 'openai', model: 'gpt-test', ...request, messages: [] };
        if (tools.length) {
            generateData.tools = tools;
            generateData.tool_choice = 'auto';
        }
        await eventSource.emit(EVENTS.CHAT_COMPLETION_SETTINGS_READY, generateData);
        lastRequest = generateData;
    }

    async function runToolStage(data, shouldDelete, finalizeFn) {
        const hasToolCalls = ToolManager.hasToolCalls(data);
        if (hasToolCalls && shouldDelete) deleteLastMessage();
        if (hasToolCalls && !shouldDelete && finalizeFn) await finalizeFn();
        const invocation = await ToolManager.invokeFunctionTools(data);
        const shouldStop = (!invocation.invocations.length && shouldDelete) || invocation.stealthCalls.length;
        if (!hasToolCalls) return false;
        stats.toolErrors += invocation.errors.length;
        if (!shouldStop) stats.toolLoopRegenerations++;
        hideStopButton(); // unblockGeneration
        return true;
    }

    // Streaming Chat Completion generation. `chunks` are parsed SSE objects;
    // STREAM_ERROR makes the reader throw (connection cut).
    async function generateStreaming(type, chunks) {
        await startRequest(type);
        // onStartStreaming -> saveReply(fromStreaming) with '...'
        if (type === 'swipe') {
            const last = chat[chat.length - 1];
            last.swipes.push('...');
            last.swipe_id = last.swipes.length - 1;
            last.mes = '...';
        } else {
            chat.push({ name: 'Char', is_user: false, is_system: false, mes: '...', extra: {}, swipe_id: 0, swipes: ['...'] });
        }
        const messageId = chat.length - 1;
        const toolCalls = [];
        let text = '';
        for (const chunk of chunks) {
            if (chunk === STREAM_ERROR) {
                // onErrorStreaming
                hideStopButton();
                if (!['swipe', 'impersonate', 'continue'].includes(type)) {
                    eventSource.emit(EVENTS.MESSAGE_RECEIVED, messageId, type);
                }
                await new Promise(r => setTimeout(r, 0));
                return;
            }
            text += chunk?.choices?.[0]?.delta?.content ?? '';
            ToolManager.parseToolCalls(toolCalls, chunk);
            chat[messageId].mes = text; // onProgressStreaming
        }

        const finalize = async ({ unlockUI }) => {
            const message = chat[messageId];
            message.mes = text;
            syncSwipe(message);
            if (unlockUI) hideStopButton();
            await eventSource.emit(EVENTS.MESSAGE_RECEIVED, messageId, type);
        };

        if (toolCalls.length) {
            const last = chat[chat.length - 1];
            const shouldDelete = type !== 'swipe' && ['', '...'].includes(last?.mes) && ['', '...'].includes(text);
            const stopped = await runToolStage(toolCalls, shouldDelete, () => finalize({ unlockUI: false }));
            if (stopped) return;
        }
        await finalize({ unlockUI: true });
        stats.saves++;
    }

    // Non-streaming Chat Completion generation with a full response object.
    async function generateNonStreaming(type, data) {
        await startRequest(type);
        if (type === 'swipe') {
            const last = chat[chat.length - 1];
            last.swipes.push('');
            last.swipe_id = last.swipes.length - 1;
        }
        const getMessage = data?.choices?.[0]?.message?.content ?? '';
        const saved = await saveReply({ type, getMessage });
        const shouldDelete = saved.type !== 'swipe' && ['', '...'].includes(getMessage);
        const stopped = await runToolStage(data, shouldDelete, null);
        if (stopped) return;
        stats.saves++;
        hideStopButton();
    }

    function addUserMessage(mes) {
        chat.push({ name: 'User', is_user: true, is_system: false, mes, extra: {} });
    }

    function addCharMessage(mes) {
        chat.push({ name: 'Char', is_user: false, is_system: false, mes, extra: {}, swipe_id: 0, swipes: [mes] });
    }

    return {
        chat,
        stats,
        internals,
        eventSource,
        registerTool: def => ToolManager.registerFunctionTool(def),
        changeChat: () => eventSource.emit(EVENTS.CHAT_CHANGED, 'other-chat'),
        get lastRequest() { return lastRequest; },
        addUserMessage,
        addCharMessage,
        generateStreaming,
        generateNonStreaming,
        settle: () => new Promise(r => setTimeout(r, 0)),
    };
}

// --- Response builders -------------------------------------------------

export function toolArgs(text) {
    return JSON.stringify({ text });
}

// Splits a string into pieces of the given size.
export function pieces(str, size) {
    const out = [];
    for (let i = 0; i < str.length; i += size) out.push(str.slice(i, i + size));
    return out;
}

// OpenAI-style streaming chunks delivering `args` through write_reply in
// incremental fragments (name only in the first chunk).
export function toolCallStream(args, { name = 'write_reply', size = 7 } = {}) {
    const chunks = [];
    pieces(args, size).forEach((part, i) => {
        const call = { index: 0, function: { arguments: part } };
        if (i === 0) {
            call.id = 'call_1';
            call.type = 'function';
            call.function.name = name;
        }
        chunks.push({ choices: [{ index: 0, delta: { tool_calls: [call] } }] });
    });
    chunks.push({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] });
    return chunks;
}

export function contentStream(text, size = 5) {
    const chunks = pieces(text, size).map(part => ({ choices: [{ index: 0, delta: { content: part } }] }));
    chunks.push({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] });
    return chunks;
}

export function toolCallResponse(args, name = 'write_reply') {
    return {
        choices: [{
            index: 0,
            finish_reason: 'tool_calls',
            message: {
                role: 'assistant',
                content: null,
                tool_calls: [{ id: 'call_1', type: 'function', function: { name, arguments: args } }],
            },
        }],
    };
}

export function contentResponse(text) {
    return { choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: text } }] };
}

// Streaming chunks with write_reply (index 0) and another tool (index 1)
// in the same reply.
export function mixedToolCallStream(args, { otherName = 'roll_dice', otherArgs = '{}' } = {}) {
    const chunks = toolCallStream(args).slice(0, -1);
    chunks.push({ choices: [{ index: 0, delta: { tool_calls: [
        { index: 1, id: 'call_2', type: 'function', function: { name: otherName, arguments: otherArgs } },
    ] } }] });
    chunks.push({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] });
    return chunks;
}

export function mixedToolCallResponse(args, { otherName = 'roll_dice', otherArgs = '{}' } = {}) {
    const data = toolCallResponse(args);
    data.choices[0].message.tool_calls.push({ id: 'call_2', type: 'function', function: { name: otherName, arguments: otherArgs } });
    return data;
}
