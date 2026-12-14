// Mock verification of the conversion logic against a simulated
// SillyTavern 1.19.1 generation flow. Run: node tools/mock-test.mjs
//
// Checks, for each response shape (normal tool call / truncated arguments /
// no tool call), that:
// - the reply text ends up in the character message, exactly once,
// - the user's message is never overwritten,
// - no tool-result regeneration loop is started,
// - history contains no function call.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
    createSillyTavern, STREAM_ERROR, toolArgs, toolCallStream, contentStream,
    toolCallResponse, contentResponse, mixedToolCallStream, mixedToolCallResponse,
    geminiToolCallStream, geminiMalformedStream, geminiTextStream, geminiToolCallResponse,
    geminiEmptyCandidateResponse, claudeToolCallStream, claudeToolCallResponse, cohereToolCallResponse, cohereToolCallStream,
} from './st-sim.mjs';

// The extension's own console lines (debug log tests, warnings) are not
// test output.
for (const level of ['log', 'warn']) {
    const original = console[level];
    console[level] = (...args) => { if (args[0] !== '[ToolDelivery]') original(...args); };
}

const USER_TEXT = 'ユーザーの発言です。';
const REPLY = '「こんにちは」と彼女は言った。\n改行と "引用" と \\ バックスラッシュ、絵文字😀も含む返答。';

const results = [];
async function test(name, fn) {
    try {
        await fn();
        results.push({ name, ok: true });
    } catch (error) {
        results.push({ name, ok: false, error });
    }
}

function assertCleanHistory(st, expectedLength) {
    assert.equal(st.chat.length, expectedLength, `chat length should be ${expectedLength}, got ${st.chat.length}`);
    for (const message of st.chat) {
        assert.ok(!('tool_invocations' in (message.extra ?? {})), 'no tool invocation in history');
    }
    assert.equal(st.stats.toolLoopRegenerations, 0, 'no tool-result regeneration');
}

function assertUserIntact(st) {
    const user = st.chat.find(m => m.is_user);
    assert.equal(user.mes, USER_TEXT, 'user message must not be overwritten');
}

async function freshChat(options) {
    const st = await createSillyTavern(options);
    st.addUserMessage(USER_TEXT);
    return st;
}

// ---- Streaming -----------------------------------------------------------

await test('streaming / normal tool call', async () => {
    const st = await freshChat();
    await st.generateStreaming('normal', toolCallStream(toolArgs(REPLY)));
    await st.settle();
    assertCleanHistory(st, 2);
    assertUserIntact(st);
    assert.equal(st.chat[1].mes, REPLY);
    assert.equal(st.stats.deletes, 0, 'empty reply message must not be deleted');
    // Default mode: Force any tool.
    assert.equal(st.lastRequest.tool_choice, 'required');
});

await test('streaming / truncated arguments (stream ends normally)', async () => {
    const st = await freshChat();
    const full = toolArgs(REPLY);
    await st.generateStreaming('normal', toolCallStream(full.slice(0, 40)));
    await st.settle();
    assertCleanHistory(st, 2);
    assertUserIntact(st);
    assert.ok(st.chat[1].mes.length > 0, 'salvaged text should not be empty');
    assert.ok(REPLY.startsWith(st.chat[1].mes), `salvaged text should be a prefix of the reply: ${JSON.stringify(st.chat[1].mes)}`);
    assert.equal(st.stats.toolErrors, 0, 'no tool error toast');
});

await test('streaming / truncated arguments (connection cut)', async () => {
    const st = await freshChat();
    const chunks = toolCallStream(toolArgs(REPLY)).slice(0, 6);
    await st.generateStreaming('normal', [...chunks, STREAM_ERROR]);
    await st.settle();
    assertCleanHistory(st, 2);
    assertUserIntact(st);
    assert.ok(st.chat[1].mes.length > 0, 'salvaged text should not be empty');
    assert.ok(REPLY.startsWith(st.chat[1].mes), `salvaged text should be a prefix of the reply: ${JSON.stringify(st.chat[1].mes)}`);
});

await test('streaming / no tool call (plain text passes through)', async () => {
    const st = await freshChat();
    await st.generateStreaming('normal', contentStream(REPLY));
    await st.settle();
    assertCleanHistory(st, 2);
    assertUserIntact(st);
    assert.equal(st.chat[1].mes, REPLY);
});

await test('streaming / swipe updates mes and swipes[swipe_id]', async () => {
    const st = await freshChat();
    st.addCharMessage('最初の返答');
    await st.generateStreaming('swipe', toolCallStream(toolArgs(REPLY)));
    await st.settle();
    assertCleanHistory(st, 2);
    assertUserIntact(st);
    const message = st.chat[1];
    assert.equal(message.mes, REPLY);
    assert.equal(message.swipes[message.swipe_id], REPLY);
    assert.equal(message.swipes[0], '最初の返答', 'earlier swipe untouched');
});

// ---- Non-streaming -------------------------------------------------------

await test('non-streaming / normal tool call', async () => {
    const st = await freshChat();
    await st.generateNonStreaming('normal', toolCallResponse(toolArgs(REPLY)));
    await st.settle();
    assertCleanHistory(st, 2);
    assertUserIntact(st);
    assert.equal(st.chat[1].mes, REPLY);
    assert.equal(st.chat[1].swipes[st.chat[1].swipe_id], REPLY, 'swipes[swipe_id] in sync');
    assert.equal(st.stats.deletes, 0);
});

await test('non-streaming / truncated arguments', async () => {
    const st = await freshChat();
    await st.generateNonStreaming('normal', toolCallResponse(toolArgs(REPLY).slice(0, 40)));
    await st.settle();
    assertCleanHistory(st, 2);
    assertUserIntact(st);
    assert.ok(st.chat[1].mes.length > 0, 'salvaged text should not be empty');
    assert.ok(REPLY.startsWith(st.chat[1].mes), `salvaged text should be a prefix of the reply: ${JSON.stringify(st.chat[1].mes)}`);
    assert.equal(st.stats.toolErrors, 0, 'no tool error toast');
});

await test('non-streaming / no tool call (plain text passes through)', async () => {
    const st = await freshChat();
    await st.generateNonStreaming('normal', contentResponse(REPLY));
    await st.settle();
    assertCleanHistory(st, 2);
    assertUserIntact(st);
    assert.equal(st.chat[1].mes, REPLY);
});

// ---- Salvage (fix 2) -----------------------------------------------------

await test('salvage / unit cases', async () => {
    const st = await createSillyTavern();
    const parse = st.internals.parseDeliveryArgs;
    assert.equal(typeof parse, 'function', 'parseDeliveryArgs exists');
    const cases = [
        // [raw, expected text, expected complete]
        ['{"text":"完全な返答"}', '完全な返答', true],
        [{ text: 'オブジェクト形' }, 'オブジェクト形', true],
        [JSON.stringify(JSON.stringify({ text: '二重エンコード' })), '二重エンコード', true],
        ['{ "text" : "整形済み\\n改行', '整形済み\n改行', false],
        ['{"text":"途中で切断', '途中で切断', false],
        ['{"text":"バックスラッシュ直前\\', 'バックスラッシュ直前', false],
        ['{"text":"引用\\"の途中', '引用"の途中', false],
        ['{"text":"uエスケープ途中\\u30', 'uエスケープ途中', false],
        ['{"text":"完成したu\\u3042', '完成したuあ', false],
        ['{"text":"サロゲート片割れ\\ud83d', 'サロゲート片割れ', false],
        ['{"text":"サロゲート対\\ud83d\\ude00', 'サロゲート対😀', false],
        ['{"meta":{"text":"偽物"},"text":"本物の途中', '本物の途中', false],
        ['{"note":"中に \\"text\\": \\"偽物\\" を含む","text":"本物', '本物', false],
        ['{"text":"', '', false],
        ['{"scene_state":"continuing","continuity":"ここまで","text":"後ろの欄の本文"}', '後ろの欄の本文', true],
        ['{"scene_state":"continuing","continuity":"text: と書いた行","text":"途中まで', '途中まで', false],
    ];
    for (const [raw, text, complete] of cases) {
        const result = parse(raw);
        assert.ok(result, `should parse: ${JSON.stringify(raw)}`);
        assert.equal(result.text, text, `text for ${JSON.stringify(raw)}`);
        assert.equal(result.complete, complete, `complete flag for ${JSON.stringify(raw)}`);
    }
    for (const raw of ['', '   ', '{"other":"x"}', '{"other":"x', 'not json', '{"text":123}', '{"scene_state":"continuing","continuity":"まだ書いて', null, undefined]) {
        assert.equal(parse(raw), null, `should yield nothing: ${JSON.stringify(raw)}`);
    }
    assert.equal(parse('{"text":"切断', { allowSalvage: false }), null, 'salvage off: truncated yields nothing');
});

for (const [label, cut] of [
    ['mid \\u escape', '{"text":"前半\\u30'],
    ['lone backslash', '{"text":"前半\\'],
    ['half surrogate pair', '{"text":"前半\\ud83d'],
]) {
    await test(`streaming / truncated at ${label}`, async () => {
        const st = await freshChat();
        await st.generateStreaming('normal', [...toolCallStream(cut, { size: 3 }).slice(0, -1), STREAM_ERROR]);
        await st.settle();
        assertCleanHistory(st, 2);
        assertUserIntact(st);
        assert.equal(st.chat[1].mes, '前半');
    });

    await test(`non-streaming / truncated at ${label}`, async () => {
        const st = await freshChat();
        await st.generateNonStreaming('normal', toolCallResponse(cut));
        await st.settle();
        assertCleanHistory(st, 2);
        assertUserIntact(st);
        assert.equal(st.chat[1].mes, '前半');
        assert.equal(st.stats.toolErrors, 0, 'no tool error toast');
    });
}

// ---- Fallback: ToolManager overrides unavailable --------------------------

await test('fallback / overrides unavailable: tool action adds a new message', async () => {
    const st = await freshChat({ exposeToolManager: false });
    await st.generateStreaming('normal', toolCallStream(toolArgs(REPLY)));
    await st.settle();
    assertCleanHistory(st, 2);
    assertUserIntact(st);
    assert.equal(st.chat[1].is_user, false);
    assert.equal(st.chat[1].mes, REPLY);
});

await test('fallback / overrides unavailable, non-streaming', async () => {
    const st = await freshChat({ exposeToolManager: false });
    await st.generateNonStreaming('normal', toolCallResponse(toolArgs(REPLY)));
    await st.settle();
    assertCleanHistory(st, 2);
    assertUserIntact(st);
    assert.equal(st.chat[1].mes, REPLY);
});

// ---- write_reply together with another tool ------------------------------

const DICE_RESULT = '4';
const FOLLOW_UP = 'ダイスの結果を受けた続きです。';

async function mixedChat() {
    const st = await freshChat({ settings: { forceMode: 'required' } });
    st.registerTool({ name: 'roll_dice', description: 'Roll a die', parameters: { type: 'object', properties: {} }, action: async () => DICE_RESULT });
    return st;
}

function assertReplyKeptOnce(st) {
    const hits = st.chat.filter(m => m.mes === REPLY);
    assert.equal(hits.length, 1, `reply should be in the chat exactly once: ${JSON.stringify(st.chat.map(m => m.mes))}`);
    assert.equal(hits[0].is_user, false);
}

await test('streaming / write_reply plus another tool keeps the reply through the tool loop', async () => {
    const st = await mixedChat();
    await st.generateStreaming('normal', mixedToolCallStream(toolArgs(REPLY)));
    await st.settle();
    assert.equal(st.stats.toolLoopRegenerations, 1, 'the other tool still runs its follow-up generation');
    assertReplyKeptOnce(st);
    // SillyTavern now starts the follow-up generation for the tool result.
    await st.generateStreaming('normal', contentStream(FOLLOW_UP));
    await st.settle();
    assertUserIntact(st);
    assertReplyKeptOnce(st);
    assert.deepEqual(st.chat.map(m => m.mes), [USER_TEXT, REPLY, FOLLOW_UP]);
});

await test('non-streaming / write_reply plus another tool keeps the reply through the tool loop', async () => {
    const st = await mixedChat();
    await st.generateNonStreaming('normal', mixedToolCallResponse(toolArgs(REPLY)));
    await st.settle();
    assert.equal(st.stats.toolLoopRegenerations, 1, 'the other tool still runs its follow-up generation');
    assertReplyKeptOnce(st);
    await st.generateNonStreaming('normal', contentResponse(FOLLOW_UP));
    await st.settle();
    assertUserIntact(st);
    assertReplyKeptOnce(st);
    assert.deepEqual(st.chat.map(m => m.mes), [USER_TEXT, REPLY, FOLLOW_UP]);
});

// ---- tool_choice per chat completion source --------------------------------

const NAMED = { type: 'function', function: { name: 'write_reply' } };
for (const [label, forceMode, request, expected] of [
    ['openai, Force write_reply', 'function', { chat_completion_source: 'openai' }, NAMED],
    ['openai, Force any tool', 'required', { chat_completion_source: 'openai' }, 'required'],
    ['openai, Auto', 'auto', { chat_completion_source: 'openai' }, 'auto'],
    ['makersuite, Force write_reply', 'function', { chat_completion_source: 'makersuite', model: 'gemini-2.5-pro' }, NAMED],
    ['claude without thinking, Force write_reply', 'function', { chat_completion_source: 'claude', model: 'claude-3-5-sonnet-20241022' }, 'any'],
    ['claude without thinking, Force any tool', 'required', { chat_completion_source: 'claude', model: 'claude-3-5-sonnet-20241022' }, 'any'],
    ['claude 3.7 with effort auto (no thinking)', 'function', { chat_completion_source: 'claude', model: 'claude-3-7-sonnet-20250219', reasoning_effort: 'auto' }, 'any'],
    ['claude 3.7 with effort medium (thinking)', 'function', { chat_completion_source: 'claude', model: 'claude-3-7-sonnet-20250219', reasoning_effort: 'medium' }, 'auto'],
    ['claude opus 4.5 with effort high (thinking)', 'required', { chat_completion_source: 'claude', model: 'claude-opus-4-5', reasoning_effort: 'high' }, 'auto'],
    ['claude 5 always thinks', 'function', { chat_completion_source: 'claude', model: 'claude-opus-5-5', reasoning_effort: 'auto' }, 'auto'],
    ['claude fable always thinks', 'function', { chat_completion_source: 'claude', model: 'claude-fable-5-1', reasoning_effort: 'auto' }, 'auto'],
]) {
    await test(`tool_choice / ${label}`, async () => {
        const st = await freshChat({ settings: { forceMode }, request });
        await st.generateNonStreaming('normal', toolCallResponse(toolArgs(REPLY)));
        await st.settle();
        // 'auto' is what SillyTavern itself sends when nothing is forced.
        assert.deepEqual(st.lastRequest.tool_choice, expected);
        assert.equal(st.chat[1].mes, REPLY);
    });
}

// ---- Listener order --------------------------------------------------------

await test('streaming / listeners registered before the extension see the delivered text', async () => {
    const seen = [];
    const st = await freshChat({
        beforeLoad: (eventSource, EVENTS) => {
            eventSource.on(EVENTS.MESSAGE_RECEIVED, (id) => { seen.push(st.chat[id].mes); });
        },
    });
    await st.generateStreaming('normal', toolCallStream(toolArgs(REPLY)));
    await st.settle();
    assert.deepEqual(seen, [REPLY]);
});

// ---- Reply clean-up ("AI Output" regex, trimming) ----------------------------

const REGEX = [[/【AI】/g, '']];
const RAW_WITH_NOISE = `  【AI】${REPLY}  \n`;

await test('streaming / delivered text goes through cleanUpMessage (regex + trim)', async () => {
    const st = await freshChat({ regexScripts: REGEX });
    await st.generateStreaming('normal', toolCallStream(toolArgs(RAW_WITH_NOISE)));
    await st.settle();
    assert.equal(st.chat[1].mes, REPLY);
    assert.equal(st.chat[1].swipes[st.chat[1].swipe_id], REPLY);
});

await test('non-streaming / delivered text goes through cleanUpMessage (regex + trim)', async () => {
    const st = await freshChat({ regexScripts: REGEX });
    await st.generateNonStreaming('normal', toolCallResponse(toolArgs(RAW_WITH_NOISE)));
    await st.settle();
    assert.equal(st.chat[1].mes, REPLY);
});

await test('streaming / reply added as a new message is cleaned up too', async () => {
    const st = await freshChat({ regexScripts: REGEX, settings: { forceMode: 'required' } });
    st.registerTool({ name: 'roll_dice', description: 'Roll', parameters: { type: 'object', properties: {} }, action: async () => '4' });
    await st.generateStreaming('normal', mixedToolCallStream(toolArgs(RAW_WITH_NOISE)));
    await st.settle();
    assert.deepEqual(st.chat.map(m => m.mes), [USER_TEXT, REPLY]);
});

await test('clean-up unavailable: text is written as captured', async () => {
    const st = await freshChat({ stModules: false });
    await st.generateStreaming('normal', toolCallStream(toolArgs(RAW_WITH_NOISE)));
    await st.settle();
    assert.equal(st.chat[1].mes, RAW_WITH_NOISE);
});

// ---- Gemini --------------------------------------------------------------------

const GEMINI = { chat_completion_source: 'makersuite', model: 'gemini-2.5-pro' };

async function geminiChat(options = {}) {
    return freshChat({ ...options, request: { ...GEMINI, ...(options.request ?? {}) } });
}

await test('gemini streaming / function call delivered', async () => {
    const st = await geminiChat({ settings: { forceMode: 'function' } });
    await st.generateStreaming('normal', geminiToolCallStream(REPLY));
    await st.settle();
    assertCleanHistory(st, 2);
    assertUserIntact(st);
    assert.equal(st.chat[1].mes, REPLY);
    assert.equal(st.stats.deletes, 0);
    assert.deepEqual(st.lastRequest.tool_choice, NAMED);
});

await test('gemini streaming / function call after some plain text replaces it', async () => {
    const st = await geminiChat();
    await st.generateStreaming('normal', geminiToolCallStream(REPLY, { leadingText: '前置き' }));
    await st.settle();
    assertCleanHistory(st, 2);
    assert.equal(st.chat[1].mes, REPLY);
});

await test('gemini streaming / plain text passes through', async () => {
    const st = await geminiChat();
    await st.generateStreaming('normal', geminiTextStream(REPLY));
    await st.settle();
    assertCleanHistory(st, 2);
    assert.equal(st.chat[1].mes, REPLY);
});

await test('gemini streaming / swipe', async () => {
    const st = await geminiChat();
    st.addCharMessage('最初の返答');
    await st.generateStreaming('swipe', geminiToolCallStream(REPLY));
    await st.settle();
    assertCleanHistory(st, 2);
    assert.equal(st.chat[1].mes, REPLY);
    assert.equal(st.chat[1].swipes[0], '最初の返答');
    assert.equal(st.chat[1].swipes[st.chat[1].swipe_id], REPLY);
});

await test('gemini streaming / write_reply plus another tool keeps the reply', async () => {
    const st = await geminiChat({ settings: { forceMode: 'required' } });
    st.registerTool({ name: 'roll_dice', description: 'Roll', parameters: { type: 'object', properties: {} }, action: async () => '4' });
    const chunks = geminiToolCallStream(REPLY);
    chunks[0].candidates[0].content.parts.push({ functionCall: { name: 'roll_dice', args: { sides: 6 } } });
    await st.generateStreaming('normal', chunks);
    await st.settle();
    assert.equal(st.stats.toolLoopRegenerations, 1);
    assert.deepEqual(st.chat.map(m => m.mes), [USER_TEXT, REPLY]);
});

for (const [label, finishMessage, expected] of [
    ['python call, double quotes', `Malformed function call: print(default_api.write_reply(text=${JSON.stringify(REPLY)}))`, REPLY],
    ['python call, single quotes', "Malformed function call: print(default_api.write_reply(text='「こんにちは」\\nと\\'彼女\\'は言った。'))", "「こんにちは」\nと'彼女'は言った。"],
    ['python call, triple quotes', 'Malformed function call: print(default_api.write_reply(text="""一行目\n二行目"""))', '一行目\n二行目'],
    ['ctrl46 delimiters', 'Malformed function call: call:default_api:write_reply{text:<ctrl46>区切り記号の本文<ctrl46>}', '区切り記号の本文'],
    ['cut off inside the text', 'Malformed function call: print(default_api.write_reply(text="途中で切れた本文', '途中で切れた本文'],
]) {
    await test(`gemini streaming / malformed call salvaged: ${label}`, async () => {
        const st = await geminiChat();
        await st.generateStreaming('normal', geminiMalformedStream(finishMessage));
        await st.settle();
        assertCleanHistory(st, 2);
        assertUserIntact(st);
        assert.equal(st.chat[1].mes, expected);
    });
}

await test('gemini streaming / malformed call of another tool is ignored', async () => {
    const st = await geminiChat();
    await st.generateStreaming('normal', geminiMalformedStream('Malformed function call: print(default_api.roll_dice(text="x"))'));
    await st.settle();
    assert.equal(st.chat[1].mes, '');
});

await test('gemini streaming / malformed call ignored with salvage off', async () => {
    const st = await geminiChat({ settings: { salvage: false } });
    await st.generateStreaming('normal', geminiMalformedStream(`Malformed function call: print(default_api.write_reply(text="${'本文'}"))`));
    await st.settle();
    assert.equal(st.chat[1].mes, '');
});

await test('gemini non-streaming / function call delivered', async () => {
    const st = await geminiChat();
    await st.generateNonStreaming('normal', geminiToolCallResponse(REPLY));
    await st.settle();
    assertCleanHistory(st, 2);
    assertUserIntact(st);
    assert.equal(st.chat[1].mes, REPLY);
    assert.equal(st.stats.deletes, 0);
});

await test('gemini non-streaming / empty candidate error leaves the chat alone', async () => {
    const st = await geminiChat();
    await st.generateNonStreaming('normal', geminiEmptyCandidateResponse());
    await st.settle();
    assert.deepEqual(st.chat.map(m => m.mes), [USER_TEXT]);
});

await test('gemini / vertexai source forces the named function too', async () => {
    const st = await freshChat({ settings: { forceMode: 'function' }, request: { chat_completion_source: 'vertexai', model: 'gemini-2.5-pro' } });
    await st.generateNonStreaming('normal', geminiToolCallResponse(REPLY));
    await st.settle();
    assert.deepEqual(st.lastRequest.tool_choice, NAMED);
});

await test('salvage / parseMalformedCall unit cases', async () => {
    const st = await createSillyTavern();
    const parse = st.internals.parseMalformedCall;
    assert.equal(typeof parse, 'function');
    const cases = [
        ['print(default_api.write_reply(text="a\\tb\\u3042\\x41"))', 'a\tbあA', true],
        ['print(default_api.write_reply(text="バックスラッシュで切断\\', 'バックスラッシュで切断', false],
        ['print(default_api.write_reply(text="\\u30', '', false],
        ['write_reply({"text": "JSON形式\\/本文"})', 'JSON形式/本文', true],
        ['print(default_api.write_reply(note="text=偽物", text="本物"))', '本物', true],
        ['print(default_api.write_reply(scene_state="continuing", continuity="the text: so far", text="本文"))', '本文', true],
        ['write_reply({"scene_state": "continuing", "continuity": "\\"text\\": 偽", "text": "JSONの本文"})', 'JSONの本文', true],
        ['call:default_api:write_reply{scene_state:<ctrl46>continuing<ctrl46>,continuity:<ctrl46>text:偽<ctrl46>,text:<ctrl46>本文<ctrl46>}', '本文', true],
        ['call:default_api:write_reply{text:<ctrl46>途中', '途中', false],
    ];
    for (const [message, text, complete] of cases) {
        const result = parse(message, 'write_reply');
        if (text === null) continue; // ambiguous inputs: only must not throw
        assert.ok(result, `should parse: ${message}`);
        assert.equal(result.text, text, `text for ${message}`);
        assert.equal(result.complete, complete, `complete flag for ${message}`);
    }
    for (const message of ['', 'Malformed function call: print(1)', 'print(default_api.write_reply(other="x"))', null]) {
        assert.equal(parse(message, 'write_reply'), null, `should yield nothing: ${message}`);
    }
});

// ---- Claude streaming, Cohere ----------------------------------------------------

await test('claude streaming / tool_use delivered', async () => {
    const st = await freshChat({ request: { chat_completion_source: 'claude', model: 'claude-3-5-sonnet-20241022' } });
    await st.generateStreaming('normal', claudeToolCallStream(toolArgs(REPLY)));
    await st.settle();
    assertCleanHistory(st, 2);
    assert.equal(st.chat[1].mes, REPLY);
});

await test('claude streaming / cut off input salvaged', async () => {
    const st = await freshChat({ request: { chat_completion_source: 'claude', model: 'claude-3-5-sonnet-20241022' } });
    await st.generateStreaming('normal', [...claudeToolCallStream(toolArgs(REPLY).slice(0, 40), { stop: false }), STREAM_ERROR]);
    await st.settle();
    assertCleanHistory(st, 2);
    assert.ok(st.chat[1].mes.length > 0 && REPLY.startsWith(st.chat[1].mes), JSON.stringify(st.chat[1].mes));
});

await test('claude non-streaming / tool_use delivered', async () => {
    const st = await freshChat({ request: { chat_completion_source: 'claude', model: 'claude-3-5-sonnet-20241022' } });
    await st.generateNonStreaming('normal', claudeToolCallResponse(REPLY));
    await st.settle();
    assertCleanHistory(st, 2);
    assert.equal(st.chat[1].mes, REPLY);
    assert.equal(st.stats.deletes, 0);
});

await test('cohere non-streaming / tool call delivered into the reply message', async () => {
    const st = await freshChat({ request: { chat_completion_source: 'cohere' } });
    await st.generateNonStreaming('normal', cohereToolCallResponse(toolArgs(REPLY)));
    await st.settle();
    assertCleanHistory(st, 2);
    assert.equal(st.chat[1].mes, REPLY);
    assert.equal(st.stats.deletes, 0, 'captured before SillyTavern deletes the message');
});

// ---- Streaming preview ---------------------------------------------------------------

await test('streaming preview / reply so far is shown while arguments stream in', async () => {
    const st = await freshChat();
    await st.generateStreaming('normal', toolCallStream(toolArgs(REPLY)), { chunkDelayMs: 30 });
    await st.settle();
    const shown = st.internals.getPreviewText();
    assert.ok(typeof shown === 'string' && shown.length > 0, 'a preview was computed');
    assert.ok(REPLY.startsWith(shown), `preview is a prefix of the reply: ${JSON.stringify(shown)}`);
    assert.equal(st.chat[1].mes, REPLY);
});

await test('streaming preview / off when disabled', async () => {
    const st = await freshChat({ settings: { streamPreview: false } });
    await st.generateStreaming('normal', toolCallStream(toolArgs(REPLY)), { chunkDelayMs: 30 });
    await st.settle();
    assert.equal(st.internals.getPreviewText(), null);
    assert.equal(st.chat[1].mes, REPLY);
});

// ---- Auto-swipe ----------------------------------------------------------------------

await test('auto-swipe / short delivered reply is swiped like SillyTavern would', async () => {
    const st = await freshChat({ powerUser: { auto_swipe: true, auto_swipe_minimum_length: 1000 } });
    await st.generateStreaming('normal', toolCallStream(toolArgs(REPLY)));
    await st.settle();
    await st.settle();
    assert.equal(st.swipeCalls.length, 1);
    assert.deepEqual(st.swipeCalls[0].slice(1), ['right', { source: 'auto_swipe', repeated: true, forceMesId: 1 }]);
});

await test('auto-swipe / long enough reply is kept', async () => {
    const st = await freshChat({ powerUser: { auto_swipe: true, auto_swipe_minimum_length: 5 } });
    await st.generateNonStreaming('normal', toolCallResponse(toolArgs(REPLY)));
    await st.settle();
    await st.settle();
    assert.equal(st.swipeCalls.length, 0);
});

await test('auto-swipe / not after the user pressed Stop', async () => {
    const st = await freshChat({ powerUser: { auto_swipe: true, auto_swipe_minimum_length: 1000 } });
    await st.generateStreamingStopped('normal', toolCallStream(toolArgs(REPLY)));
    await st.settle();
    await st.settle();
    assert.equal(st.chat[1].mes, REPLY, 'stopped stream is still delivered');
    assert.equal(st.swipeCalls.length, 0);
});

// ---- Settings ------------------------------------------------------------------------

await test('settings / a new install forces any tool by default', async () => {
    const st = await freshChat({ request: { chat_completion_source: 'makersuite', model: 'gemini-2.5-pro' } });
    await st.generateNonStreaming('normal', geminiToolCallResponse(REPLY));
    await st.settle();
    assert.equal(st.lastRequest.tool_choice, 'required');
    assert.equal(st.chat[1].mes, REPLY);
});

await test('settings / options added later are filled in for saved settings', async () => {
    // A choice saved before the default changed is kept.
    const st = await freshChat({ savedSettings: { enabled: true, toolName: 'write_reply', forceMode: 'function', debug: false } });
    await st.generateStreaming('normal', toolCallStream(toolArgs(REPLY)), { chunkDelayMs: 30 });
    await st.settle();
    assert.deepEqual(st.lastRequest.tool_choice, NAMED, 'saved choice kept');
    assert.ok(st.internals.getPreviewText(), 'streamPreview default applied');
    assert.equal(st.chat[1].mes, REPLY);
});

// ---- Debug log in the settings panel ---------------------------------------------------

function assertNoBodies(entries, ...texts) {
    for (const entry of entries) {
        for (const text of texts) {
            for (let i = 0; i + 6 <= text.length; i += 3) {
                assert.ok(!entry.includes(text.slice(i, i + 6)), `log entry must not contain reply text: ${entry}`);
            }
        }
    }
}

const SECRET_PRESET = { temperature: 1.234, min_p: 0.0789, max_tokens: 54321, reasoning_effort: 'high', top_p: 0.9123 };

await test('debug log / request, decisions and summary, without bodies or preset values', async () => {
    const st = await geminiChat({ settings: { debug: true }, request: SECRET_PRESET });
    await st.generateStreaming('normal', geminiToolCallStream(REPLY));
    await st.settle();
    st.internals.flushSummary();
    await st.generateStreaming('normal', geminiMalformedStream(`Malformed function call: print(default_api.write_reply(text=${JSON.stringify(REPLY)}))`));
    await st.settle();
    st.internals.flushSummary();
    const entries = st.internals.getLogEntries();
    const joined = entries.join('\n');
    assert.match(joined, /Tool Delivery \d+\.\d+\.\d+/, 'startup: extension version');
    assert.match(joined, /SillyTavern 1\.19\.0/, 'startup: SillyTavern version');
    assert.match(joined, /ToolManager hooks: parseToolCalls, hasToolCalls, invokeFunctionTools/);
    assert.match(joined, /#1 generation started: normal/);
    assert.match(joined, /#1 request: source=makersuite, model=gemini-2\.5-pro, streaming, tools=\[write_reply\]/);
    assert.match(joined, /#1 tool_choice set to/);
    assert.match(joined, /#1 write_reply call started \(streaming/);
    assert.match(joined, /#1 finish reason: STOP/);
    assert.match(joined, /== #1 normal: delivered: written into the reply \(\d+ chars\)/);
    assert.match(joined, /#2 finish reason: MALFORMED_FUNCTION_CALL/);
    assert.match(joined, /== #2 normal: delivered: written into the reply, salvaged from a failed Gemini call/);
    assert.ok(entries.every(e => /^\d\d:\d\d:\d\d /.test(e)), 'entries start with a time');
    assertNoBodies(entries, REPLY, USER_TEXT);
    for (const value of Object.values(SECRET_PRESET)) {
        assert.ok(!joined.includes(String(value)), `preset value must not be logged: ${value}`);
    }
    assert.ok(!/temperature|min_p|max_tokens|reasoning|top_p/.test(joined), 'no preset keys either');
});

await test('debug log / passthrough, Auto mode and other tools are explained', async () => {
    const st = await freshChat({ settings: { debug: true, forceMode: 'auto' } });
    await st.generateStreaming('normal', contentStream(REPLY));
    await st.settle();
    st.internals.flushSummary();
    st.registerTool({ name: 'roll_dice', description: 'Roll', parameters: { type: 'object', properties: {} }, action: async () => '4' });
    await st.generateStreaming('normal', mixedToolCallStream(toolArgs(REPLY)));
    await st.settle();
    st.internals.flushSummary();
    const joined = st.internals.getLogEntries().join('\n');
    assert.match(joined, /#1 mode Auto: tool_choice left as "auto", the model decides/);
    assert.match(joined, /== #1 normal: passed through: no write_reply call, the model wrote plain text \(\d+ chars\)/);
    assert.match(joined, /#2 other tool call in the reply: roll_dice/);
    assert.match(joined, /== #2 normal: delivered: added as a new message .*other tools: roll_dice/);
    assertNoBodies(st.internals.getLogEntries(), REPLY, USER_TEXT);
});

await test('debug log / clean-up changes are reported as lengths only', async () => {
    const st = await freshChat({ settings: { debug: true }, regexScripts: REGEX });
    await st.generateNonStreaming('normal', toolCallResponse(toolArgs(RAW_WITH_NOISE)));
    await st.settle();
    st.internals.flushSummary();
    const joined = st.internals.getLogEntries().join('\n');
    assert.match(joined, new RegExp(`${RAW_WITH_NOISE.length} -> ${REPLY.length} chars after clean-up`));
    assert.match(joined, /write_reply captured from the non-streaming response \(OpenAI-compatible\)/);
    assertNoBodies(st.internals.getLogEntries(), REPLY, USER_TEXT);
});

await test('debug log / error messages are masked', async () => {
    const st = await freshChat({ settings: { debug: true }, regexScripts: [[/./g, () => { throw new Error(`bad input "${REPLY}" here`); }]] });
    await st.generateNonStreaming('normal', toolCallResponse(toolArgs(REPLY)));
    await st.settle();
    const entries = st.internals.getLogEntries();
    assert.ok(entries.some(e => /\[x\] cleanUpMessage failed; writing the text as captured Error: \(details hidden: may contain text\)/.test(e)), entries.join('\n'));
    assertNoBodies(entries, REPLY);
    assert.equal(st.chat[1].mes, REPLY, 'still delivered');
});

await test('debug log / harmless error messages are kept', async () => {
    const st = await freshChat({ settings: { debug: true }, regexScripts: [[/./g, () => { throw new TypeError("Cannot read properties of undefined (reading 'mes')"); }]] });
    await st.generateNonStreaming('normal', toolCallResponse(toolArgs(REPLY)));
    await st.settle();
    assert.ok(st.internals.getLogEntries().some(e => e.includes("TypeError: Cannot read properties of undefined (reading 'mes')")));
});

await test('debug log / nothing recorded with debug off', async () => {
    const st = await freshChat();
    await st.generateStreaming('normal', toolCallStream(toolArgs(REPLY)));
    await st.settle();
    st.internals.flushSummary();
    assert.deepEqual(st.internals.getLogEntries(), []);
});

await test('debug log / problems are recorded even with debug off', async () => {
    const st = await freshChat({ stModules: false });
    const entries = st.internals.getLogEntries();
    const levels = st.internals.getLogLevels();
    assert.ok(levels.every(level => level === 'warn' || level === 'error'), levels.join(','));
    assert.ok(entries.some(e => /\[!\] cleanUpMessage is not available/.test(e)));
    assert.ok(entries.some(e => /\[x\] script\.js not loadable/.test(e)));
});

await test('debug log / keeps only the newest 300 entries', async () => {
    const st = await freshChat({ settings: { debug: true } });
    for (let i = 0; i < 70; i++) {
        await st.generateNonStreaming('normal', toolCallResponse(toolArgs(REPLY)));
    }
    await st.settle();
    assert.equal(st.internals.getLogEntries().length, 300);
});

await test('debug log / environment lines for copying', async () => {
    const st = await freshChat({ request: SECRET_PRESET });
    await st.generateNonStreaming('normal', toolCallResponse(toolArgs(REPLY)));
    const lines = st.internals.getEnvironmentLines().join('\n');
    assert.match(lines, /SillyTavern 1\.19\.0/);
    assert.match(lines, /settings: enabled=true, mode=required, salvage=true, preview=true, debug=false/);
    assert.match(lines, /last request: source=openai, model=gpt-test, non-streaming/);
    for (const value of Object.values(SECRET_PRESET)) {
        assert.ok(!lines.includes(String(value)), `preset value must not be in the environment lines: ${value}`);
    }
});

// ---- Requests from other extensions (SceneVault, ...) ----------------------

const FLAG = { tool_delivery: { caller: 'SceneVault' } };
const BASE_REQUEST = { chat_completion_source: 'openai', model: 'gpt-test', messages: [{ role: 'user', content: 'task' }] };

// Reads a streamed result (the generator function sendRequest returns) to the end.
async function readAll(result) {
    const texts = [];
    for await (const chunk of result()) texts.push(chunk.text);
    return texts;
}

function sentBody(st) {
    return st.serverRequests.at(-1).body;
}

await test('extension requests / public API', async () => {
    await createSillyTavern();
    assert.equal(globalThis.ToolDelivery.apiVersion, 1);
    assert.equal(globalThis.ToolDelivery.requestFlag, 'tool_delivery');
    assert.equal(globalThis.ToolDelivery.acceptsRequests(), true);
    await createSillyTavern({ settings: { enabled: false } });
    assert.equal(globalThis.ToolDelivery.acceptsRequests(), false);
});

await test('extension requests / unmarked requests are not touched', async () => {
    const st = await createSillyTavern();
    st.setServerReply(contentResponse(REPLY));
    const data = await st.service.sendRequest({ ...BASE_REQUEST, stream: false }, false);
    assert.equal(data.choices[0].message.content, REPLY);
    assert.ok(!('tools' in sentBody(st)));
    assert.ok(!('tool_delivery' in data));
});

await test('extension requests / non-streaming tool call comes back as text', async () => {
    const st = await freshChat();
    st.setServerReply(toolCallResponse(toolArgs(REPLY)));
    const data = await st.service.sendRequest({ ...BASE_REQUEST, ...FLAG, stream: false }, false);
    const body = sentBody(st);
    assert.ok(!('tool_delivery' in body), 'the mark is not sent to the server');
    assert.deepEqual(body.tools.map(t => t.function.name), ['write_reply']);
    assert.equal(body.tool_choice, 'required');
    assert.equal(data.choices[0].message.content, REPLY);
    assert.ok(!data.choices[0].message.tool_calls, 'the call is removed');
    assert.deepEqual(data.tool_delivery, { delivered: true, kind: 'complete', seen: true, forced: true });
    // Nothing is written into the chat.
    assert.equal(st.chat.length, 1);
    assertUserIntact(st);
});

await test('extension requests / non-streaming with extractData', async () => {
    const st = await createSillyTavern();
    st.setServerReply(toolCallResponse(toolArgs(REPLY)));
    const result = await st.service.sendRequest({ ...BASE_REQUEST, ...FLAG, stream: false }, true);
    assert.equal(result.content, REPLY);
    assert.equal(result.tool_delivery.delivered, true);
});

await test('extension requests / non-streaming Claude and Gemini shapes', async () => {
    const st = await createSillyTavern();
    st.setServerReply(claudeToolCallResponse(REPLY));
    const claude = await st.service.sendRequest({ ...BASE_REQUEST, ...FLAG, chat_completion_source: 'claude', model: 'claude-3-5-sonnet', stream: false }, false);
    assert.equal(sentBody(st).tool_choice, 'any');
    assert.equal(claude.content.filter(b => b.type === 'text').map(b => b.text).join(''), REPLY);
    assert.ok(!claude.content.some(b => b.type === 'tool_use'));
    st.setServerReply(geminiToolCallResponse(REPLY));
    const gemini = await st.service.sendRequest({ ...BASE_REQUEST, ...FLAG, chat_completion_source: 'makersuite', stream: false }, false);
    assert.equal(gemini.choices[0].message.content, REPLY);
    assert.equal(gemini.responseContent.parts.length, 0);
});

await test('extension requests / Claude with thinking is not forced', async () => {
    const st = await createSillyTavern();
    st.setServerReply(claudeToolCallResponse(REPLY));
    await st.service.sendRequest({ ...BASE_REQUEST, ...FLAG, chat_completion_source: 'claude', model: 'claude-opus-5', stream: false }, false);
    assert.equal(sentBody(st).tool_choice, 'auto');
});

await test('extension requests / plain text passes through', async () => {
    const st = await createSillyTavern();
    st.setServerReply(contentResponse(REPLY));
    const data = await st.service.sendRequest({ ...BASE_REQUEST, ...FLAG, stream: false }, false);
    assert.equal(data.choices[0].message.content, REPLY);
    assert.deepEqual(data.tool_delivery, { delivered: false, kind: null, seen: false, forced: true });
});

await test('extension requests / forced call modes', async () => {
    const st = await createSillyTavern({ settings: { forceMode: 'function' } });
    st.setServerReply(toolCallResponse(toolArgs(REPLY)));
    await st.service.sendRequest({ ...BASE_REQUEST, ...FLAG, stream: false }, false);
    assert.deepEqual(sentBody(st).tool_choice, { type: 'function', function: { name: 'write_reply' } });
    const auto = await createSillyTavern({ settings: { forceMode: 'auto' } });
    auto.setServerReply(toolCallResponse(toolArgs(REPLY)));
    await auto.service.sendRequest({ ...BASE_REQUEST, ...FLAG, stream: false }, false);
    assert.equal(sentBody(auto).tool_choice, 'auto');
});

await test('extension requests / streaming tool call comes back as text', async () => {
    const st = await freshChat();
    st.setServerReply(toolCallStream(toolArgs(REPLY)));
    const result = await st.service.sendRequest({ ...BASE_REQUEST, ...FLAG, stream: true }, false);
    const texts = await readAll(result);
    const body = sentBody(st);
    assert.ok(!('tool_delivery' in body));
    assert.deepEqual(body.tools.map(t => t.function.name), ['write_reply']);
    assert.equal(texts.at(-1), REPLY);
    assert.ok(texts.every(t => REPLY.startsWith(t)), 'every step is a prefix of the reply');
    assert.ok(texts.filter(Boolean).length > 3, 'the reply arrives step by step');
    assert.equal(st.chat.length, 1);
});

await test('extension requests / streaming cut off: text up to the cut', async () => {
    const st = await createSillyTavern();
    st.setServerReply(toolCallStream(toolArgs(REPLY)).slice(0, 6));
    const texts = await readAll(await st.service.sendRequest({ ...BASE_REQUEST, ...FLAG, stream: true }, false));
    assert.ok(texts.at(-1).length > 0);
    assert.ok(REPLY.startsWith(texts.at(-1)));
});

await test('extension requests / streaming connection error is passed on', async () => {
    const st = await createSillyTavern();
    st.setServerReply([...toolCallStream(toolArgs(REPLY)).slice(0, 4), STREAM_ERROR]);
    const result = await st.service.sendRequest({ ...BASE_REQUEST, ...FLAG, stream: true }, false);
    const seen = [];
    await assert.rejects(async () => {
        for await (const chunk of result()) seen.push(chunk.text);
    });
    assert.ok(seen.length > 0, 'chunks before the error were yielded');
});

await test('extension requests / streaming Claude and Gemini', async () => {
    const st = await createSillyTavern();
    st.setServerReply(claudeToolCallStream(toolArgs(REPLY)));
    let texts = await readAll(await st.service.sendRequest({ ...BASE_REQUEST, ...FLAG, chat_completion_source: 'claude', model: 'claude-3-5-sonnet', stream: true }, false));
    assert.equal(texts.at(-1), REPLY);
    st.setServerReply(geminiToolCallStream(REPLY, { leadingText: 'plain text before the call' }));
    texts = await readAll(await st.service.sendRequest({ ...BASE_REQUEST, ...FLAG, chat_completion_source: 'makersuite', stream: true }, false));
    assert.equal(texts.at(-1), REPLY);
    st.setServerReply(geminiMalformedStream(`Malformed function call: print(default_api.write_reply(text="${REPLY.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n')}"))`));
    texts = await readAll(await st.service.sendRequest({ ...BASE_REQUEST, ...FLAG, chat_completion_source: 'makersuite', stream: true }, false));
    assert.equal(texts.at(-1), REPLY);
});

await test('extension requests / streaming plain text passes through', async () => {
    const st = await createSillyTavern();
    st.setServerReply(contentStream(REPLY));
    const texts = await readAll(await st.service.sendRequest({ ...BASE_REQUEST, ...FLAG, stream: true }, false));
    assert.equal(texts.at(-1), REPLY);
    // Forced, but no call came: the plain text is given once, at the end.
    assert.ok(texts.slice(0, -1).every(t => t === ''), 'no plain text before the end');
});

await test('extension requests / streaming plain text step by step when not forced', async () => {
    const st = await createSillyTavern({ settings: { forceMode: 'auto' } });
    st.setServerReply(contentStream(REPLY));
    const texts = await readAll(await st.service.sendRequest({ ...BASE_REQUEST, ...FLAG, stream: true }, false));
    assert.equal(texts.at(-1), REPLY);
    assert.ok(texts.filter(Boolean).length > 3);
    assert.ok(texts.every(t => REPLY.startsWith(t)));
});

await test('extension requests / forced: text before the call is not passed on', async () => {
    const st = await createSillyTavern();
    const leading = { leadingText: 'plain text before the call' };
    for (const [source, chunks] of [
        ['makersuite', geminiToolCallStream(REPLY, leading)],
        ['cohere', cohereToolCallStream(toolArgs(REPLY), leading)],
        ['openai', [{ choices: [{ index: 0, delta: { content: leading.leadingText } }] }, ...toolCallStream(toolArgs(REPLY))]],
    ]) {
        st.setServerReply(chunks);
        const texts = await readAll(await st.service.sendRequest({ ...BASE_REQUEST, ...FLAG, chat_completion_source: source, stream: true }, false));
        assert.equal(texts.at(-1), REPLY, source);
        assert.ok(texts.every(t => REPLY.startsWith(t)), `${source}: every step is a prefix of the reply`);
    }
});

await test('extension requests / streaming Cohere', async () => {
    const st = await createSillyTavern();
    st.setServerReply(cohereToolCallStream(toolArgs(REPLY)));
    const texts = await readAll(await st.service.sendRequest({ ...BASE_REQUEST, ...FLAG, chat_completion_source: 'cohere', stream: true }, false));
    assert.equal(texts.at(-1), REPLY);
    assert.ok(texts.filter(Boolean).length > 3, 'the reply arrives step by step');
    assert.ok(texts.every(t => REPLY.startsWith(t)));
});

await test('extension requests / status on streamed chunks', async () => {
    const st = await createSillyTavern();
    st.setServerReply(toolCallStream(toolArgs(REPLY)));
    let last = null;
    for await (const chunk of (await st.service.sendRequest({ ...BASE_REQUEST, ...FLAG, stream: true }, false))()) last = chunk;
    assert.deepEqual(last.toolDelivery, { delivered: true, kind: 'complete', seen: true, forced: true });
});

await test('extension requests / cut off with salvage off: call seen, nothing delivered', async () => {
    const st = await createSillyTavern({ settings: { salvage: false } });
    st.setServerReply(toolCallStream(toolArgs(REPLY)).slice(0, 6));
    let last = null;
    for await (const chunk of (await st.service.sendRequest({ ...BASE_REQUEST, ...FLAG, stream: true }, false))()) last = chunk;
    assert.equal(last.text, '');
    assert.deepEqual(last.toolDelivery, { delivered: false, kind: null, seen: true, forced: true });
    st.setServerReply(toolCallResponse(toolArgs(REPLY).slice(0, 20)));
    const data = await st.service.sendRequest({ ...BASE_REQUEST, ...FLAG, stream: false }, false);
    assert.deepEqual(data.tool_delivery, { delivered: false, kind: null, seen: true, forced: true });
});

await test('extension requests / sent as they are when delivery is off', async () => {
    for (const options of [{ settings: { enabled: false } }, { chatCompletionSettings: { function_calling: false } }]) {
        const st = await createSillyTavern(options);
        st.setServerReply(contentResponse(REPLY));
        const data = await st.service.sendRequest({ ...BASE_REQUEST, ...FLAG, stream: false }, false);
        const body = sentBody(st);
        assert.ok(!('tool_delivery' in body), 'the mark is removed');
        assert.ok(!('tools' in body), 'no tools are added');
        assert.equal(data.choices[0].message.content, REPLY);
    }
});

await test('extension requests / a post-processing type without tools does not stop write_reply when there is no tool history', async () => {
    for (const type of ['none', 'strict', 'merge', 'semi', 'single']) {
        const st = await createSillyTavern({ settings: { debug: true } });
        st.setServerReply(toolCallResponse(toolArgs(REPLY)));
        const data = await st.service.sendRequest({ ...BASE_REQUEST, ...FLAG, stream: false, custom_prompt_post_processing: type }, false);
        const body = sentBody(st);
        assert.deepEqual(body.tools.map(t => t.function.name), ['write_reply'], type);
        assert.equal(body.custom_prompt_post_processing, type, 'the request keeps its own type');
        assert.equal(data.choices[0].message.content, REPLY);
    }
});

await test('schema / write_reply asks for scene_state, continuity, then text', async () => {
    const st = await createSillyTavern({ settings: { debug: true } });
    st.setServerReply(toolCallResponse(toolArgs(REPLY)));
    await st.service.sendRequest({ ...BASE_REQUEST, ...FLAG, stream: false, messages: [{ role: 'user', content: 'task' }] }, false);
    const params = sentBody(st).tools.find(t => t.function.name === 'write_reply').function.parameters;
    assert.deepEqual(Object.keys(params.properties), ['scene_state', 'continuity', 'text']);
    assert.deepEqual(params.properties.scene_state.enum, ['continuing']);
    assert.deepEqual(params.required, ['scene_state', 'continuity', 'text']);
});

await test('schema / only text reaches the chat', async () => {
    const st = await freshChat();
    const args = JSON.stringify({ scene_state: 'continuing', continuity: '夜の駅で別れた直後', text: REPLY });
    await st.generateNonStreaming('normal', toolCallResponse(args));
    await st.settle();
    assert.equal(st.chat[1].mes, REPLY);
    // The same arguments, streamed.
    const st2 = await freshChat();
    await st2.generateStreaming('normal', toolCallStream(args));
    await st2.settle();
    assert.equal(st2.chat[1].mes, REPLY);
    assertCleanHistory(st, 2);
    assert.equal(st.chat[1].mes, REPLY);
});

await test('extension requests / a profile\'s "None" (stored as \'none\') keeps write_reply, also with tool history', async () => {
    const st = await createSillyTavern({ settings: { debug: true } });
    st.setServerReply(toolCallResponse(toolArgs(REPLY)));
    const messages = [
        { role: 'user', content: 'task' },
        { role: 'assistant', content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'x', arguments: '{}' } }] },
        { role: 'tool', tool_call_id: 'c1', content: 'ok' },
    ];
    await st.service.sendRequest({ ...BASE_REQUEST, ...FLAG, stream: false, messages, custom_prompt_post_processing: 'none' }, false);
    assert.deepEqual(sentBody(st).tools.map(t => t.function.name), ['write_reply']);
    assert.equal(globalThis.ToolDelivery.lastRequest('SceneVault').writeReply, true);
});

await test('extension requests / with earlier tool calls, a post-processing type without tools is named as the reason', async () => {
    const st = await createSillyTavern({ settings: { debug: true } });
    st.setServerReply(contentResponse(REPLY));
    const messages = [
        { role: 'user', content: 'task' },
        { role: 'assistant', content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'x', arguments: '{}' } }] },
        { role: 'tool', tool_call_id: 'c1', content: 'ok' },
    ];
    await st.service.sendRequest({ ...BASE_REQUEST, ...FLAG, stream: false, messages, custom_prompt_post_processing: 'strict' }, false);
    assert.ok(!('tools' in sentBody(st)));
    assert.ok(st.internals.getLogEntries().some(l => /sent without write_reply \(Prompt Post-Processing "strict" removes tool calls/.test(l)));
    const last = globalThis.ToolDelivery.lastRequest('SceneVault');
    assert.equal(last.writeReply, false);
    assert.match(last.reason, /Prompt Post-Processing "strict"/);
    assert.equal(globalThis.ToolDelivery.lastRequest('Other'), null);
    st.setServerReply(toolCallResponse(toolArgs(REPLY)));
    await st.service.sendRequest({ ...BASE_REQUEST, ...FLAG, stream: false }, false);
    assert.deepEqual({ ...globalThis.ToolDelivery.lastRequest('SceneVault') }, { id: last.id + 1, writeReply: true, reason: null, retry: null });
});

await test('extension requests / function calling off is named as the reason', async () => {
    const st = await createSillyTavern({ settings: { debug: true }, chatCompletionSettings: { function_calling: false } });
    st.setServerReply(contentResponse(REPLY));
    await st.service.sendRequest({ ...BASE_REQUEST, ...FLAG, stream: false }, false);
    assert.ok(st.internals.getLogEntries().some(l => /sent without write_reply \(function calling is off \(Enable function calling/.test(l)));
});

await test('extension requests / a chat reply afterwards is still delivered', async () => {
    const st = await freshChat();
    st.setServerReply(toolCallStream(toolArgs('scene edits')));
    await readAll(await st.service.sendRequest({ ...BASE_REQUEST, ...FLAG, stream: true }, false));
    await st.generateStreaming('normal', toolCallStream(toolArgs(REPLY)));
    await st.settle();
    assertCleanHistory(st, 2);
    assert.equal(st.chat[1].mes, REPLY);
});

await test('extension requests / debug log holds no reply text', async () => {
    const st = await createSillyTavern({ settings: { debug: true } });
    st.setServerReply(toolCallStream(toolArgs(REPLY)));
    await readAll(await st.service.sendRequest({ ...BASE_REQUEST, ...FLAG, stream: true }, false));
    st.setServerReply(toolCallResponse(toolArgs(REPLY)));
    await st.service.sendRequest({ ...BASE_REQUEST, ...FLAG, stream: false }, false);
    const log = st.internals.getLogEntries().join('\n');
    assert.match(log, /request from SceneVault #1: delivered/);
    assert.match(log, /request from SceneVault #2: delivered/);
    for (const piece of ['こんにちは', '引用', 'task']) {
        assert.ok(!log.includes(piece), `log must not contain: ${piece}`);
    }
});

// ---- Verify & retry ---------------------------------------------------------

function lastChar(st) {
    return st.chat.filter(m => !m.is_user).at(-1);
}

await test('retry / streaming chat: plain text is not shown, the call on the next attempt is', async () => {
    const st = await freshChat();
    st.queueServerReplies(contentStream('plain text that would be blocked'), toolCallStream(toolArgs(REPLY)));
    await st.generateStreaming('normal', null, { viaFetch: true });
    await st.settle();
    assert.equal(st.serverRequests.length, 2);
    assert.equal(lastChar(st).mes, REPLY);
    assertCleanHistory(st, 2);
    assertUserIntact(st);
});

await test('retry / streaming: the first attempt is cut off at the first text', async () => {
    const st = await freshChat();
    st.queueServerReplies(contentStream('x'.repeat(200), 5), toolCallStream(toolArgs(REPLY)));
    await st.generateStreaming('normal', null, { viaFetch: true });
    await st.settle();
    assert.ok(st.servedChunks[0].length < 5, `served ${st.servedChunks[0].length} chunks of the plain attempt`);
});

await test('retry / non-streaming chat', async () => {
    const st = await freshChat();
    st.queueServerReplies(contentResponse('plain'), toolCallResponse(toolArgs(REPLY)));
    await st.generateNonStreaming('normal', null, { viaFetch: true });
    await st.settle();
    assert.equal(st.serverRequests.length, 2);
    assert.equal(lastChar(st).mes, REPLY);
});

await test('retry / empty (blocked) and error replies are retried', async () => {
    const st = await freshChat();
    st.queueServerReplies([], [{ error: { message: 'blocked' } }], toolCallStream(toolArgs(REPLY)));
    await st.generateStreaming('normal', null, { viaFetch: true });
    await st.settle();
    assert.equal(st.serverRequests.length, 3);
    assert.equal(lastChar(st).mes, REPLY);
    const ns = await freshChat();
    ns.queueServerReplies({ choices: [{ index: 0, finish_reason: 'content_filter', message: { role: 'assistant', content: '' } }] }, { code: 500, msg: 'Server exception' }, toolCallResponse(toolArgs(REPLY)));
    await ns.generateNonStreaming('normal', null, { viaFetch: true });
    await ns.settle();
    assert.equal(ns.serverRequests.length, 3);
    assert.equal(lastChar(ns).mes, REPLY);
});

await test('retry / gives up after the limit and passes the last reply on', async () => {
    const st = await freshChat({ settings: { retryMax: 2 } });
    st.setServerReply(contentStream('plain text'));
    await st.generateStreaming('normal', null, { viaFetch: true });
    await st.settle();
    assert.equal(st.serverRequests.length, 3, 'first attempt + 2 resends');
    assert.equal(lastChar(st).mes, 'plain text');
});

await test('retry / HTTP errors (4xx, 5xx) are not retried', async () => {
    for (const httpStatus of [401, 503]) {
        const st = await freshChat();
        st.queueServerReplies({ httpStatus, body: { error: { message: 'error' } } }, toolCallResponse(toolArgs(REPLY)));
        const response = await st.service.sendRequest({ ...BASE_REQUEST, ...FLAG, stream: false }, false).catch(e => e);
        assert.ok(response instanceof Error, String(httpStatus));
        assert.equal(st.serverRequests.length, 1, String(httpStatus));
    }
});

await test('retry / off: setting off, Auto mode, or no write_reply in the request', async () => {
    for (const settings of [{ retry: false }, { forceMode: 'auto' }]) {
        const st = await freshChat({ settings });
        st.queueServerReplies(contentStream('plain'), toolCallStream(toolArgs(REPLY)));
        await st.generateStreaming('normal', null, { viaFetch: true });
        await st.settle();
        assert.equal(st.serverRequests.length, 1, JSON.stringify(settings));
        assert.equal(lastChar(st).mes, 'plain');
    }
    const st = await freshChat();
    st.queueServerReplies(contentStream('continued'), toolCallStream(toolArgs(REPLY)));
    st.addCharMessage('start');
    await st.generateStreaming('continue', null, { viaFetch: true });
    assert.equal(st.serverRequests.length, 1, 'continue carries no tools');
});

await test('retry / reasoning does not count as text', async () => {
    const st = await freshChat();
    const thinking = { choices: [{ index: 0, delta: { reasoning_content: 'thinking about it' } }] };
    st.queueServerReplies([thinking, ...toolCallStream(toolArgs(REPLY))]);
    await st.generateStreaming('normal', null, { viaFetch: true });
    await st.settle();
    assert.equal(st.serverRequests.length, 1);
    assert.equal(lastChar(st).mes, REPLY);
    const gemini = await geminiChat();
    gemini.addUserMessage(USER_TEXT);
    gemini.queueServerReplies([{ candidates: [{ content: { role: 'model', parts: [{ text: 'a thought', thought: true }] } }] }, ...geminiToolCallStream(REPLY)]);
    await gemini.generateStreaming('normal', null, { viaFetch: true });
    await gemini.settle();
    assert.equal(gemini.serverRequests.length, 1);
    assert.equal(lastChar(gemini).mes, REPLY);
});

await test('retry / Gemini, Claude, Cohere calls pass on the first attempt', async () => {
    const st = await createSillyTavern();
    for (const [source, chunks] of [
        ['makersuite', geminiToolCallStream(REPLY)],
        ['claude', claudeToolCallStream(toolArgs(REPLY))],
        ['cohere', cohereToolCallStream(toolArgs(REPLY))],
    ]) {
        const before = st.serverRequests.length;
        st.setServerReply(chunks);
        const texts = await readAll(await st.service.sendRequest({ ...BASE_REQUEST, ...FLAG, chat_completion_source: source, model: source === 'claude' ? 'claude-3-5-sonnet' : 'm', stream: true }, false));
        assert.equal(texts.at(-1), REPLY, source);
        assert.equal(st.serverRequests.length - before, 1, `${source}: no resend`);
    }
});

await test('retry / requests from other extensions are retried too', async () => {
    const st = await createSillyTavern();
    st.queueServerReplies(geminiTextStream('plain'), geminiToolCallStream(REPLY));
    const texts = await readAll(await st.service.sendRequest({ ...BASE_REQUEST, ...FLAG, chat_completion_source: 'makersuite', stream: true }, false));
    assert.equal(texts.at(-1), REPLY);
    assert.ok(!texts.includes('plain'));
    assert.equal(st.serverRequests.length, 2);
    st.queueServerReplies(contentResponse('plain'), toolCallResponse(toolArgs(REPLY)));
    const data = await st.service.sendRequest({ ...BASE_REQUEST, ...FLAG, stream: false }, false);
    assert.equal(data.choices[0].message.content, REPLY);
});

await test('retry / Stop while waiting ends the request without resending', async () => {
    const st = await createSillyTavern();
    st.setServerReply(contentStream('plain text'));
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(globalThis.fetch('/api/backends/chat-completions/generate', {
        method: 'POST', signal: controller.signal,
        body: JSON.stringify({ ...BASE_REQUEST, stream: true, tools: [{ type: 'function', function: { name: 'write_reply' } }] }),
    }));
    assert.ok(st.serverRequests.length <= 1);
});

await test('retry / Stop while a stream is held back: no resend, the abort is passed on', async () => {
    const st = await freshChat();
    const thinking = { choices: [{ index: 0, delta: { reasoning_content: 'thinking' } }] };
    const controller = new AbortController();
    const body = JSON.stringify({ ...BASE_REQUEST, stream: true, tools: [{ type: 'function', function: { name: 'write_reply' } }] });
    st.queueServerReplies([thinking, { delayMs: 200 }, ...contentStream('plain')], toolCallStream(toolArgs(REPLY)));
    const before = st.serverRequests.length;
    const pending = globalThis.fetch('/api/backends/chat-completions/generate', { method: 'POST', body, signal: controller.signal });
    setTimeout(() => controller.abort(), 50);
    await assert.rejects(pending, error => error?.name === 'AbortError');
    await new Promise(r => setTimeout(r, 300));
    assert.equal(st.serverRequests.length - before, 1, 'nothing sent after Stop');
});

await test('retry / log: resends recorded without text', async () => {
    const st = await freshChat({ settings: { debug: true } });
    st.queueServerReplies(contentStream('SECRET PLAIN TEXT'), toolCallStream(toolArgs(REPLY)));
    await st.generateStreaming('normal', null, { viaFetch: true });
    await st.settle();
    st.internals.flushSummary();
    const joined = st.internals.getLogEntries().join('\n');
    assert.match(joined, /plain text instead of a call \(openai\) \[events \d+.*\]; sending again \(1\/3\)/);
    assert.match(joined, /write_reply call came on attempt 2/);
    assert.ok(!joined.includes('SECRET PLAIN TEXT'));
    assert.match(st.internals.getEnvironmentLines().join('\n'), /retry=true \(max 3\)/);
});

await test('retry / log: what each failed attempt brought, never its text', async () => {
    const st = await freshChat({ settings: { debug: true, retryMax: 3 } });
    const SECRET = 'SECRET THOUGHT TEXT';
    const blocked = [
        { choices: [{ index: 0, delta: { role: 'assistant', reasoning_content: SECRET } }] },
        { choices: [{ index: 0, delta: { content: '' }, finish_reason: 'content_filter' }] },
        { usage: { completion_tokens: 900, completion_tokens_details: { reasoning_tokens: 840 } }, credits_consumed: 0.04 },
    ];
    const geminiBlocked = [
        { candidates: [{ content: { role: 'model', parts: [{ text: SECRET, thought: true }] } }] },
        { candidates: [{ content: { role: 'model', parts: [] }, finishReason: 'PROHIBITED_CONTENT' }], usageMetadata: { candidatesTokenCount: 0, thoughtsTokenCount: 120 } },
    ];
    // Kie.ai: an error body (HTTP 200) instead of a stream.
    const kieError = { rawBody: '{"code":500,"msg":"Server exception, please try again later"}' };
    st.queueServerReplies(blocked, geminiBlocked, kieError, toolCallStream(toolArgs(REPLY)));
    await st.generateStreaming('normal', null, { viaFetch: true });
    await st.settle();
    st.internals.flushSummary();
    const joined = st.internals.getLogEntries().join('\n');
    assert.match(joined, /no call \(empty or blocked\) \(openai\) \[events 3, finish content_filter, reasoning 19 chars, output tokens 900 \(reasoning 840\), credits 0\.04, fields /);
    assert.match(joined, /fields [^\n]*choices\[\]\.delta\.reasoning_content/);
    assert.match(joined, /finish PROHIBITED_CONTENT, reasoning 19 chars, output tokens 0 \(reasoning 120\)/);
    assert.match(joined, /not a stream \(JSON body\).*error code 500: Server exception/);
    assert.ok(!joined.includes(SECRET), 'no reasoning text in the log');
    assert.equal(lastChar(st).mes, REPLY);
});

await test('retry / log: giving up describes the last attempt', async () => {
    const st = await freshChat({ settings: { debug: true, retryMax: 1 } });
    const blocked = [{ choices: [{ index: 0, delta: { content: '' }, finish_reason: 'content_filter' }] }, { usage: { completion_tokens: 50 }, credits_consumed: 0.02 }];
    st.queueServerReplies(blocked, blocked);
    await st.generateStreaming('normal', null, { viaFetch: true });
    await st.settle();
    st.internals.flushSummary();
    const joined = st.internals.getLogEntries().join('\n');
    assert.match(joined, /no call \(empty or blocked\) \(openai\) \[events 2, finish content_filter.*\]; gave up after 1 resend\(s\) for no call and 0 for connection errors/);
    assert.equal(st.serverRequests.length, 2);
});

const KIE_ERROR = { rawBody: '{"code":500,"msg":"Network error, please try again later."}' };

await test('retry / extension stream: when it gives up, the caller gets what the attempts came back with', async () => {
    const st = await createSillyTavern({ settings: { debug: true, retryMax: 1 } });
    const blocked = [{ choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }] }, { choices: [{ index: 0, delta: {}, finish_reason: 'content_filter' }], usage: { completion_tokens: 0, completion_tokens_details: { reasoning_tokens: 4745 } }, credits_consumed: 4.86 }];
    st.queueServerReplies(KIE_ERROR, blocked, blocked);
    const chunks = [];
    for await (const chunk of (await st.service.sendRequest({ ...BASE_REQUEST, ...FLAG, stream: true }, false))()) chunks.push(chunk);
    assert.equal(st.serverRequests.length, 3);
    for (const r of st.serverRequests) assert.equal(r.body.tool_choice, 'required');
    const status = chunks.at(-1).toolDelivery;
    assert.equal(status.delivered, false);
    assert.equal(status.retry.attempts, 3);
    assert.deepEqual([...status.retry.last.finish], ['content_filter']);
    assert.equal(status.retry.last.outputTokens, 0);
    assert.equal(status.retry.last.reasoningTokens, 4745);
    assert.match(status.retry.history[0].errors[0], /code 500: Network error/);
    assert.deepEqual(globalThis.ToolDelivery.lastRequest('SceneVault').retry, status.retry);
});

await test('retry / extension stream: the caller learns the attempts before the call, with seconds and waits', async () => {
    const st = await createSillyTavern({ settings: { debug: true } });
    st.queueServerReplies(KIE_ERROR, contentStream('plain'), toolCallStream(toolArgs(REPLY)));
    const chunks = [];
    for await (const chunk of (await st.service.sendRequest({ ...BASE_REQUEST, ...FLAG, stream: true }, false))()) chunks.push(chunk);
    assert.equal(chunks.at(-1).text, REPLY);
    assert.ok(!('retry' in chunks.at(-1).toolDelivery), 'delivered: no give-up report on the chunks');
    const retry = globalThis.ToolDelivery.lastRequest('SceneVault').retry;
    assert.equal(retry.attempts, 3);
    assert.equal(retry.delivered, true);
    assert.equal(retry.history.length, 2);
    assert.equal(typeof retry.history[0].seconds, 'number');
    assert.equal(retry.history[0].waitSeconds, 0.001);
    assert.equal(retry.history[1].verdict, 'text');
    assert.ok(!('waitSeconds' in retry.history[1]));

    st.setServerReply(toolCallStream(toolArgs(REPLY)));
    for await (const chunk of (await st.service.sendRequest({ ...BASE_REQUEST, ...FLAG, stream: true }, false))()) void chunk;
    assert.deepEqual({ ...globalThis.ToolDelivery.lastRequest('SceneVault').retry, history: [] }, { attempts: 1, delivered: true, history: [] });
});

await test('retry / connection errors: waits, keeps tool_choice, then the call comes', async () => {
    const st = await freshChat({ settings: { debug: true } });
    st.queueServerReplies(KIE_ERROR, KIE_ERROR, toolCallStream(toolArgs(REPLY)));
    await st.generateStreaming('normal', null, { viaFetch: true });
    await st.settle();
    assert.equal(st.serverRequests.length, 3);
    assert.equal(st.serverRequests[0].body.tool_choice, 'required');
    assert.equal(st.serverRequests[1].body.tool_choice, 'required', 'first resend unchanged');
    assert.equal(st.serverRequests[2].body.tool_choice, 'required', 'tool_choice is never dropped');
    assert.deepEqual(st.serverRequests[2].body.tools.map(t => t.function.name), ['write_reply'], 'write_reply stays');
    assert.equal(lastChar(st).mes, REPLY);
    st.internals.flushSummary();
    const joined = st.internals.getLogEntries().join('\n');
    assert.match(joined, /connection error before generating \(openai\) \[.*error code 500: Network error.*\]; sending again in 0\.001s \(connection error 1\/4\)/);
    assert.match(joined, /sending again in 0\.001s \(connection error 2\/4\)/);
    assert.doesNotMatch(joined, /without tool_choice/);
});

await test('retry / connection errors have their own budget', async () => {
    const st = await freshChat({ settings: { retryMax: 1 } });
    st.queueServerReplies(KIE_ERROR, KIE_ERROR, contentStream('plain'), toolCallStream(toolArgs(REPLY)));
    await st.generateStreaming('normal', null, { viaFetch: true });
    await st.settle();
    assert.equal(st.serverRequests.length, 4);
    assert.equal(lastChar(st).mes, REPLY);
    // Non-streaming too.
    const ns = await freshChat({ settings: { retryMax: 1 } });
    ns.queueServerReplies({ code: 500, msg: 'Network error' }, toolCallResponse(toolArgs(REPLY)));
    await ns.generateNonStreaming('normal', null, { viaFetch: true });
    await ns.settle();
    assert.equal(ns.serverRequests.length, 2);
    assert.equal(lastChar(ns).mes, REPLY);
});

await test('retry / connection errors: gives up after 4 resends, passes the error on', async () => {
    const st = await freshChat();
    st.queueServerReplies(KIE_ERROR, KIE_ERROR, KIE_ERROR, KIE_ERROR, KIE_ERROR, toolCallStream(toolArgs(REPLY)));
    await st.generateStreaming('normal', null, { viaFetch: true });
    await st.settle();
    assert.equal(st.serverRequests.length, 5);
});

await test('retry / an error after generating counts as no call', async () => {
    const st = await freshChat({ settings: { debug: true, retryMax: 1 } });
    const failedAfterThinking = [{ choices: [{ index: 0, delta: { reasoning_content: 'thinking' } }] }, { error: { message: 'stream failed' } }];
    st.queueServerReplies(failedAfterThinking, failedAfterThinking);
    await st.generateStreaming('normal', null, { viaFetch: true });
    await st.settle();
    assert.equal(st.serverRequests.length, 2, 'no-call budget (1), not the connection error budget');
    assert.ok(st.serverRequests.every(r => r.body.tool_choice === 'required'));
});

await test('retry / Stop during the wait: nothing more is sent', async () => {
    const st = await createSillyTavern({ errorRetryDelays: [300, 300, 300, 300] });
    st.queueServerReplies(KIE_ERROR, toolCallStream(toolArgs(REPLY)));
    const controller = new AbortController();
    const body = JSON.stringify({ ...BASE_REQUEST, stream: true, tool_choice: 'required', tools: [{ type: 'function', function: { name: 'write_reply' } }] });
    const pending = globalThis.fetch('/api/backends/chat-completions/generate', { method: 'POST', body, signal: controller.signal });
    setTimeout(() => controller.abort(), 100);
    await assert.rejects(pending, error => error?.name === 'AbortError');
    await new Promise(r => setTimeout(r, 400));
    assert.equal(st.serverRequests.length, 1);
});

await test('version / EXTENSION_VERSION matches manifest.json', async () => {
    const st = await createSillyTavern();
    const manifest = JSON.parse(fs.readFileSync(new URL('../manifest.json', import.meta.url), 'utf8'));
    assert.equal(st.internals.EXTENSION_VERSION, manifest.version);
});

// ---- Report --------------------------------------------------------------

let failed = 0;
for (const r of results) {
    if (r.ok) {
        console.log(`PASS  ${r.name}`);
    } else {
        failed++;
        console.log(`FAIL  ${r.name}\n      ${r.error?.message?.split('\n')[0]}`);
    }
}
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exitCode = failed ? 1 : 0;
