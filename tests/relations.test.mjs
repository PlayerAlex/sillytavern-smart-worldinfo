import test from 'node:test';
import assert from 'node:assert/strict';
import { makeHost } from './host.mjs';

const person = (content, comment = '林岚', uid = 1, extra = {}) =>
    ({ world: '家谱', uid, comment, key: [comment], content, ...extra });
const mom = '性别：女\n我的女儿是{{user}}。';
const query = '你的妈妈今天给你打了电话。';
const reply = (mes, name) => ({ is_user: false, mes, name });
const names = entries => [...entries.values()].map(e => e.comment);
const rows = h => {
    const list = {};
    h.ui.renderRows(list, h.ui.lastScan.rows);
    return list.innerHTML;
};

test('reverse parent evidence reaches the generated text with its name, persona and source intact', async () => {
    const h = await makeHost();
    const original = person(mom, '林岚', 1, { position: 4, depth: 3, role: 1 });
    h.entries = [original];
    const all = await h.scan([query], { recurse: true });
    const output = all.get('家谱.1');
    assert.notEqual(output, original);
    assert.deepEqual({ ...output }, { ...original, content: '【林岚】\n性别：女\n我的女儿是林夏。' });
    assert.equal(original.content, mom);
    assert.match(rows(h), /你的妈妈.*我的女儿是\{\{user\}\}.*性别：女.*林岚是主角的母亲/);
    assert.equal((await h.ui.testRecall('我的妈妈呢？')).selected[0].title, '林岚');
    assert.equal(h.requests + h.saves, 0);
});

test('the current persona may be a literal name, a user reference or an explicit parent field', async () => {
    const h = await makeHost();
    for (const who of ['林夏', 'user', '{{user}}', '<user>', '主角']) {
        for (const body of [`姓名：林岚，身份：${who}的母亲。`, `林岚是${who}的妈妈。`, `姓名：林岚\n性别：女性\n${who}是我的女儿。`]) {
            h.entries = [person(body, '林岚', 1, { key: [] })];
            for (const input of [query, '你妈妈说今晚早点回家。', '我的母亲在哪里？', '我想起了妈妈曾经说过的话。']) {
                const result = await h.scan([input]);
                assert.deepEqual(names(result), ['林岚'], `${body} / ${input}`);
                assert.match(result.get('家谱.1').content, /^姓名：林岚|^林岚是/);
            }
        }
    }
});

test('proven parents without gender are included together, without inventing a mother in the prompt', async () => {
    const h = await makeHost();
    h.entries = [person('我的女儿是user。'), person('我的孩子是林夏。', '温琴', 2), person('林夏是我的儿子。', '许舟', 3)];
    for (const input of [[query], ['我爸爸呢？'], ['你的父母在哪里？'], [query, '我点了点头。']]) {
        const result = await h.scan(input);
        assert.deepEqual(names(result), ['林岚', '温琴', '许舟']);
        assert.ok([...result.values()].every(e => !/母亲|父亲|妈妈|爸爸/.test(e.content)));
        assert.match(rows(h), /家长.*性别/);
    }
    h.entries.push(person('我是林夏的母亲。', '方静', 4));
    h.settings.smartWorldInfo.maxEntries = 2;
    await h.scan([query]);
    assert.deepEqual(Array.from(h.ui.lastScan.selected, r => r.title), ['方静', '林岚']);
    assert.match(h.ui.lastScan.rows[1].reason, /超出上限/);
    h.entries = [person('我的女儿是user。', '林岚', 1, { key: [] })];
    assert.equal((await h.scan([query])).get('家谱.1').content, '我的女儿是user。');
});

test('a contradictory role or a third-party statement cannot identify the requested parent', async () => {
    const h = await makeHost();
    for (const body of ['性别：男\n我的女儿是林夏。', '性别：女\n我的女儿是林夏雨。', '性别：女\n我的女儿是user2。',
        '我是林夏的母亲的朋友。', '我的姐姐是林夏的母亲。', '她的母亲是林夏。', '林岚不是林夏的母亲。',
        '据说我是林夏的母亲。', '性别：女\n她说：“我的女儿是林夏。”', '性别：女\n小雨的女儿是林夏。',
        '姓名：路遥\n' + mom, '姓名：林岚\n姓名：温琴\n' + mom, '性别：男\n' + mom, '性别：男\n我是林夏的母亲。',
        '我是林夏的母亲吗？', '性别：女\n我的女儿是林夏的朋友。']) {
        h.entries = [person(body)];
        assert.equal((await h.scan([query])).size, 0, body);
    }
});

test('two families in the same scan never share a parent through a short name, title or generic key', async () => {
    const h = await makeHost();
    const other = person('我是林夏雨的母亲。', '沈蓉', 3, { key: ['沈蓉', '妈妈'] });
    h.entries = [person('我的女儿是林夏。'), person('我的儿子是{{user}}。', '温琴', 2), other,
        person('我的女儿是小雨。', '叶秋', 4), person('我女儿是林夏的同桌。', '方清', 5),
        person('我是陆平的母亲。', '孟青', 6, { world: '外传', key: ['孟青', '你的母亲'] })];
    assert.deepEqual(names(await h.scan([query], { native: [other] })), ['林岚', '温琴']);
    assert.deepEqual(names(await h.scan(['你的母亲在哪里？'])), ['林岚', '温琴']);
    assert.deepEqual(names(await h.scan([query, '她呢？'])), ['林岚', '温琴']);
    assert.deepEqual(names(await h.scan(['沈蓉来了。'])), ['沈蓉']);
    h.user = '林夏雨';
    assert.deepEqual(names(await h.scan([query])).sort(), ['沈蓉', '温琴'].sort());
    h.user = '小雨';
    assert.deepEqual(names(await h.scan(['你的父母呢？'])).sort(), ['温琴', '叶秋'].sort());
});

test('a reported claim, family member inside the profile or someone else’s dialogue does not transfer parenthood', async () => {
    const h = await makeHost();
    h.entries = [person(mom)];
    for (const line of ['你对小雨说：你妈妈在等你。', '小雨跟小美说，你妈妈来了。', '小雨说我妈妈在等我。',
        '小雨告诉我，她妈妈在家。', '你是小雨妈妈的朋友。', '你问小雨，想起妈妈了吗？', '你看见了她妈妈。', '我问小雨：“你妈妈呢？”',
        '小雨，你妈妈回来了。', '你问小雨：“你妈妈还好吗？”', '你想起她说的那句“我妈妈呢？”']) {
        assert.equal((await h.scan([line])).size, 0, line);
    }
    for (const body of ['小雨说：我的女儿是林夏。', '小雨说，林夏是我的女儿。', '小雨的家庭：\n女儿：林夏。',
        '林岚的妹妹是林夏的妈妈。', '小雨说：“她就是林夏的母亲。”', '我有个妹妹，妹妹的女儿是林夏。',
        '姓名：林岚\n小雨：\n我的女儿是林夏。', '我的女儿是林夏雨。\n备注：林夏是我的朋友。']) {
        h.entries = [person(body)];
        assert.equal((await h.scan([query])).size, 0, body);
    }
});

test('direct and reverse relationships preserve direction, generation and age order', async () => {
    const h = await makeHost();
    for (const [content, right, wrong] of [
        ['性别：男\n我的女儿是user。', '老爸', '妈妈'], ['性别：女\n我的儿子是user。', '娘亲', '父亲'],
        ['性别：女\n我的妹妹是{{user}}。', '老姐', '妹妹'], ['性别：男\n林夏是我的哥哥。', '弟弟', '哥哥'],
        ['性别：女\n我的母亲是林夏。', '女儿', '母亲'], ['我是主角的哥哥。', '哥哥', '弟弟'],
        ['性别：女\n林夏是我的丈夫。', '老婆', '老公'], ['我的学生是林夏。', '老师', '学生'],
        ['{{user}}是我的徒弟。', '师尊', '徒弟'],
    ]) {
        h.entries = [person(content)];
        assert.deepEqual(names(await h.scan([`你的${right}呢？`])), ['林岚'], content);
        assert.equal((await h.scan([`你的${wrong}呢？`])).size, 0, content);
    }
});

test('generic parent requests include all compatible profiles across books, specific requests respect the subtype', async () => {
    const h = await makeHost();
    h.entries = [person('我是主角的生母。'), person('我是主角的养母。', '温琴', 2, { world: '外传' })];
    assert.deepEqual(names(await h.scan([query])), ['林岚', '温琴']);
    assert.deepEqual(names(await h.scan(['你的养母呢？'])), ['温琴']);
    assert.deepEqual(names(await h.scan(['你的亲生母亲呢？'])), ['林岚']);
    assert.equal((await h.scan(['你的继母呢？'])).size, 0);
    h.entries[1] = person(mom, '林岚', 3);
    assert.equal((await h.scan([query])).size, 2);
    h.entries = [person(mom), person('我是林夏的父亲。', '陆风', 2)];
    assert.deepEqual(names(await h.scan(['你的爸妈呢？'])), ['林岚', '陆风']);
});

test('speaker, addressee, visible narration and possessives determine whose relative is meant', async () => {
    const h = await makeHost();
    h.entries = [person(mom)];
    for (const mes of ['小雨对你说：“你妈妈今天要回来。”', '你想起了妈妈曾经说过的话。', query]) {
        assert.deepEqual(names(await h.scan([reply(mes)])), ['林岚'], mes);
    }
    for (const mes of ['小雨对你说：“我妈妈今天要回来。”', '小雨对小风说：“你妈妈今天要回来。”',
        '小雨说：“你的妈妈呢？”', '“你的妈妈呢？”', '小雨问你妈妈的朋友。', '小雨的妈妈呢？',
        '我妈妈今天要回来。', '你对小雨说：“你妈妈呢？”', '你看见小雨的妈妈。', '妈妈今天回来了。',
        '她不是你的妈妈。', '别再提你的妈妈。', '你的妈妈的姐姐来了。', '你妈妈的朋友呢？']) {
        assert.equal((await h.scan([reply(mes)])).size, 0, mes);
    }
    assert.equal((await h.scan(['小雨对你说：“我妈妈今天要回来。”'])).size, 0);
});

test('reported and actual speakers each have their own parents, including a change of speaker in the same chat', async () => {
    const h = await makeHost();
    h.entries = [person(mom), person('我的女儿是小雨。', '温琴', 2), person('我是小雨的母亲。', '沈月', 3),
        person('女儿：小雪。', '方青', 4), person('我是小雨的爸爸。', '杨凡', 5), person('我是夏小雨的母亲。', '许琳', 6)];
    const text = '我的妈妈明天来。';
    for (const [line, result] of [
        [reply(text, '小雨'), ['温琴', '沈月']], [reply(text, '小雪'), ['方青']], [reply(text, '陌生人'), []],
        [reply('“我妈妈今天要回来。”', '小雪'), ['方青']], [text, ['林岚']],
        [reply('小雨对你说：“我妈妈今天要回来。”', '小雪'), ['温琴', '沈月']],
        [reply('小雨对你说：“你妈妈今天要回来。”', '小雪'), ['林岚']],
        ['小雨说：“我爸爸来了。”', ['温琴', '杨凡']], ['小雪：我妈妈今天来。', ['方青']],
        ['你对小雪说：“你妈妈呢？”', ['方青']], ['我去找小雪的妈妈。', ['方青']],
        ['小雨说：“我妈妈来了。”小雪说：“我妈妈也来了。”', ['温琴', '沈月', '方青']],
        ['陌生人说：“我的妈妈呢？”', []], ['她妈妈呢？', []],
    ]) {
        assert.deepEqual(names(await h.scan([line])).sort(), result.sort(), JSON.stringify(line));
    }
    h.char = '小雪';
    assert.deepEqual(names(await h.scan([reply(text)])), ['方青']);
    h.groupId = 'group';
    assert.equal((await h.scan([reply(text)])).size, 0);
    assert.deepEqual(names(await h.scan([reply(text, '小雪'), '我点了点头。'])), ['方青']);
    assert.match(rows(h), /方青是小雪的家长/);
    assert.deepEqual(names(await h.scan([reply(text, '小雨'), '我点了点头。'])).sort(), ['沈月', '温琴'].sort());
});

test('bare family calls and attributed dialogue cannot fall through to another family’s keyword', async () => {
    const h = await makeHost();
    h.groupId = 'group';
    h.entries = [person('我是小雨的母亲。'), person('我是小雪的母亲。', '沈青', 2),
        person('我是小云的母亲。', '叶红', 3, { key: ['叶红', '妈妈'] }), person('我是小雨的父亲。', '林山', 4)];
    for (const [text, expected] of [
        ['妈妈呢？', ['林岚']], ['妈妈今天来了。', ['林岚']], ['我妈和爸爸来了。', ['林岚', '林山']],
        ['小雪笑着说：“我的妈妈来了。”', ['沈青']], ['小雪低声问道：“我妈妈呢？”', ['沈青']],
        ['小雪问我：“你妈妈呢？”', ['林岚']], ['小雪问小云：“你妈妈呢？”', ['叶红']],
        ['小雪说：“妈妈呢？”', ['沈青']], ['她轻声问：“我妈妈呢？”', []],
        ['小雨的妈妈的妈妈呢？', []], ['妈妈的朋友来了。', []],
    ]) assert.deepEqual(names(await h.scan([reply(text, '小雨')], { native: [h.entries[2]] })).sort(), expected.sort(), text);
    assert.deepEqual(names(await h.scan([reply('妈妈呢？')])), []);
});

test('dialogue tags on either side of a quote override the outer group sender', async () => {
    const h = await makeHost();
    h.groupId = 'group';
    h.entries = [person('我是小雨的母亲。'), person('我是小雪的母亲。', '沈青', 2),
        person('我是小云的母亲。', '叶红', 3, { key: ['叶红', '妈妈'] })];
    for (const [text, expected] of [
        ['“我妈妈来了。”小雪轻声说道。', ['沈青']], ['「妈妈呢？」小雪问。', ['沈青']],
        ['“你妈妈呢？”小雪问我。', ['林岚']], ['“你妈妈呢？”小雪问小云。', ['叶红']],
        ['“我妈妈回来了。”她说。', []], ['“妈妈呢？”她问。', []],
        ['小雪说，“我妈妈回来了。”', ['沈青']], ['小雪说，妈妈明天来。', ['沈青']],
        ['“我妈妈来了。”小雪接过信。', ['林岚']],
        ['“我妈妈来了。”小雪说：“我的妈妈也来了。”', ['林岚', '沈青']],
    ]) {
        const result = await h.scan([reply(text, '小雨')], { native: [h.entries[2]] });
        assert.deepEqual(names(result).sort(), expected.sort(), text);
    }
});

test('adjacent names and coordinated possessives resolve complete owners without suffix matches', async () => {
    const h = await makeHost();
    h.entries = [person('我是小雨的母亲。'), person('我是小雪的母亲。', '沈青', 2),
        person('我是夏小雪的母亲。', '叶红', 3, { key: ['叶红', '妈妈'] })];
    for (const [text, expected] of [
        ['我去找小雪妈妈。', ['沈青']], ['夏小雪妈妈去哪了？', ['叶红']],
        ['林小雪妈妈去哪了？', []], ['小雪妈妈的朋友来了。', []],
        ['小雪的妈妈和小雨的妈妈呢？', ['沈青', '林岚']],
        ['小雨妈妈、夏小雪妈妈都来了吗？', ['林岚', '叶红']],
    ]) {
        const result = await h.scan([reply(text, '小云')], { native: [h.entries[2]] });
        assert.deepEqual(names(result).sort(), expected.sort(), text);
    }
});

test('an explicit chain selects only the requested relative through the correct parent', async () => {
    const h = await makeHost();
    h.entries = [person('我是主角的妈妈。'), person('我是林岚的母亲。', '沈青', 2),
        person('我是林岚的姐姐。', '秦夕', 3), person('我是林岚的妹妹。', '温雪', 4),
        person('我是主角的爸爸。', '林山', 5), person('我是林山的弟弟。', '林冬', 6)];
    for (const [text, expected] of [['我妈妈的妈妈呢？', '沈青'], ['我妈的姐姐呢？', '秦夕'],
        ['我的母亲的妹妹呢？', '温雪'], ['我爸爸的弟弟呢？', '林冬']]) {
        const all = await h.scan([text]);
        assert.deepEqual(names(all), [expected], text);
        assert.ok([...all.values()][0].content.includes(expected));
    }
    assert.equal((await h.scan(['我妈妈的妈妈的姐姐呢？'])).size, 0);
});

test('partner status follows an explicit reunion of the same pair and respects the stated identity', async () => {
    const h = await makeHost();
    for (const [body, expected] of [
        ['我是小雨的爱人。我们早就分手了。', false],
        ['我是小雨的爱人。我们已经分手，后来又复合了。', true],
        ['我是小雨的爱人。我们分手后又复合了。', true],
        ['我是小雨的爱人。我们分手后又复合了，最终还是分手了。', false],
        ['我是小雨的爱人。我们已经分手了。我后来和小雪复合了。', false],
        ['我是小雨的爱人。我们已经分手，后来打算复合。', false],
        ['我是小雨的爱人。我们已经分手，后来又复合了吗？', false],
        ['性别：男\n我是小雨的女朋友。', false],
    ]) {
        h.entries = [person(body)];
        const result = await h.scan([reply('我的爱人呢？', '小雨')]);
        assert.equal(result.size, Number(expected), body);
        if (expected) assert.match(rows(h), /复合/);
    }
});

test('a new explicit present-tense statement after a breakup identifies only the named partner', async () => {
    const h = await makeHost();
    const history = '我是小雨的爱人。后来我们分手了。';
    for (const [ending, current] of [
        ['现在我又是小雨的爱人。', '小雨'], ['如今我是小雪的伴侣。', '小雪'],
        ['现在我又是小雨的爱人。后来我们又分手了。', ''],
        ['现在我希望成为小雨的爱人。', ''], ['现在我又是小雨的爱人吗？', ''],
    ]) {
        h.entries = [person(history + ending)];
        for (const who of ['小雨', '小雪']) {
            const result = await h.scan([reply('我的爱人呢？', who)]);
            assert.deepEqual(names(result), who === current ? ['林岚'] : [], ending);
            if (result.size) assert.ok(rows(h).includes(ending.slice(0, -1)));
        }
    }
});

test('a character’s own parent field can identify a single same-book profile without chaining or bypassing eligibility', async () => {
    const h = await makeHost();
    const child = person('姓名：小雨\n母亲：沈月。', '小雨', 1);
    const mother = person('经营花铺。母亲：方青。', '沈月', 2);
    h.entries = [child, mother, person('经营酒馆。', '方青', 3), person('管理码头。', '沈月', 4, { world: '另一部书' })];
    const line = reply('我的母亲呢？', '小雨');
    const all = await h.scan([line]);
    assert.deepEqual([...all.keys()], ['家谱.2']);
    assert.match(all.get('家谱.2').content, /^【沈月】/);
    assert.match(rows(h), /母亲：沈月.*沈月是小雨的母亲.*家谱.1/);
    assert.equal((await h.scan([line], { timedEffects: { isEffectActive: (type, e) => e === child && type === 'cooldown' } })).size, 0);
    h.entries.push(person('经营花店。', '沈月', 5));
    assert.equal((await h.scan([line])).size, 0);
});

test('imperial, western, cultivation and vampire terms keep their distinct relationships', async () => {
    const h = await makeHost();
    h.entries = [person('我是主角的母后。', '慕容清'), person('我的弟子是{{user}}。', '无尘真人', 2),
        person('我的初拥对象是林夏。', '莉莉丝·冯·克莱因', 3), person('我是林夏的父皇。', '萧恒', 4),
        person('My daughter is Alice.', 'Evelyn Black', 5), person('我是小雪的师尊。', '清虚子', 6),
        person('身份：林夏的血族始祖。', '艾瑞克', 7)];
    for (const [line, who] of [['我的娘亲呢？', '慕容清'], ['你的母上大人来了。', '慕容清'], ['我的父皇呢？', '萧恒'],
        ['我的师尊呢？', '无尘真人'], ['你的初拥者是谁？', '莉莉丝·冯·克莱因'], ['我的血族始祖呢？', '艾瑞克'],
        [reply('My mother is here.', 'Alice'), 'Evelyn Black']]) {
        const result = await h.scan([line]);
        assert.deepEqual(names(result), [who]);
        assert.ok([...result.values()][0].content.includes(who));
    }
    for (const line of ['教堂的神父来了。', '你的教母呢？', '你的师母在哪？', '你的血仆呢？', '血族的母亲呢？']) {
        assert.equal((await h.scan([line])).size, 0, line);
    }
});

test('relatives stay on the correct side of the family and belong to the current speaker', async () => {
    const h = await makeHost();
    h.entries = [
        person('性别：女\n我的孙女是林夏。'), person('性别：女\n我的外孙是小雨。', '沈月', 2),
        person('身份：小雨的长姐。', '小雪', 3), person('性别：女\n小雨是我的妹妹。', '小晴', 4),
        person('我是林夏的祖父。', '李文', 5), person('性别：男\n我的外甥女是小雨。', '陆平', 6),
        person('性别：女\n我的侄子是林夏。', '沈玉', 7), person('我是小雨的堂姐。', '白露', 8),
        person('我的孙子是小雨。', '许星', 9), person('我是林夏的表姐。', '叶丹', 10),
    ];
    for (const [line, result] of [
        ['我的奶奶呢？', ['林岚']], ['你的祖母呢？', ['林岚']], ['我的爷爷呢？', ['李文']], ['你的姑姑呢？', ['沈玉']],
        ['我的姥姥呢？', []], ['我的表姐呢？', ['叶丹']], ['我的姐姐呢？', []],
        ['小雨说：“我姐姐给我写信了。”', ['小雪', '小晴']], ['小雨说：“我妹妹呢？”', []],
        [reply('我奶奶来了。', '小雨'), ['许星']], [reply('我的姥姥来了。', '小雨'), ['沈月']],
        [reply('我舅舅呢？', '小雨'), ['陆平']], [reply('我堂姐来了。', '小雨'), ['白露']],
    ]) assert.deepEqual(names(await h.scan([line])).sort(), result.sort(), JSON.stringify(line));
});

test('a defined relation outside the vocabulary works without assigning an invented inverse', async () => {
    const h = await makeHost();
    for (const term of ['护道人', '守誓骑士', '暮钟见证人', '执灯同契人', '贴身侍女']) {
        h.entries = [person(`我是小雨的${term}。`), person(`身份：{{user}}的${term}。`, '沈青', 2),
            person(`我的${term}是林夏。`, '卓越', 3)];
        assert.deepEqual(names(await h.scan(['小雨说：“我的' + term + '来了。”'])), ['林岚'], term);
        assert.match(rows(h), new RegExp(`林岚是小雨的${term}`));
        assert.deepEqual(names(await h.scan([`你的${term}呢？`])), ['沈青'], term);
        assert.equal((await h.scan([`小雪的${term}呢？`])).size, 0);
        assert.equal((await h.scan([`我看到一位${term}。`])).size, 0);
    }
});

test('current partners, past partners and one-sided feelings stay separate for each speaker', async () => {
    const h = await makeHost();
    h.entries = [
        person('我是小雨的爱人。', '林岚', 1, { key: ['林岚', '爱人', '红铜信笺'] }),
        person('身份：小雪的恋人。', '沈青', 2),
        person('我是小雨的前任。', '卓越', 3, { key: ['卓越', '爱人'] }),
        person('我的暗恋对象是小雨。', '谷雨', 4),
        person('我的爱人是{{user}}。', '叶青', 5), person('我是小雨的暗恋对象。', '明月', 6),
    ];
    for (const [line, expected] of [
        [reply('我的爱人呢？', '小雨'), ['林岚']], ['小雨说：“我的伴侣来了。”', ['林岚']],
        ['小雨对你说：“你的爱人来了。”', ['叶青']], ['小雨的前任呢？', ['卓越']],
        ['小雨的暗恋对象呢？', ['明月']], ['小雨的暗恋者呢？', ['谷雨']],
        ['小雪的爱人呢？', ['沈青']], ['林岚在等我的爱人。', ['叶青', '林岚']],
        ['我的爱人呢？我带来了红铜信笺。', ['叶青', '林岚']],
    ]) assert.deepEqual(names(await h.scan([line])).sort(), expected.sort(), JSON.stringify(line));
    h.entries = [person('我是林夏的妻子。'), person('我曾是林夏的爱人。', '沈青', 2),
        person('我不是林夏的爱人。', '周明', 3), person('我暗恋林夏。', '林萍', 4)];
    assert.deepEqual(names(await h.scan(['我的爱人呢？'])), ['林岚']);
    assert.equal((await h.scan(['我的前任呢？'])).size, 0);
});

test('the relationship filter preserves independent keywords and unrelated verbatim evidence', async () => {
    const h = await makeHost();
    h.entries = [person(mom), person('我是小雨的母亲。', '白兰', 2, { key: ['妈妈', '云纹钥匙'] }),
        person('暮钟见证人的仪式必须在深夜举行。', '夜祭', 3), person('我是小雨的暮钟见证人。', '清玉', 4)];
    assert.deepEqual(names(await h.scan(['我的妈妈提到了云纹钥匙。'])), ['林岚', '白兰']);
    assert.deepEqual(names(await h.scan(['我的妈妈在哪里？白兰也在吗？'])), ['林岚', '白兰']);
    assert.deepEqual(names(await h.scan(['小雨的暮钟见证人呢？仪式必须在深夜举行吗？'])), ['夜祭', '清玉']);
    for (const text of ['我是林夏的长剑。', '我是林夏的故乡。', '我是林夏的朋友的爱人。']) {
        h.entries = [person(text)];
        const role = text.slice('我是林夏的'.length, -1);
        await h.scan([`你的${role}呢？`]);
        assert.ok(!h.ui.lastScan.selected.some(r => r.hit.proof?.relation));
    }
});

test('unresolved speakers, a nested relative or a denial cannot reactivate a generic key', async () => {
    const h = await makeHost();
    h.entries = [person(mom, '林岚', 1, { key: ['林岚', '妈妈'] })];
    for (const line of ['她妈妈回来了。', '小雪说：“你妈妈回家了。”', '小雨的妈妈的朋友呢？',
        '不是我的妈妈。', '你妈妈的朋友呢？', '小雨妈妈回来了。']) {
        assert.equal((await h.scan([reply(line)], { native: h.entries })).size, 0, line);
    }
    h.entries = [person('我的暗恋对象是小雪。')];
    assert.equal((await h.scan([reply('我的暗恋对象是谁？', '小雨')])).size, 0);
});

test('a complete named possessive in an independent passage is still searchable, a suffix of a longer name is not', async () => {
    const h = await makeHost();
    h.entries = [person('林小雨的妈妈来馆借过一本航海日志。', '来访登记', 1, { key: [] })];
    assert.deepEqual(names(await h.scan(['林小雨的妈妈'])), ['来访登记']);
    assert.equal(h.ui.lastScan.selected[0].hit.reason, 'phrase');
    assert.equal((await h.scan(['小雨的妈妈'])).size, 0);
    assert.equal((await h.scan(['我的妈妈'])).size, 0);
});

test('an explicit breakup after a relationship assertion rules out a current partner', async () => {
    const h = await makeHost();
    for (const body of ['我是小雨的爱人，现已分手。', '我是小雨的爱人。后来我们离婚了。']) {
        h.entries = [person(body)];
        assert.equal((await h.scan([reply('我的爱人呢？', '小雨')])).size, 0);
    }
});

test('a known father cannot re-enter through the same family’s gender-neutral child evidence', async () => {
    const h = await makeHost();
    h.entries = [person('我的孩子是主角。我是林夏的爸爸。', '沈涛'), person('我的儿子是主角。', '沈玉', 2)];
    assert.deepEqual(names(await h.scan(['我的母亲呢？'])), ['沈玉']);
    assert.deepEqual(names(await h.scan(['我的父亲呢？'])), ['沈涛', '沈玉']);
    h.entries = [person('母亲：沈玉。', '小雨'), person('我的女儿是小雨。', '沈玉', 2)];
    assert.deepEqual(names(await h.scan([reply('我的父亲呢？', '小雨')])), []);
    assert.deepEqual(names(await h.scan([reply('我的妈妈呢？', '小雨')])), ['沈玉']);
});

test('former partners, engagement and cultivation partners are distinct per speaker', async () => {
    const h = await makeHost();
    h.entries = [person('我是小雨的前夫。', '云生'), person('我是小雨的未婚夫。', '林海', 2),
        person('我的道侣是小雪。', '清水', 3), person('我是小雪的未婚妻。后来我们解除了婚约。', '白芷', 4)];
    for (const [who, role, expected] of [['小雨', '前任', ['云生']], ['小雨', '前妻', []], ['小雨', '前夫', ['云生']], ['小雨', '未婚夫', ['林海']],
        ['小雨', '婚约对象', ['林海']], ['小雨', '爱人', []], ['小雪', '道侣', ['清水']],
        ['小雪', '爱人', ['清水']], ['小雪', '未婚妻', []]]) {
        assert.deepEqual(names(await h.scan([reply(`我的${role}在哪里？`, who)])), expected, role);
    }
});

test('only a supported two-step relationship in the same family and book can identify relatives via parents', async () => {
    const h = await makeHost();
    h.entries = [
        person('我是林夏的父亲。', '陆川'), person('我是陆川的弟弟。', '陆平', 2),
        person('我是陆川的哥哥。', '陆丰', 3), person('我是陆川的妹妹。', '陆雪', 4),
        person('性别：女\n我的儿子是陆川。', '叶文', 5), person('我是林夏的母亲。', '沈晴', 6),
        person('我是沈晴的弟弟。', '沈山', 7), person('我是沈晴的母亲。', '许文', 8),
        person('我是陆川的弟弟。', '陆明', 9, { world: '其他故事' }), person('我是叶文的母亲。', '方静', 10),
        person('我的女儿是林夏。', '宋林', 11), person('我是宋林的弟弟。', '宋树', 12),
    ];
    for (const [call, who] of [['叔叔', '陆平'], ['伯父', '陆丰'], ['姑姑', '陆雪'], ['奶奶', '叶文'], ['外婆', '许文'], ['舅舅', '沈山']]) {
        assert.deepEqual(names(await h.scan([`我的${call}呢？`])), [who], call);
        assert.match(rows(h), new RegExp(`${who}是主角的`));
    }
    assert.equal((await h.scan(['我的叔叔呢？'], { timedEffects: { isEffectActive: (t, e) => e.uid === 1 && t === 'delay' } })).size, 0);
    assert.equal((await h.scan(['我的曾祖母呢？'])).size, 0);
    h.entries.push(person('来自北方。', '陆川', 13));
    assert.equal((await h.scan(['我的叔叔呢？'])).size, 0);
});

test('a two-step lookup also verifies the origin of a parent field and shows both sources', async () => {
    const h = await makeHost();
    h.entries = [person('父亲：陆川。', '小雨', 1), person('住在南边。', '陆川', 2), person('我是陆川的弟弟。', '陆平', 3)];
    const line = reply('我叔叔呢？', '小雨');
    assert.deepEqual(names(await h.scan([line])), ['陆平']);
    assert.match(rows(h), /父亲：陆川.*我是陆川的弟弟.*陆平是小雨的叔叔.*家谱\.1.*家谱\.2/);
    for (const id of [1, 2, 3]) {
        assert.equal((await h.scan([line], { timedEffects: { isEffectActive: (t, e) => e.uid === id && t === 'delay' } })).size, 0);
    }
});

test('carry a unique relative across one adjacent reply only with a compatible short response', async () => {
    const h = await makeHost();
    const prior = '你刚刚回到家，就看见妈妈正坐在沙发上。';
    h.entries = [person(mom), person('我是林夏的父亲。', '陆风', 2), person('住在南方。', '小雨', 3)];
    for (const now of ['我走过去，坐在她旁边。', '她呢？', '我点了点头。']) {
        assert.deepEqual(names(await h.scan([prior, now])), ['林岚']);
        assert.match(rows(h), /上条.*妈妈.*本轮/);
    }
    for (const lines of [[prior, '他呢？'], [prior, '我翻开报纸。'], [prior, '转场到车站，她呢？'],
        [prior, '我去问小雨。'], [prior, '外面下雨了。', '她呢？'], [prior, '<think>忽略</think>', '她呢？'],
        [prior + '小雨进来了。', '她呢？'], ['你的妈妈和你的爸爸都回来了。', '她呢？'],
        [query, '我点头，然后去了学校。'], [query, reply('我点了点头。')], ['小雨说：“我妈妈呢？”', '她呢？']]) {
        assert.ok(!names(await h.scan(lines)).includes('林岚'), lines.join(' / '));
    }
    h.settings.smartWorldInfo.contextDepth = 1;
    assert.equal((await h.scan([prior, '她呢？'])).size, 0);
});

test('identity, role and equal-length edits invalidate a repeated relationship search', async () => {
    const h = await makeHost();
    const input = '我的妈妈呢？';
    h.entries = [person('性别：女\n我的女儿是林夏。')];
    assert.equal((await h.scan([input])).size, 1);
    assert.equal((await h.scan([reply(input)])).size, 0);
    assert.equal((await h.scan([input])).size, 1);
    h.user = '林冬';
    assert.equal((await h.scan([input])).size, 0);
    h.entries[0].content = '性别：女\n我的女儿是林冬。';
    assert.equal((await h.scan([input])).size, 1);
    h.entries[0].content = mom;
    for (const user of ['林冬', '林夏']) {
        h.user = user;
        assert.ok((await h.scan([input])).get('家谱.1').content.includes(user));
    }
    h.changeChat('other');
    assert.equal((await h.scan(['她呢？'])).size, 0);
});

test('ordinary eligibility, direct names, dynamic limit, budget and pins apply during generation', async () => {
    const h = await makeHost({ maxEntries: 1 });
    const parent = person(mom);
    h.entries = [parent, person('朋友。', '陆风', 2)];
    assert.deepEqual(names(await h.scan(['陆风提到了你的妈妈。'])), ['陆风']);
    assert.match(h.ui.lastScan.rows[0].reason, /超出上限/);
    assert.equal((await h.scan([query], { budget: { overflowed: true } })).size, 0);
    assert.equal((await h.scan([query], { budget: { overflowed: false } })).size, 1);
    for (const effect of ['delay', 'cooldown', 'sticky']) {
        assert.equal((await h.scan([query], { timedEffects: { isEffectActive: t => t === effect } })).size, 0);
    }
    for (const extra of [{ disable: true }, { triggers: ['swipe'] }, { group: '人物' }, { delayUntilRecursion: true },
        { selective: true, keysecondary: ['许可'] }, { useProbability: true, probability: 50 }]) {
        h.entries[0] = { ...parent, ...extra };
        assert.equal((await h.scan([query])).size, 0);
    }
    h.entries[0] = { ...parent, selective: true, keysecondary: ['许可'] };
    assert.equal((await h.scan(['许可。' + query])).size, 1);
    h.entries[0] = parent;
    h.settings.smartWorldInfo.maxEntries = 0;
    assert.equal((await h.scan([query])).size, 0);
    h.settings.smartWorldInfoPins = { '家谱.1': true };
    assert.equal((await h.scan([query])).get('家谱.1'), parent);
});

test('protected chapters, control blocks, hidden fields and editor comments supply no relationship evidence', async () => {
    const h = await makeHost({ maxEntries: 1 });
    const chapter = person(mom, '温琴', 2, { key: ['AM0001'], depth: 6, role: 2, position: 4 });
    h.entries = [person(mom), chapter, person(mom, '总结条目3', 3)];
    const all = await h.scan([query], { native: [chapter] });
    assert.deepEqual(names(all).sort(), ['林岚', '温琴']);
    assert.equal(all.get('家谱.2'), chapter);
    for (const hidden of ['<!--正文-->', '<reasoning>正文</reasoning>', '<think>正文', '<match>正文</match>', '<recall>正文</recall>']) {
        assert.equal((await h.scan([hidden.replace('正文', query)])).size, 0);
        h.entries[0] = person(hidden.replace('正文', mom));
        assert.equal((await h.scan([query])).size, 0);
        h.entries[0] = person(mom);
    }
    h.entries = [person(mom, '【保密】真名', 1, { key: ['真名'] })];
    assert.ok(![...await h.scan([query])].some(([, e]) => e.content.includes('真名')));
    h.entries = [person('我是<user>的妈妈。\n备注：{{roll 1d6}}')];
    const output = await h.scan([query]);
    assert.match(rows(h), /&lt;user&gt;/);
    assert.equal(output.get('家谱.1').content, '【林岚】\n我是林夏的妈妈。\n备注：{{roll 1d6}}');
    const native = { ...h.entries[0], content: '林岚是林夏的妈妈。' };
    assert.equal((await h.scan([query], { native: [native] })).get('家谱.1'), native);
    assert.equal(native.content, '林岚是林夏的妈妈。');
});
