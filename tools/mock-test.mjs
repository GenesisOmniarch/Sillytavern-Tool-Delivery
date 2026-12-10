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
    toolCallResponse, contentResponse,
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
