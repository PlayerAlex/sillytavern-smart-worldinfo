import test from 'node:test';
import assert from 'node:assert/strict';
import { makeHost } from './host.mjs';

const entry = (uid, comment, content = '普通条目', extra = {}) => ({
    world: 'book', uid, comment, content, key: [], ...extra,
});
const l1 = '__swi_virtual__.l1';
const l0 = '__swi_virtual__.l0';
const getHeat = host => host.ui.lastDiagnostics.heatStates.map(s => [s.entryKey, s.heat, s.tier]);

test('old AI settings remain local during generation, recursion, preview and diagnostic test', async () => {
    const h = await makeHost({ characterOverrides: { tester: 'ai_only' }, promptSegments: [{ content: 'custom' }] });
    h.entries = [entry(1, '【人物】陆离'), entry(2, '陆地')];
    assert.ok((await h.scan(['陆离呢？'], { recurse: true })).has('book.1'));
    assert.ok((await h.scan(['陆离呢？'], { dry: true })).has('book.1'));
    const generation = getHeat(h);
    await h.ui.handleTestRecall();
    assert.equal(h.ui.lastDiagnostics.testMode, true);
    assert.deepEqual(getHeat(h), generation);
    assert.equal(h.requests, 0);
    assert.equal(h.settings.smartWorldInfo.promptSegments[0].content, 'custom');
    assert.doesNotMatch(h.ui.buildPopupHtml(), /value="hybrid"|data-tab="prompts"/);
    h.settings.smartWorldInfo.characterOverrides.tester = 'off';
    assert.deepEqual([...(await h.scan(['陆离'], { native: [h.entries[1]] })).keys()], ['book.2']);
});

test('ACU, pinned, sticky and timed entries keep their roles, graph stops at one hop', async () => {
    const h = await makeHost();
    const a = entry(1, '林霜', '林霜认识叶舟。');
    const b = entry(2, '叶舟', '叶舟认识秦羽。');
    const c = entry(3, '秦羽');
    const db = entry(4, 'TavernDB-ACU-表', '只读', { constant: true });
    const rule = entry(5, '世界规则');
    const sticky = entry(6, '石桥');
    const cold = entry(7, '空谷');
    const off = entry(8, '青苔', '禁用项', { disable: true });
    h.entries = [a,b,c,db,rule,sticky,cold,off,entry(9,'山谷','延迟项'),entry(10,'琥珀','触发项',{ triggers: ['swipe'] })];
    const timedEffects = { isEffectActive: (t,e) => ({ sticky: 6, cooldown: 7, delay: 9 })[t] === e.uid };
    const all = await h.scan(['林霜、空谷、青苔、山谷、琥珀'], { native: [db, sticky, b], timedEffects });
    assert.deepEqual([...all.keys()].sort(), ['book.1','book.4','book.5','book.6',l1,l0].sort());
    assert.match(all.get(l1).content, /叶舟/);
    assert.doesNotMatch(all.get(l1).content, /- 秦羽/);
    assert.match(all.get(l0).content, /秦羽/);
    assert.doesNotMatch(all.get(l0).content, /叶舟|林霜|空谷|山谷|青苔|琥珀|石桥/);
    assert.equal(all.get('book.4'), db);
    assert.equal(h.ui.lastDiagnostics.l2Count, 1);
});

test('secondary AND/NOT gates protect every tier including database and graph', async () => {
    const h = await makeHost({ contextDepth: 1 });
    h.entries = [entry(0,'TavernDB-ACU-全局状态','星槐',{constant:true}),entry(1,'灰羽','认识星槐'),
        entry(2, '星槐', '隐藏的身份', { selective: true, keysecondary: ['明月','夜风'] })];
    for (const [logic, one, both] of [[0,true,true],[1,true,false],[2,false,false],[3,false,true]]) {
        h.entries[2].selectiveLogic = logic;
        for (const [extra, expected] of [['明月', one],['明月夜风', both]]) {
            const all = await h.scan(['灰羽和星槐', '灰羽和星槐' + extra]);
            assert.equal(all.has('book.2'), expected);
            if (!expected) for (const slot of [l0,l1]) assert.doesNotMatch(all.get(slot)?.content || '', /隐藏的身份/);
        }
    }
});

test('respects regex keys, case, macro changes and edits with unchanged character count', async () => {
    const h = await makeHost({ maxL0: 0, maxL1: 0 });
    h.entries = [entry(1,'物证','', { key:['/证物\\d+/g'] }), entry(2,'藏书','', { key: ['Map'], caseSensitive: true }),
        entry(3,'姓名','', { key:['{{char}}'] }), entry(4,'密信','琥珀手镯刻着翡翠蔷薇')];
    for (let i=0;i<2;i++) {
        const all = await h.scan(['证物3，map，tester，琥珀手镯和翡翠蔷薇']);
        assert.deepEqual([...all.keys()].sort(), ['book.1','book.3','book.4']);
    }
    h.entries[3].content = '琉璃宝剑刻着白玉雪莲';
    h.char = 'other';
    assert.deepEqual([...(await h.scan(['Map tester 琥珀手镯和翡翠蔷薇'])).keys()], ['book.2']);
    assert.ok((await h.scan(['琉璃宝剑和白玉雪莲'])).has('book.4'));
});

test('same-turn reroll, dry run, rewind, chat isolation and disabled tiers', async () => {
    const h = await makeHost({ contextDepth: 1, maxL0: 0 });
    h.entries = [entry(1,'银雀'), entry(2,'红鸢')];
    await h.scan(['银雀']);
    await h.scan(['银雀','嗯','红鸢'], { dry: true });
    const chat = ['银雀','嗯','好吧'];
    const all = await h.scan(chat);
    const old = getHeat(h);
    assert.deepEqual([...all.keys()], [l1]);
    assert.doesNotMatch(all.get(l1).content, /红鸢/);
    await h.scan(chat);
    assert.deepEqual(getHeat(h), old);
    await h.scan(['红鸢']);
    assert.doesNotMatch((await h.scan(['红鸢','嗯','好吧'])).get(l1).content, /银雀/);
    h.chatId = 'other';
    assert.equal((await h.scan(chat)).size, 0);
    Object.assign(h.settings.smartWorldInfo, { maxL1: 0, maxL2: 0 });
    assert.equal((await h.scan(['红鸢'])).size, 0);
});

test('preserves anchor placement, no repeated injection across tiers, changing text updates the graph', async () => {
    const h = await makeHost({ auxPosition: 'after_entry', auxAnchorKey: 'book.3', maxL2: 1, maxL1: 1, maxL0: 1 });
    h.entries = [entry(1,'铁衣','认识白鹭'), entry(2,'白鹭'), entry(3,'规则','规则原文',{position:4,order:500,role:1,depth:5}), entry(4,'青鸟')];
    const all = await h.scan(['铁衣']);
    assert.deepEqual([...all.keys()].sort(), ['book.1','book.3',l1,l0].sort());
    assert.equal(all.get(l1).depth, 5);
    assert.equal(all.get(l1).order, 500.01);
    assert.match(all.get(l1).content,/白鹭/);
    assert.match(all.get(l0).content,/青鸟/);
    h.entries[0].content = '认识青鸟';
    const changed = await h.scan(['铁衣']);
    assert.match(changed.get(l1).content,/青鸟/);
    assert.match(changed.get(l0).content,/白鹭/);
});

test('changing eligibility does not shadow a shorter name or leak blocked evidence', async () => {
    const h = await makeHost({ contextDepth: 1 });
    h.entries = [entry(1,'白夜'), entry(2,'白夜城','蓝色城墙',{ selective: true, keysecondary: ['开门'] })];
    assert.deepEqual([...(await h.scan(['去白夜城'])).keys()], ['book.1']);
    const open = await h.scan(['去白夜城开门']);
    assert.ok(open.has('book.2') && !open.has('book.1'));
    assert.deepEqual([...(await h.scan(['去白夜城'])).keys()], ['book.1']);
});

test('local recall needs no compiled cards, uses explicit manual notes and ignores automatic summary text', async () => {
    const h = await makeHost({ maxL1: 0, maxL0: 0 });
    h.entries = [entry(1, '信使')];
    h.settings.smartWorldInfoCards = { 'book.1': {source:'ai', card:'月光花园的琉璃铃铛'} };
    assert.equal((await h.scan(['月光花园里的琉璃铃铛'])).size, 0);
    h.settings.smartWorldInfoCards['book.1'].source = 'manual';
    assert.ok((await h.scan(['月光花园里的琉璃铃铛'])).has('book.1'));
});
