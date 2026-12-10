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
import {
    createSillyTavern, STREAM_ERROR, toolArgs, toolCallStream, contentStream,
    toolCallResponse, contentResponse, mixedToolCallStream, mixedToolCallResponse,
} from './st-sim.mjs';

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
    assert.deepEqual(st.lastRequest.tool_choice, { type: 'function', function: { name: 'write_reply' } });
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
    ];
    for (const [raw, text, complete] of cases) {
        const result = parse(raw);
        assert.ok(result, `should parse: ${JSON.stringify(raw)}`);
        assert.equal(result.text, text, `text for ${JSON.stringify(raw)}`);
        assert.equal(result.complete, complete, `complete flag for ${JSON.stringify(raw)}`);
    }
    for (const raw of ['', '   ', '{"other":"x"}', '{"other":"x', 'not json', '{"text":123}', null, undefined]) {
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
