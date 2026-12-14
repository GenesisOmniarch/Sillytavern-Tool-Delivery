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
    GENERATION_STOPPED: 'generation_stopped',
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
            if (key === '__proto__' || key === 'constructor') continue;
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
                if (typeof target[key] !== 'object' || target[key] === null || Array.isArray(target[key])) target[key] = {};
                applyDelta(target[key], value);
            } else {
                target[key] = value;
            }
        }
    }

    const INPUT_DELTA_KEY = '__input_json_delta';

    function getToolCallsFromData(data) {
        const isClaudeToolCall = c => Array.isArray(c) ? c.filter(x => x).every(isClaudeToolCall) : c?.input && c?.name && c?.id;
        const isGoogleToolCall = c => Array.isArray(c) ? c.filter(x => x).every(isGoogleToolCall) : c?.name && c?.args;
        const convertClaudeToolCall = c => ({ id: c.id, function: { name: c.name, arguments: c.input } });
        const convertGoogleToolCall = c => ({ id: 'g', function: { name: c.name, arguments: c.args } });
        // Streaming: array of per-choice arrays, choice 0 only.
        if (Array.isArray(data) && data.length > 0 && Array.isArray(data[0])) {
            if (isClaudeToolCall(data[0])) return data[0].filter(x => x).map(convertClaudeToolCall);
            if (isGoogleToolCall(data[0])) return data[0].filter(x => x).map(convertGoogleToolCall);
            return data[0];
        }
        if (Array.isArray(data?.responseContent?.parts)) {
            return data.responseContent.parts.filter(p => p.functionCall).map(p => convertGoogleToolCall(p.functionCall));
        }
        if (Array.isArray(data?.choices)) {
            const choice = data.choices.find(c => c.index === 0);
            if (choice && typeof choice.message === 'object' && Array.isArray(choice.message.tool_calls)) {
                return choice.message.tool_calls;
            }
        }
        if (Array.isArray(data?.content)) {
            return data.content.filter(c => c.type === 'tool_use').map(convertClaudeToolCall);
        }
        if (typeof data?.message?.tool_calls === 'object' && data.message.tool_calls !== null) {
            return Array.isArray(data.message.tool_calls) ? data.message.tool_calls : [data.message.tool_calls];
        }
        return undefined;
    }

    class ToolManager {
        static registerFunctionTool(def) {
            tools.set(def.name, def);
        }

        // Function calling as configured (settings default to the current ones).
        // As in 1.19: function calling on, and a post-processing type that keeps tools.
        static isToolCallingSupported(settings = null) {
            if (!settings) return true;
            return settings.function_calling !== false && ['', 'merge_tools', 'semi_tools', 'strict_tools'].includes(settings.custom_prompt_post_processing ?? '');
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
            // Claude: tool_use block start, input_json_delta, block stop.
            if (typeof parsed?.content_block === 'object' && parsed.content_block?.type === 'tool_use') {
                const index = parsed?.index ?? 0;
                if (!Array.isArray(toolCalls[0])) toolCalls[0] = [];
                if (toolCalls[0][index] === undefined) toolCalls[0][index] = {};
                applyDelta(toolCalls[0][index], parsed.content_block);
            }
            if (typeof parsed?.delta === 'object' && parsed.delta?.type === 'input_json_delta') {
                const target = toolCalls[0]?.[parsed?.index ?? 0];
                if (target) target[INPUT_DELTA_KEY] = (target[INPUT_DELTA_KEY] ?? '') + parsed.delta.partial_json;
            }
            if (parsed?.type === 'content_block_stop') {
                const target = toolCalls[0]?.[parsed?.index ?? 0];
                if (target?.[INPUT_DELTA_KEY]) {
                    try {
                        const input = JSON.parse(target[INPUT_DELTA_KEY]);
                        delete target[INPUT_DELTA_KEY];
                        applyDelta(target, { input });
                    } catch {
                        // left in place, as SillyTavern does
                    }
                }
            }
            // Gemini: each functionCall part becomes a new entry.
            if (Array.isArray(parsed?.candidates)) {
                parsed.candidates.forEach((candidate, choiceIndex) => {
                    for (const part of candidate?.content?.parts ?? []) {
                        if (!part.functionCall) continue;
                        if (!Array.isArray(toolCalls[choiceIndex])) toolCalls[choiceIndex] = [];
                        const target = {};
                        toolCalls[choiceIndex][toolCalls[choiceIndex].length] = target;
                        applyDelta(target, part.functionCall);
                    }
                });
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
// `powerUser` sets SillyTavern's power user settings (auto_swipe, ...).
// `regexScripts` are [find, replace] pairs the simulated cleanUpMessage
// applies, standing in for "AI Output" regex scripts.
// `stModules: false` makes SillyTavern's modules unloadable.
// `chatCompletionSettings` sets SillyTavern's Chat Completion settings
// (function_calling, ...), `exposeService: false` leaves ChatCompletionService
// out of the context.
export async function createSillyTavern({ exposeToolManager = true, exposeService = true, settings = {}, request = {}, beforeLoad = null, powerUser = {}, regexScripts = [], stModules = true, savedSettings = null, chatCompletionSettings = {}, errorRetryDelays = null } = {}) {
    const eventSource = createEventSource();
    if (beforeLoad) beforeLoad(eventSource, EVENTS);
    const ToolManager = createToolManager();
    const chat = [];
    const extensionSettings = {};
    const stats = { saves: 0, deletes: 0, toolLoopRegenerations: 0, toolErrors: 0, renders: 0, cleanUps: 0 };
    const power_user = { auto_swipe: false, auto_swipe_minimum_length: 0, trim_spaces: true, ...powerUser };
    const swipeCalls = [];

    // Simplified cleanUpMessage: regex scripts, then trimming.
    function cleanUpMessage({ getMessage, displayIncompleteSentences = false }) {
        stats.cleanUps++;
        if (!getMessage) return '';
        let text = getMessage;
        for (const [find, replace] of regexScripts) text = text.replace(find, replace);
        if (power_user.trim_spaces) text = text.trim();
        if (!displayIncompleteSentences) text = text.replace(/[^\S\r\n]+$/gm, '');
        return text;
    }

    function generatedTextFiltered(text) {
        text = text.trim();
        return text.length > 0 && !!power_user.auto_swipe_minimum_length && text.length < power_user.auto_swipe_minimum_length;
    }

    async function importModule(modulePath) {
        if (!stModules) throw new Error(`cannot load ${modulePath}`);
        if (modulePath.endsWith('/script.js')) return { cleanUpMessage, CLIENT_VERSION: 'SillyTavern:1.19.0:Cohee#1207' };
        if (modulePath.endsWith('/power-user.js')) return { generatedTextFiltered, power_user };
        if (modulePath.endsWith('/sse-stream.js')) return { default: EventSourceStream };
        if (modulePath.endsWith('/openai.js')) return { getStreamingReply, tryParseStreamingError };
        throw new Error(`unknown module ${modulePath}`);
    }

    // ---- Requests outside of a chat generation (ChatCompletionService) ----
    // The simulated server answers the next request with `serverReply`:
    // a response object (non-streaming) or an array of parsed SSE chunks
    // (streaming; STREAM_ERROR cuts the connection).
    const oai_settings = { function_calling: true, chat_completion_source: 'openai', custom_prompt_post_processing: '', ...chatCompletionSettings };
    let serverReply = null;
    // Replies for the next requests, one each (then serverReply).
    const replyQueue = [];
    const serverRequests = [];
    // Chunks the server streamed, per streamed response.
    const servedChunks = [];

    function sseResponse(chunks) {
        const encoder = new TextEncoder();
        // One chunk per read, so that a cut connection fails after the
        // chunks before it were read (like a real stream).
        let next = 0;
        const served = [];
        servedChunks.push(served);
        const body = new ReadableStream({
            async pull(controller) {
                // { delayMs } waits before the next chunk (a slow stream).
                while (next < chunks.length && typeof chunks[next]?.delayMs === 'number') {
                    await new Promise(r => setTimeout(r, chunks[next++].delayMs));
                }
                if (next >= chunks.length) {
                    controller.enqueue(encoder.encode('data: [DONE]\n\n'));
                    controller.close();
                    return;
                }
                const chunk = chunks[next++];
                if (chunk === STREAM_ERROR) {
                    controller.error(new Error('network error'));
                    return;
                }
                served.push(chunk);
                controller.enqueue(encoder.encode(`data: ${JSON.stringify(chunk)}\n\n`));
            },
        }, { highWaterMark: 0 });
        return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
    }

    async function serverFetch(url, init) {
        const body = JSON.parse(init.body);
        serverRequests.push({ url, body });
        if (init.signal?.aborted) throw new DOMException('aborted', 'AbortError');
        const reply = replyQueue.length ? replyQueue.shift() : serverReply;
        if (reply && reply.httpStatus) {
            return new Response(JSON.stringify(reply.body ?? {}), { status: reply.httpStatus, headers: { 'Content-Type': 'application/json' } });
        }
        if (reply && typeof reply.rawBody === 'string') {
            return new Response(reply.rawBody, { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        if (body.stream) return sseResponse(reply ?? []);
        return new Response(JSON.stringify(reply ?? {}), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }

    // Reads a streamed response into parsed chunks (like SillyTavern's reader).
    async function readChunks(response) {
        const eventStream = new EventSourceStream();
        response.body.pipeThrough(eventStream);
        const reader = eventStream.readable.getReader();
        const chunks = [];
        while (true) {
            const { done, value } = await reader.read();
            if (done || value.data === '[DONE]') return chunks;
            chunks.push(JSON.parse(value.data));
        }
    }

    // A chat request through the (possibly wrapped) global fetch, as
    // sendOpenAIRequest sends it.
    async function fetchChatReply(signal) {
        return globalThis.fetch('/api/backends/chat-completions/generate', {
            method: 'POST',
            body: JSON.stringify(lastRequest),
            headers: { 'Content-Type': 'application/json' },
            signal,
        });
    }

    const ChatCompletionService = {
        TYPE: 'openai',
        // Like ChatCompletionService.sendRequest in 1.19.1.
        async sendRequest(data, extractData = true, signal = null) {
            const response = await globalThis.fetch('/api/backends/chat-completions/generate', { method: 'POST', body: JSON.stringify(data), signal });
            if (!data.stream) {
                const json = await response.json();
                if (!response.ok || json.error) throw new Error(String(json.error?.message || 'Response not OK'));
                if (!extractData) return json;
                return { content: extractMessageFromData(json), reasoning: '' };
            }
            const eventStream = new EventSourceStream();
            response.body.pipeThrough(eventStream);
            const reader = eventStream.readable.getReader();
            return async function* streamData() {
                let text = '';
                const state = { reasoning: '', images: [], signature: '', toolSignatures: {} };
                while (true) {
                    const { done, value } = await reader.read();
                    if (done || value.data === '[DONE]') return;
                    const parsed = JSON.parse(value.data);
                    text += getStreamingReply(parsed, state);
                    yield { text, swipes: [], state };
                }
            };
        },
    };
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
        ChatCompletionService: exposeService ? ChatCompletionService : undefined,
        chatCompletionSettings: oai_settings,
        getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
        extractMessageFromData,
        registerFunctionTool: def => ToolManager.registerFunctionTool(def),
        updateMessageBlock: () => { stats.renders++; },
        saveReply,
        saveChat: async () => { stats.saves++; },
        saveSettingsDebounced: () => {},
        powerUserSettings: power_user,
        messageFormatting: text => text,
        getCurrentLocale: () => 'en',
        swipe: { to: (...args) => { swipeCalls.push(args); } },
    };

    // Load index.js the way SillyTavern would (globals + jQuery ready).
    const here = path.dirname(fileURLToPath(import.meta.url));
    const indexPath = process.env.TOOL_DELIVERY_INDEX ?? path.join(here, '..', 'index.js');
    const code = fs.readFileSync(indexPath, 'utf8');
    const readyCallbacks = [];
    // Settings saved by an earlier version of the extension.
    // Settings are loaded before extensions start, as in SillyTavern.
    if (savedSettings || Object.keys(settings).length) extensionSettings.tool_delivery = { ...(savedSettings ?? {}), ...settings };
    const jqStub = () => ({ append() {}, on() {}, prop() {}, val() {} });
    const factory = new Function('SillyTavern', 'jQuery', '$', '__toolDeliveryImport', '__toolDeliveryTestHooks', `${code}
return {
    salvageText,
    parseDeliveryArgs: typeof parseDeliveryArgs === 'function' ? parseDeliveryArgs : undefined,
    parseMalformedCall: typeof parseMalformedCall === 'function' ? parseMalformedCall : undefined,
    getPreviewText: typeof preview === 'object' ? () => preview.text : undefined,
    getLogEntries: typeof logEntries === 'object' ? () => logEntries.map(e => e.line) : undefined,
    getLogLevels: typeof logEntries === 'object' ? () => logEntries.map(e => e.level) : undefined,
    flushSummary: typeof flushSummary === 'function' ? flushSummary : undefined,
    getEnvironmentLines: typeof getEnvironmentLines === 'function' ? getEnvironmentLines : undefined,
    EXTENSION_VERSION: typeof EXTENSION_VERSION === 'string' ? EXTENSION_VERSION : undefined,
    classifySseEvent: typeof classifySseEvent === 'function' ? classifySseEvent : undefined,
};`);
    // The extension sends streamed requests with fetch.
    globalThis.fetch = serverFetch;
    const internals = factory({ getContext: () => ctx }, fn => readyCallbacks.push(fn), jqStub, importModule, { errorRetryDelays: errorRetryDelays ?? [1, 1, 1, 1] });
    Object.assign(extensionSettings.tool_delivery ?? {}, settings);
    for (const fn of readyCallbacks) await fn();
    Object.assign(extensionSettings.tool_delivery, settings);

    async function startRequest(type, stream) {
        await eventSource.emit(EVENTS.GENERATION_STARTED, type, {}, false);
        stopButtonVisible = true;
        const tools = ['quiet', 'impersonate', 'continue'].includes(type) ? [] : ToolManager.getRequestTools();
        const generateData = { chat_completion_source: 'openai', model: 'gpt-test', stream, ...request, messages: [] };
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
    // `chunkDelayMs` waits between chunks, like a real stream.
    async function generateStreaming(type, chunks, { stopAfter = false, chunkDelayMs = 0, viaFetch = false } = {}) {
        await startRequest(type, true);
        if (viaFetch) chunks = await readChunks(await fetchChatReply());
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
            if (chunkDelayMs) await new Promise(r => setTimeout(r, chunkDelayMs));
            text += streamingText(chunk);
            ToolManager.parseToolCalls(toolCalls, chunk);
            chat[messageId].mes = text; // onProgressStreaming
        }
        if (stopAfter) {
            await eventSource.emit(EVENTS.GENERATION_STOPPED);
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
    async function generateNonStreaming(type, data, { viaFetch = false } = {}) {
        await startRequest(type, false);
        if (viaFetch) data = await (await fetchChatReply()).json();
        if (type === 'swipe') {
            const last = chat[chat.length - 1];
            last.swipes.push('');
            last.swipe_id = last.swipes.length - 1;
        }
        if (data?.error) {
            // SillyTavern shows the error and throws; nothing is saved.
            hideStopButton();
            return;
        }
        const getMessage = data?.choices?.[0]?.message?.content ?? data?.content?.filter?.(c => c.type === 'text').map(c => c.text).join('') ?? '';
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

    // Stop button: SillyTavern aborts the stream, then finishes the reply
    // with what it has.
    async function generateStreamingStopped(type, chunks) {
        await generateStreaming(type, chunks, { stopAfter: true });
    }

    return {
        chat,
        stats,
        swipeCalls,
        powerUser: power_user,
        internals,
        generateStreamingStopped,
        eventSource,
        registerTool: def => ToolManager.registerFunctionTool(def),
        changeChat: () => eventSource.emit(EVENTS.CHAT_CHANGED, 'other-chat'),
        get lastRequest() { return lastRequest; },
        service: ChatCompletionService,
        chatCompletionSettings: oai_settings,
        serverRequests,
        setServerReply: (reply) => { serverReply = reply; },
        queueServerReplies: (...replies) => { replyQueue.push(...replies); },
        servedChunks,
        fetchChatReply,
        useFetch: () => { globalThis.fetch = serverFetch; },
        addUserMessage,
        addCharMessage,
        generateStreaming,
        generateNonStreaming,
        settle: () => new Promise(r => setTimeout(r, 0)),
    };
}

// SillyTavern's SSE reader (sse-stream.js): bytes in, { data } events out.
class EventSourceStream extends TransformStream {
    constructor() {
        const decoder = new TextDecoder();
        let buffer = '';
        super({
            transform(bytes, controller) {
                buffer += decoder.decode(bytes, { stream: true });
                let end;
                while ((end = buffer.indexOf('\n\n')) >= 0) {
                    const block = buffer.slice(0, end);
                    buffer = buffer.slice(end + 2);
                    const data = block.split('\n').filter(line => line.startsWith('data: ')).map(line => line.slice(6)).join('\n');
                    if (data) controller.enqueue({ data });
                }
            },
        });
    }
}

// Like openai.js getStreamingReply: the text of a chunk; reasoning goes to state.
function getStreamingReply(parsed, state) {
    const reasoning = parsed?.choices?.[0]?.delta?.reasoning_content;
    if (typeof reasoning === 'string') state.reasoning += reasoning;
    return streamingText(parsed);
}

// Like openai.js tryParseStreamingError: throws on an error payload.
function tryParseStreamingError(_response, raw) {
    let parsed;
    try {
        parsed = JSON.parse(raw);
    } catch {
        return;
    }
    if (parsed?.error) throw new Error(parsed.error.message ?? 'stream error');
}

// Like script.js extractMessageFromData for Chat Completion.
function extractMessageFromData(data) {
    if (typeof data === 'string') return data;
    return data?.content?.filter?.(p => p.type === 'text')?.map(p => p.text)?.join('\n\n')
        ?? data?.choices?.[0]?.message?.content ?? data?.choices?.[0]?.text ?? data?.text
        ?? data?.message?.content?.[0]?.text ?? '';
}

// Text a streaming chunk adds to the reply (OpenAI, Claude, Gemini shapes).
function streamingText(chunk) {
    if (typeof chunk?.choices?.[0]?.delta?.content === 'string') return chunk.choices[0].delta.content;
    if (chunk?.delta?.type === 'text_delta') return chunk.delta.text ?? '';
    if (chunk?.type === 'content-delta') return chunk.delta?.message?.content?.text ?? '';
    if (Array.isArray(chunk?.candidates)) {
        return (chunk.candidates[0]?.content?.parts ?? []).filter(p => !p.thought && typeof p.text === 'string').map(p => p.text).join('');
    }
    return '';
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

// Cohere (v2 chat) streaming events delivering `args` through write_reply.
export function cohereToolCallStream(args, { name = 'write_reply', size = 7, leadingText = null } = {}) {
    const chunks = [{ type: 'message-start', delta: { message: { role: 'assistant' } } }];
    if (leadingText) chunks.push({ type: 'content-delta', index: 0, delta: { message: { content: { text: leadingText } } } });
    chunks.push({ type: 'tool-call-start', index: 0, delta: { message: { tool_calls: { id: 'call_1', type: 'function', function: { name, arguments: '' } } } } });
    for (const part of pieces(args, size)) {
        chunks.push({ type: 'tool-call-delta', index: 0, delta: { message: { tool_calls: { function: { arguments: part } } } } });
    }
    chunks.push({ type: 'tool-call-end', index: 0 });
    chunks.push({ type: 'message-end', delta: { finish_reason: 'TOOL_CALL' } });
    return chunks;
}

// ---- Gemini (Google AI Studio / Vertex AI) ----------------------------------

// Streaming chunks where write_reply arrives whole, as Gemini sends it.
export function geminiToolCallStream(text, { name = 'write_reply', leadingText = null } = {}) {
    const chunks = [];
    if (leadingText) chunks.push({ candidates: [{ content: { role: 'model', parts: [{ text: leadingText }] } }] });
    chunks.push({ candidates: [{ content: { role: 'model', parts: [{ functionCall: { name, args: { text } }, thoughtSignature: 'sig' }] } }] });
    chunks.push({ candidates: [{ content: { role: 'model', parts: [{ text: '' }] }, finishReason: 'STOP' }] });
    return chunks;
}

// Streaming chunks of a failed call: Gemini ends with MALFORMED_FUNCTION_CALL
// and reports the attempted call in finishMessage.
export function geminiMalformedStream(finishMessage) {
    return [{ candidates: [{ content: { role: 'model', parts: [] }, finishReason: 'MALFORMED_FUNCTION_CALL', finishMessage }] }];
}

export function geminiTextStream(text) {
    return [
        { candidates: [{ content: { role: 'model', parts: [{ text }] } }] },
        { candidates: [{ content: { role: 'model', parts: [{ text: '' }] }, finishReason: 'STOP' }] },
    ];
}

// Non-streaming response as SillyTavern's server wraps it for the client.
export function geminiToolCallResponse(text, { name = 'write_reply' } = {}) {
    const responseContent = { role: 'model', parts: [{ functionCall: { name, args: { text } }, thoughtSignature: 'sig' }] };
    return { choices: [{ message: { content: '' } }], responseContent };
}

// What the client receives when Gemini returned no text and no function call
// (e.g. MALFORMED_FUNCTION_CALL): the server answers with an error.
export function geminiEmptyCandidateResponse() {
    return { error: { message: 'Google AI Studio Candidate text empty' } };
}

// ---- Claude -------------------------------------------------------------------

export function claudeToolCallStream(args, { name = 'write_reply', size = 7, stop = true } = {}) {
    const chunks = [{ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_1', name, input: {} } }];
    for (const part of pieces(args, size)) {
        chunks.push({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: part } });
    }
    if (stop) chunks.push({ type: 'content_block_stop', index: 0 });
    return chunks;
}

export function claudeToolCallResponse(text, { name = 'write_reply' } = {}) {
    return { content: [{ type: 'tool_use', id: 'toolu_1', name, input: { text } }] };
}

// ---- Cohere -------------------------------------------------------------------

export function cohereToolCallResponse(args, { name = 'write_reply' } = {}) {
    return { message: { role: 'assistant', tool_calls: [{ id: 'c1', type: 'function', function: { name, arguments: args } }] } };
}
