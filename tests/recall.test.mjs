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
