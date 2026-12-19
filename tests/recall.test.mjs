import assert from 'node:assert/strict';
import test from 'node:test';
import { buildRecallIndex, recall, visibleText } from '../recall.js';

const docs = [
    ['林霜', ['船长', '阿霜'], '雪港渡船的驾驶员，常年携带白瓷罗盘，左腕系着红丝带。'],
    ['叶舟', ['船长'], '经营黑沙码头，随身携带古铜怀表。'],
    ['铁匠', [], '铁匠的妹妹收藏白瓷。修理铺也出售罗盘。'],
    ['白夜', [], '白夜住在南山。'],
    ['白夜城', [], '坐落山顶，南临长河。'],
    ['旧物', [], '海蚀洞的石壁上镶嵌着裂纹铜镜，镜背刻有鲸鱼图案。'],
    ['Ann', ['ANN-3'], ''],
    ['印信', [], '玉石吊坠藏在老屋，褪色的船票压在抽屉底下。'],
].map(([title, keys, content]) => ({ title, key: title, keys, content }));
const index = buildRecallIndex(docs);
const query = (...messages) => recall(index, messages.map(visibleText));
const chosen = hits => [...hits].filter(([, hit]) => hit.priority > 0).map(([key]) => key).sort();
const expect = (expected, ...messages) => assert.deepEqual(chosen(query(...messages)), expected.sort(), messages.join(' / '));

test('longest eligible entity wins, including normalized full-width Latin words', () => {
    expect(['白夜城'], '我们到了白夜城');
    expect(['Ann'], '请找ＡＮＮ。');
    expect([], 'Joanne');
    expect(['林霜', '叶舟'], '阿霜领着叶舟上船了');
    assert.deepEqual(chosen(recall(index, ['白夜城'], new Set(['白夜']))), ['白夜']);
});

test('a shared name needs independent evidence from the current message', () => {
    expect([], '船长');
    assert.equal(query('船长').get('叶舟').reason, 'shared');
    expect(['叶舟'], '船长的那块古铜怀表呢？');
    assert.deepEqual(query('船长的那块古铜怀表呢？').get('叶舟').words, ['船长', '古铜怀表']);
    expect(['林霜'], '船长的红丝带呢？');
    expect([], '船长，船长！');
});

test('a continuous phrase must be attested by the entry, scattered words never form a synthetic quote', () => {
    expect(['林霜'], '白瓷罗盘');
    assert.deepEqual(query('白瓷罗盘').get('林霜').words, ['白瓷罗盘']);
    assert.ok(!query('白瓷罗盘').get('铁匠')?.words.includes('白瓷罗盘'));
    expect(['印信'], '把那张褪色的船票给我。');
    expect(['旧物'], '海蚀洞那面裂纹铜镜，背后是鲸鱼图案吗？');
});

test('a pair of distinct nearby clues is sufficient, isolated or overlapping fragments are not', () => {
    expect(['旧物'], '在海蚀洞见过鲸鱼吗？');
    expect([], '那个驾驶员');
    expect([], '驾驶员驾驶员');
    expect([], '一只鲸鱼');
    const distant = buildRecallIndex([{ key: 'a', title: '甲乙', keys: [], content: '海蚀洞' + '远'.repeat(80) + '鲸鱼' }]);
    assert.deepEqual(chosen(recall(distant, ['海蚀洞有鲸鱼'])), []);
});

test('unique focus resolves a short follow-up, even after an intervening message', () => {
    expect(['林霜'], '她呢？', '阿霜来了');
    expect(['林霜'], '她呢？', '风在吹', '阿霜来了');
    expect(['林霜'], '船长呢？', '林霜遇到了铁匠');
    expect(['叶舟'], '船长呢？', '叶舟来了');
    expect(['林霜'], '她的红丝带呢？', '林霜和叶舟在谈话');
    assert.equal(query('她呢？', '风在吹', '林霜来了').get('林霜').depth, 2);
    assert.deepEqual(query('她呢？', '阿霜来了'), query('她呢？', '阿霜来了'));
});

test('new evidence, ambiguity, scene changes and small talk do not revive an old subject', () => {
    expect([], '嗯', '阿霜来了');
    expect([], '她呢？', '林霜和叶舟在谈话', '叶舟来了');
    assert.equal(query('她呢？', '林霜和叶舟在谈话').get('林霜').reason, 'ambiguous');
    expect([], '船长呢？', '白夜来了');
    expect([], '换个话题，她呢？', '林霜来了');
    expect([], '她呢', '镜头一转', '阿霜来了');
    expect([], '她呢', '风在吹', '船来了', '阿霜来了');
    expect(['叶舟'], '他和叶舟呢', '阿霜来了');
    expect(['印信'], '那件玉石吊坠', '林霜来了');
});

test('ignore common background phrases and hidden or unfinished thought blocks', () => {
    const common = buildRecallIndex(docs.map(d => ({ ...d, content: d.content + '港口码头的木制栈桥。' })));
    assert.deepEqual(chosen(recall(common, ['港口码头的木制栈桥'])), []);
    expect([], '<!-- 阿霜 --><think>白夜城</think>好。');
    expect([], '<thinking>阿霜');
    expect(['白夜'], '白夜<reasoning>林霜</reasoning>{{叶舟}}');
    expect([], '<think>叶舟', '林霜');
});

test('respect case and substring flags through both names and body retrieval', () => {
    const idx = buildRecallIndex([
        { key: 'a', title: 'Red Moon', keys: [], sensitive: true, content: 'Rose Quartz' },
        { key: 'b', title: 'Ann', keys: [], whole: false },
    ]);
    assert.deepEqual(chosen(recall(idx, ['red moon or rose quartz'])), []);
    assert.deepEqual(chosen(recall(idx, ['Rose Quartz'])), ['a']);
    assert.equal(recall(idx, ['Red Moon']).get('a').reason, 'title');
    assert.equal(recall(idx, ['Joanne']).get('b').reason, 'title');
});

test('Han lookups verify colliding prefixes and the third character across repeated mixed-language queries', () => {
    // 风雪 and 河港 share a position bucket. Neither can supply the other's evidence.
    const idx = buildRecallIndex([
        { key: 'a', title: '山路', keys: [], content: '风雪岭北侧有琉璃桥。Rose Quartz', sensitive: true },
        { key: 'b', title: '航线', keys: [], content: '河港镇南侧有小码头。blue amber' },
    ]);
    for (let i = 0; i < 2; i++) {
        assert.deepEqual([...recall(idx, ['风雪岭']).keys()], ['a']);
        assert.deepEqual([...recall(idx, ['河港镇']).keys()], ['b']);
        assert.equal(recall(idx, ['风雪镇']).size, 0);
        assert.equal(recall(idx, ['河港岭']).size, 0);
        assert.deepEqual(chosen(recall(idx, ['风雪岭上的琉璃桥，BLUE AMBER'])), ['a', 'b']);
        assert.deepEqual(chosen(recall(idx, ['rose quartz'])), []);
        assert.deepEqual(chosen(recall(idx, ['Rose Quartz'])), ['a']);
    }
});

const lore = buildRecallIndex([
    { key: 'port', keys: [], title: '雪港', content: '北方的港口。' },
    { key: 'curfew', keys: [], title: '港务条例', content: '雪港的宵禁从午夜开始，通行需出示蓝铜令。' },
    { key: 'tax', keys: [], title: '商贸条款', content: '雪港的商队凭盐票入市。' },
    { key: 'smith', keys: [], title: '工匠', content: '住在雪港。祖传的蓝铜令丢失。' },
    { key: 'token', keys: [], title: '海关凭证', content: '蓝铜令正面是展翅的鹰隼。' },
    { key: 'beacon', keys: [], title: '引航塔', content: '塔顶装有鸣响的银钟。' },
    { key: 'ship', keys: [], title: '帆船', content: '船首雕刻双翼的鹰隼，桅杆挂着银钟。' },
]);

test('a place and its applicable law can both match, without pulling in every entry mentioning the place', () => {
    const query = text => recall(lore, [text]);
    assert.deepEqual(chosen(query('前往雪港。')), ['port']);
    const exact = query('雪港的宵禁是什么时候？');
    assert.deepEqual(chosen(exact), ['curfew', 'port']);
    assert.deepEqual(exact.get('curfew').words, ['雪港的宵禁']);
    assert.deepEqual(chosen(query('宵禁在雪港几点开始？')), ['curfew', 'port']);
    assert.deepEqual(chosen(query('雪港。新话题，宵禁呢？')), ['port']);
    assert.deepEqual(chosen(query('去雪港看看蓝铜令。')), ['curfew', 'port']);
    assert.deepEqual(chosen(recall(lore, ['雪港的宵禁'], new Set(['port', 'tax']))), ['port']);
});

test('a verbatim setting can be distinctive as a whole even if its short parts are shared', () => {
    const idx = buildRecallIndex([
        { key: 'day', title: '昼制', keys: [], content: '昼间颁发的是银色的印章。' },
        { key: 'night', title: '夜制', keys: [], content: '夜间颁发的是银色的令牌。' },
        { key: 'red', title: '特许', keys: [], content: '王室使用红色的印章。' },
    ]);
    const hit = recall(idx, ['哪个部门发银色的印章？']);
    assert.deepEqual(chosen(hit), ['day']);
    assert.deepEqual(hit.get('day').words, ['银色的印章']);
    assert.deepEqual(chosen(recall(idx, ['银色的'])), []);
    assert.deepEqual(chosen(recall(idx, ['印章，银色'])), []);
});

test('use the nearby occurrence of a repeated clue without scoring repetition twice', () => {
    const text = '鸣响的银钟';
    const first = recall(lore, [text]).get('beacon');
    const second = recall(lore, [`鸣响。${'风'.repeat(75)}${text}`]).get('beacon');
    assert.equal(first.reason, 'phrase');
    assert.deepEqual(second, first);
    assert.deepEqual(chosen(recall(lore, ['蓝铜令，蓝铜令，蓝铜令！'])), []);
});

test('a specific pair of clues can survive a remote stronger word, without reviving a past scene', () => {
    const idx = buildRecallIndex([{ key: 'a', title: '祠堂', keys: [], content: '银杏树旁有金雀花。' + '远'.repeat(80) + '海棠树海棠树' }]);
    assert.deepEqual(chosen(recall(idx, ['海棠树。银杏树附近种着金雀花吗？'])), ['a']);
    assert.deepEqual(chosen(recall(idx, ['海棠树和金雀花'])), []);
    assert.deepEqual(chosen(recall(lore, ['还记得吗？', '到了雪港'])), []);
    assert.deepEqual(chosen(recall(lore, ['那次发生了什么？', '到了雪港'])), []);
});

test('a property belongs to its own subject and clause, not every nearby place', () => {
    const idx = buildRecallIndex([
        { key: 'snow', title: '雪港', keys: [], content: '北部海港' },
        { key: 'bay', title: '雾湾', keys: [], content: '南部海湾' },
        { key: 'law', title: '夜间通行', keys: [], content: '雪港实行宵禁，巡守使用蓝铜令。' },
        { key: 'sailor', title: '老水手', keys: [], content: '他在雪港靠岸时抬头看向南方。' },
    ]);
    const check = (text, expected) => assert.deepEqual(chosen(recall(idx, [text])), expected, text);
    check('雪港有宵禁吗？', ['law', 'snow']);
    check('离开雪港后，雾湾的宵禁几点开始？', ['bay', 'snow']);
    check('刚到雪港，抬头望去。', ['snow']);
    check('雪港\n宵禁几点？', ['snow']);
    check('雪港，换个话题，蓝铜令呢？', ['snow']);
    check('宵禁在雾湾，雪港有船吗？', ['bay', 'snow']);
});

test('do not join clues across a scene change, sentence boundary or separate source fields', () => {
    expect([], '海蚀洞。鲸鱼呢？');
    expect([], '海蚀洞，镜头一转，鲸鱼出现了。');
    const idx = buildRecallIndex([
        { key: 'a', title: '哨所', keys: [], content: '城门配有夜光石。库房存放银票。' },
        { key: 'b', title: '旅店', keys: [], description: '房中有火炉', content: '只收金券' },
    ]);
    assert.deepEqual(chosen(recall(idx, ['银票和夜光石'])), []);
    assert.deepEqual(chosen(recall(idx, ['房中有金券'])), []);
});

test('conversation words may be part of a real rule but cannot supply its only evidence', () => {
    const idx = buildRecallIndex([
        { key: 'oath', title: '誓言', keys: [], content: '守门人知道密钥，持有星纹印者都知道口令。' },
        { key: 'note', title: '铭文', keys: [], content: '到底是谁，有些事情还没想好，我也不知道该怎么办。' },
        { key: 'ring', title: '指环', keys: [], content: '银月环有暗槽。' },
    ]);
    assert.deepEqual(chosen(recall(idx, ['守门人知道'])), ['oath']);
    assert.deepEqual(chosen(recall(idx, ['持星纹印的人都知道吗？'])), ['oath']);
    for (const text of ['你到底是谁？', '有些事情还没想好。', '我也不知道该怎么办。', '银月环有什么用？']) {
        assert.deepEqual(chosen(recall(idx, [text])), [], text);
    }
});

test('long repeated passages keep the last local evidence and do not multiply its score', () => {
    const idx = buildRecallIndex([
        { key: 'rule', title: '禁制', keys: [], content: '天青石只能打磨后镶嵌。' + '远'.repeat(80) + '星辰石。' },
        { key: 'port', title: '雪港', keys: [], content: '北方港口' },
    ]);
    const line = '雪港，天青石，星辰石。';
    const tail = '天青石需要打磨吗？';
    assert.deepEqual(chosen(recall(idx, [line.repeat(1500)])), ['port']);
    const result = recall(idx, [line.repeat(1500) + tail]);
    assert.deepEqual(chosen(result), ['port', 'rule']);
    assert.deepEqual(result.get('rule'), recall(idx, [line + tail]).get('rule'));
});

test('shared evidence must identify a unique pair even when one clue contains a particle', () => {
    const rows = [
        { key: 'a', title: '凭证', keys: [], content: '红铜印背面刻着鹰，冬季换发。' },
        { key: 'b', title: '铜器', keys: [], content: '红铜印正面刻着龙。' },
        { key: 'c', title: '银器', keys: [], content: '银牌背面也刻着鹰。' },
    ];
    const idx = buildRecallIndex(rows);
    assert.deepEqual(chosen(recall(idx, ['刻着鹰，和红铜印有什么关系？'])), ['a']);
    assert.deepEqual(chosen(recall(idx, ['刻着鹰'])), []);
    assert.deepEqual(chosen(recall(idx, ['红铜印'])), []);
    rows.push({ key: 'd', title: '旧印', keys: [], content: '红铜印的边框刻着鹰。' });
    assert.deepEqual(chosen(recall(buildRecallIndex(rows), ['刻着鹰，和红铜印有什么关系？'])), []);
});

test('a pair cannot borrow a short property from another clause in the source or repeat a word in different cases', () => {
    const idx = buildRecallIndex([
        { key: 'snow', title: '雪港', keys: [], content: '北部海港' },
        { key: 'law', title: '海防', keys: [], content: '雪港开放通商，雾湾实行宵禁。' },
        { key: 'gem', title: '矿石', keys: [], content: 'Quartz ore, quartz crystal' },
    ]);
    assert.deepEqual(chosen(recall(idx, ['雪港有宵禁吗？'])), ['snow']);
    assert.deepEqual(chosen(recall(idx, ['quartz QUARTZ'])), []);
    assert.deepEqual(chosen(recall(idx, ['quartz CRYSTAL'])), ['gem']);
});
