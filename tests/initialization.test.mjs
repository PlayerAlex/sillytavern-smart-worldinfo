import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as settle } from 'node:timers/promises';
import { makeHost } from './host.mjs';

const entry = (uid, comment, content, extra = {}) => ({ world: '星河', uid, comment, content, key: [comment], ...extra });
const vow = '小雨和我在月桂树下交换了婚戒';
const bond = '小雪远渡星海时，由我担任她的灵潮之锚';
const couple = { id: 0, owner: '小雨', role: '爱人', quote: vow };
const speaker = name => [{ mes: '我的爱人呢？', name, is_user: false }];
const selected = map => [...map.values()].map(e => e.comment);
async function setup(options = {}) {
    const h = await makeHost({ initializeRelations: true, ...options });
    h.entries = [entry(1, '白露', vow + '。')];
    h.answer = async () => JSON.stringify([couple]);
    return h;
}

test('only opt-in creation events initialize; no generation, preview, reroll, switch or old AI flag can call a model', async () => {
    for (const opt of [{ initializeRelations: undefined, characterOverrides: { tester: 'ai_only' } },
        { initializeRelations: false }, { enabled: false }, { maxEntries: 0 }]) {
        const h = await setup(opt);
        h.emit('created');
        h.emit('groupCreated');
        await settle();
        assert.equal(h.calls.length, 0);
    }
    const h = await setup();
    h.changeChat('old');
    assert.equal((await h.scan(speaker('小雨'))).size, 0);
    assert.equal(h.calls.length, 0);
    h.changeChat('new');
    h.emit('created');
    h.emit('created');
    await settle();
    assert.equal(h.calls.length, 1);
    for (const options of [{}, { recurse: true }, { trigger: 'regenerate' }, { dry: true }]) {
        const result = await h.scan(speaker('小雨'), options);
        assert.deepEqual(selected(result), ['白露']);
        assert.equal(result.get('星河.1').content, `【白露】\n${vow}。`);
    }
    const box = {};
    h.ui.renderRows(box, h.ui.lastScan.selected);
    assert.match(box.innerHTML, /AI 初始化/);
    assert.ok(box.innerHTML.includes(vow));
    assert.equal((await h.ui.testRecall('小雨的爱人呢？')).selected.length, 1);
    assert.equal((await h.scan(speaker('小雪'))).size, 0);
    h.changeChat('old');
    assert.equal((await h.scan(speaker('小雨'))).size, 0);
    h.changeChat('new');
    assert.equal((await h.scan(speaker('小雨'))).size, 1);
    assert.equal(h.calls.length, 1);
    assert.equal(h.saves + h.requests, 0);
});

test('one bounded request contains visible settings only and can add a previously unseen title in a group', async () => {
    const h = await setup();
    h.groupId = 'team';
    h.chat = [{ mes: '聊天隐私' }];
    h.entries[0].content += '<think>推理隐私</think><recall>AM0005回忆隐私</recall><!--注释隐私-->{{lastMessage}}';
    h.entries.push(entry(2, '晨星', bond + '。'), entry(3, '远山', '章节隐私', { key: ['AM0001'] }),
        entry(4, '禁用', '禁用隐私', { disable: true }), entry(5, '总结条目3', '数据库隐私'),
        entry(6, '私人', '过滤隐私', { characterFilter: { names: ['other'] } }),
        entry(7, '世界规则', '常驻隐私'), entry(8, '【秘密】编辑备注', '编辑隐私'),
        entry(9, '云河', '正文隐私', { group: 'a' }));
    h.answer = async () => JSON.stringify([couple, { id: 1, owner: '小雪', role: '灵潮之锚', quote: bond }]);
    h.emit('groupCreated');
    await settle();
    assert.equal(h.calls.length, 1);
    const request = JSON.stringify(h.calls[0]);
    assert.ok(request.includes(bond));
    assert.doesNotMatch(request, /隐私|AM000|编辑备注|lastMessage|\{\{|星河/);
    const result = await h.scan([{ mes: '我的灵潮之锚呢？', name: '小雪', is_user: false }]);
    assert.deepEqual(Array.from(h.ui.lastScan.selected, r => r.title), ['晨星']);
    assert.equal(result.get('星河.2').content, `【晨星】\n${bond}。`);
    assert.doesNotMatch([...h.storage.values()].join(''), /交换了婚戒|星海时|隐私/);
    h.groupId = 'another';
    assert.equal((await h.scan(speaker('小雨'))).has('星河.1'), false);
});

test('fabricated, unrelated, negated and reversed evidence is rejected even when the response is valid JSON', async () => {
    for (const [text, fact] of [
        [vow, { id: 9 }], [vow, { quote: '小雨和我结婚了' }], [vow, { owner: '小雪' }], [vow, { role: '母亲' }],
        ['小雨和我在街上散步', {}], ['我和小雨曾经是恋人，现已分手', {}],
        ['我暗恋小雨，她已有爱人', {}], ['小雨和我没有交换婚戒', { quote: '小雨和我' }],
        ['我不是小雨的爱人', { quote: '是小雨的爱人' }], ['小雨是我的母亲', { role: '母亲' }],
        ['小雨雪和我交换了婚戒', {}], ['我和小雨的姐姐交换了婚戒', {}],
    ]) {
        const h = await setup();
        h.entries[0].content = text + '。';
        h.answer = async () => JSON.stringify([{ ...couple, quote: text, ...fact }]);
        h.emit('created');
        await settle();
        const input = fact.owner || '小雨';
        const query = fact.role === '母亲' ? '我妈妈呢？' : '我的爱人呢？';
        assert.equal((await h.scan([{ mes: query, name: input, is_user: false }])).size, 0, text);
    }
});

test('cached suggestions still require the same profile, character, persona, eligibility and budget', async () => {
    const h = await setup();
    h.emit('created');
    await settle();
    const run = opts => h.scan(speaker('小雨'), opts).then(m => m.has('星河.1'));
    assert.ok(await run());
    assert.ok(!await run({ budget: { overflowed: true } }));
    assert.ok(!await run({ timedEffects: { isEffectActive: t => t === 'cooldown' } }));
    h.user = '别人';
    assert.ok(!await run());
    h.user = '林夏';
    h.char = 'other';
    assert.ok(!await run());
    h.char = 'tester';
    h.entries[0].content = vow.replace('小雨', '小雪') + '。';
    h.emit('edited');
    assert.ok(!await run());
    assert.equal(h.calls.length, 1);
});

test('a pending request never blocks scanning or attaches a late answer to another chat', async () => {
    const h = await setup();
    const { promise, resolve } = Promise.withResolvers();
    h.answer = () => promise;
    assert.equal(h.emit('created'), undefined);
    await settle();
    assert.equal(h.calls.length, 1);
    assert.equal((await h.scan(speaker('小雨'))).size, 0);
    h.changeChat('other');
    resolve(JSON.stringify([couple]));
    await settle();
    assert.equal((await h.scan(speaker('小雨'))).size, 0);
    assert.equal(h.calls.length, 1);
});

test('wait for an imported card’s embedded book to be linked before using the single initialization request', async () => {
    const h = await setup();
    h.card = { name: '旅人', data: { character_book: { name: '星河' }, extensions: {} } };
    h.emit('created');
    await settle();
    assert.equal(h.calls.length, 0);
    h.card.data.extensions.world = '另一本书';
    h.emit('cardEdited');
    await settle();
    assert.equal(h.calls.length, 0);
    h.card.data.extensions.world = '星河';
    h.emit('cardEdited');
    h.emit('cardEdited');
    await settle();
    assert.equal(h.calls.length, 1);
    assert.deepEqual(selected(await h.scan(speaker('小雨'))), ['白露']);
    h.changeChat('old');
    h.emit('cardEdited');
    await settle();
    assert.equal(h.calls.length, 1);
});

test('a full or empty batch never causes extra requests and persisted facts are verified on reload', async () => {
    const h = await setup();
    h.maxContext = 1850;
    for (let n = 2; n < 40; n++) h.entries.push(entry(n, '苏' + String.fromCharCode(0x6100 + n), vow + '。'));
    h.emit('created');
    await settle();
    assert.equal(h.calls.length, 1);
    assert.ok(h.calls[0].prompt.length <= 450);
    const next = await setup();
    next.storage = h.storage;
    next.emit('created');
    await settle();
    assert.equal(next.calls.length, 0);
    assert.deepEqual(selected(await next.scan(speaker('小雨'))), ['白露']);
    next.entries[0].comment = '同名';
    assert.equal((await next.scan(speaker('小雨'))).size, 0);
    next.changeChat('empty');
    next.entries = [entry(1, '秋水', '<think>小雨和我结婚</think>'), entry(2, '春山', vow, { key: ['AM0001'] })];
    next.settings.smartWorldInfo.acuProtect = false;
    next.emit('created');
    await settle();
    assert.equal(next.calls.length, 0);
});

test('model failure or malformed output preserves local recall and never retries on a message', async () => {
    for (const answer of [async () => { throw Error('offline'); }, async () => 'not JSON', async () => '{}']) {
        const h = await setup();
        h.entries.push(entry(2, '小满', '我是小雨的妈妈。'));
        h.answer = answer;
        h.emit('created');
        await settle();
        assert.deepEqual(selected(await h.scan(['小雨的妈妈呢？'])), ['小满']);
        assert.equal((await h.scan(speaker('小雨'))).size, 0);
        assert.equal(h.calls.length, 1);
    }
});

test('a real quotation must attribute the relationship and the action to this pair', async () => {
    for (const [quote, role, prefix = ''] of [
        ['我的姐姐是小雨的母亲', '母亲'], ['我是小雨的母亲的朋友', '母亲'],
        ['我跟小雨谈起了小雪的母亲', '母亲'], ['小雨找我谈了她的母亲', '母亲'],
        ['我和小雨参加了小雪的结婚典礼', '爱人'], ['我和小雨约好等明年再结婚', '爱人'],
        ['我和小雨商量了结婚的事', '爱人'], ['我和小雨在教堂举行了假婚礼', '爱人'],
        ['我的灵潮之锚就是小雨', '灵潮之锚'], ['小雨是我的灵潮之锚', '灵潮之锚'],
        ['小雨是我唯一的灵潮之锚', '灵潮之锚'], ['我和小雨的姐姐在北境结为道侣', '道侣'],
        ['我是小雨的未婚妻', '爱人'], ['我和小雨结婚后已经离婚', '爱人'],
        ['我是小雨的母亲', '母亲', '性别：男\n'],
    ]) {
        const h = await setup();
        h.entries[0].content = prefix + quote + '。';
        h.answer = async () => JSON.stringify([{ ...couple, quote, role }]);
        h.emit('created');
        await settle();
        const result = await h.scan([{ mes: `我的${role}呢？`, name: '小雨', is_user: false }]);
        assert.equal(result.size, 0, quote);
    }
});

test('a structured identity and a pair of adjacent sentences support unfamiliar roles and partners', async () => {
    const h = await setup();
    h.entries = [
        entry(1, '白露', '姓名：白露\n身份：小雨的海渊之钥。\n外貌：银色长发。'),
        entry(2, '雨落', '与{{user}}在三百年前缔结永恒血契。此后始终以彼此唯一伴侣的身份生活。'),
        entry(3, '雪霁', '她与小雪在寒潭边结为道侣。'),
        entry(4, '微明', '她与小雨缔结了血契。次日小雪和别人结为夫妻。'),
    ];
    h.answer = async () => JSON.stringify([
        { id: 0, line: 0, owner: '小雨', role: '海渊之钥' },
        { id: 1, line: 0, owner: '主角', role: '爱人' },
        { id: 2, line: 0, owner: '小雪', role: '道侣' },
        { id: 3, line: 0, owner: '小雨', role: '爱人' },
        { id: 3, line: 100, owner: '小雨', role: '海渊之钥' },
    ]);
    h.emit('created');
    await settle();
    assert.equal(h.calls.length, 1);
    assert.doesNotMatch(h.calls[0].prompt, /银色长发|\{\{/);
    const run = (name, mes) => h.scan([{ name, mes, is_user: false }]).then(selected);
    assert.deepEqual(await run('小雨', '我的海渊之钥呢？'), ['白露']);
    assert.deepEqual(await run('小雪', '我的海渊之钥呢？'), []);
    assert.deepEqual(await run('小雪', '我的道侣呢？'), ['雪霁']);
    assert.deepEqual(await run('小雨', '我的爱人呢？'), []);
    const result = await h.scan(['我的爱人呢？']);
    assert.deepEqual(selected(result), ['雨落']);
    assert.match(result.get('星河.2').content, /与林夏在三百年前/);
    assert.match(h.ui.lastScan.selected[0].hit.proof.profile[0], /血契。此后.*伴侣/);
    assert.equal(h.calls.length, 1);
});

test('switching away and back invalidates a pending request even with the panel closed', async () => {
    const h = await setup();
    const { promise, resolve } = Promise.withResolvers();
    h.answer = () => promise;
    h.emit('created');
    await settle();
    h.changeChat('elsewhere');
    h.changeChat('test');
    resolve(JSON.stringify([couple]));
    await settle();
    assert.equal(h.storage.size, 0);
    assert.equal((await h.scan(speaker('小雨'))).size, 0);
    assert.equal(h.calls.length, 1);
});

test('removing the public name key invalidates a suggestion even if the title and text stay the same', async () => {
    const h = await setup();
    h.emit('created');
    await settle();
    assert.deepEqual(selected(await h.scan(speaker('小雨'))), ['白露']);
    h.entries[0].key = ['其他称呼'];
    assert.deepEqual(selected(await h.scan(speaker('小雨'))), []);
    assert.equal(h.calls.length, 1);
});

test('a name confirmed in the visible body can qualify a categorized profile, never the private annotation', async () => {
    const h = await setup();
    h.entries = [
        entry(1, '【人物】白露<!--编辑隐私-->', `姓名：白露\n${vow}。`, { key: ['白露'] }),
        entry(2, '【人物】千山', '姓名：别人\n我和小雪相恋多年。'),
        entry(3, '【人物】晓岚', '<!--姓名：晓岚-->\n我和小雪相恋多年。', { key: ['晓岚'] }),
        entry(4, '云起', '我和小雪相恋多年。', { constant: true }),
        entry(5, '海月', '我和小雪相恋多年。', { key: ['AM0001', '海月'] }),
        entry(6, '白石', '我和小雪相恋多年。', { content: '我和小雪相恋多年。', comment: '白石<!--ACU_AGENT_WORLDBOOK_TAKEOVER_META_START-->' }),
    ];
    h.emit('created');
    await settle();
    assert.equal(h.calls.length, 1);
    assert.deepEqual(JSON.parse(h.calls[0].prompt), [{ id: 0, name: '白露', lines: [vow] }]);
    const result = await h.scan(speaker('小雨'));
    assert.equal(result.size, 1);
    assert.equal(result.get('星河.1').content, `姓名：白露\n${vow}。`);
});

test('the prompt budget and reply limit follow the active connection, without calling a remote tokenizer', async () => {
    const h = await setup();
    h.promptLimit = 240;
    h.emit('created');
    await settle();
    assert.equal(h.calls.length, 0);
    h.changeChat('new');
    h.promptLimit = 4096;
    h.responseLimit = 200;
    h.emit('created');
    await settle();
    assert.equal(h.calls.length, 1);
    assert.match(h.calls[0].systemPrompt, /最多返回 5 条/);
});

test('a pending embedded book must actually exist and a fresh speaker must own a narrative title', async () => {
    const h = await setup();
    h.card = { name: '旅人', data: { character_book: { name: '群星' }, extensions: { world: '群星' } } };
    h.worlds = ['其他'];
    h.entries = [entry(1, '白露', '她在远征中成为小雨的星海之钥。', { world: '群星' })];
    h.answer = async () => JSON.stringify([{ id: 0, line: 0, owner: '小雨', role: '星海之钥' }]);
    h.emit('created');
    h.emit('cardEdited');
    await settle();
    assert.equal(h.calls.length, 0);
    h.worlds.push('群星');
    h.emit('cardEdited');
    await settle();
    assert.equal(h.calls.length, 1);
    const line = name => [{ name, mes: '我的星海之钥呢？', is_user: false }];
    assert.deepEqual(selected(await h.scan(line('小雨'))), ['白露']);
    assert.ok(h.ui.lastScan.selected[0].hit.proof.initialized);
    assert.deepEqual(selected(await h.scan(line('小雪'))), []);
});

test('multiline macros, hidden blocks, dialogue, editorial notes and unrelated first-person details stay out of requests', async () => {
    const h = await setup();
    h.entries[0].content += `
外貌：我有银色的头发。我喜欢烹饪。
我住在北境的一座城堡里。白露总是戴着一顶帽子。
{{setvar::secret::{{user}}
我是小雪的母亲。
}}
{{//
我和小云结为道侣。
}}
<hidden>我是小寒的母亲。</hidden>
<think>保密<think>内层</think>我是秋天的母亲。</think>
“昨晚。我是小夜的母亲。”
备注：内部。我是小霞的母亲。
{{setvar::unknown::
我是小月的母亲。`;
    h.entries.push(entry(2, '【人物】春风', '<private>姓名：春风</private>\n我是小风的母亲。'));
    h.emit('created');
    await settle();
    assert.equal(h.calls.length, 1);
    assert.deepEqual(JSON.parse(h.calls[0].prompt), [{ id: 0, name: '白露', lines: [vow] }]);
    for (const name of ['小雪', '小寒', '秋天', '小夜', '小霞', '小月', '小风']) {
        assert.equal((await h.scan([{ mes: '我妈妈呢？', is_user: false, name }])).size, 0, name);
    }
    assert.deepEqual(selected(await h.scan(speaker('小雨'))), ['白露']);
});

test('an oversized profile may contribute a whole fragment without displacing smaller profiles or breaking cached citations', async () => {
    const h = await setup();
    h.promptLimit = 800;
    h.entries[0].content = `我和小雨在${'非常遥远的'.repeat(35)}月桂树下交换了婚戒。${vow}。`;
    h.entries.push(entry(2, '晨星', bond + '。'));
    h.answer = async ({ prompt }) => JSON.stringify(JSON.parse(prompt).map(({ id, name }) =>
        ({ id, line: 0, owner: name === '白露' ? '小雨' : '小雪', role: name === '白露' ? '爱人' : '灵潮之锚' })));
    h.emit('created');
    await settle();
    assert.equal(h.calls.length, 1);
    assert.ok(h.calls[0].prompt.length <= 180);
    assert.deepEqual(JSON.parse(h.calls[0].prompt).map(p => p.lines), [[vow], [bond]]);
    const next = await setup();
    next.entries = h.entries;
    next.storage = h.storage;
    for (const host of [h, next]) {
        assert.deepEqual(selected(await host.scan(speaker('小雨'))), ['白露']);
        assert.equal(host.ui.lastScan.selected[0].hit.proof.profile[0], vow);
        assert.deepEqual(selected(await host.scan([{ name: '小雪', is_user: false, mes: '我的灵潮之锚呢？' }])), ['晨星']);
    }
    assert.equal(next.calls.length, 0);
});

test('a generic partner claim can use an explicit mutual cultivation bond but not a staged or future one', async () => {
    const h = await setup();
    for (const [text, expected] of [['我与小雨结为道侣', true], ['我和小雨在山谷假装相恋', false],
        ['我和小雨在山谷假扮道侣', false], ['我与小雨在云台结为道侣', true], ['我和小雨在山谷明天结为道侣', false]]) {
        h.changeChat(text);
        h.entries[0].content = text + '。';
        h.answer = async () => JSON.stringify([{ id: 0, line: 0, owner: '小雨', role: '爱人' }]);
        h.emit('created');
        await settle();
        assert.equal((await h.scan(speaker('小雨'))).size, Number(expected), text);
    }
});

test('a known kinship statement does not crowd an unfamiliar narrative role out of a small request', async () => {
    const h = await setup();
    h.promptLimit = 640;
    h.entries[0].content = `我是小雨的母亲。${bond}。`;
    h.answer = async () => JSON.stringify([{ id: 0, line: 0, owner: '小雪', role: '灵潮之锚' }]);
    h.emit('created');
    await settle();
    assert.deepEqual(JSON.parse(h.calls[0].prompt)[0].lines, [bond]);
    assert.deepEqual(selected(await h.scan([{ name: '小雪', is_user: false, mes: '我的灵潮之锚呢？' }])), ['白露']);
    assert.deepEqual(selected(await h.scan([{ name: '小雨', is_user: false, mes: '我妈妈呢？' }])), ['白露']);
    assert.equal(h.calls.length, 1);
});
