// One in-memory search index per set of world books. No conversation or model state.
const STOP = new Set(('这个 那个 这些 那些 他们 她们 我们 你们 这里 那里 这样 那样 知道 看到 看着 ' +
    '什么 怎么 为什么 然后 还是 已经 现在 自己 一个 一下 一些 只是 没有 就是 如果 可以 时候 因为 ' +
    '所以 但是 还有 说着 说道 开始 继续 起来 过来 出去 进行 需要 可能 一直 非常 对方 角色 人物 介绍 ' +
    'the and are you she that this for with her his from was have').split(' '));
const DISCOURSE = /为什么|怎么(?:样)?|什么(?:时候)?|有没有|会不会|好不好|能不能|是不是|没有|已经|刚才|现在|今天|昨天|明天|这次|然后|于是|好像|似乎|([看想问说听试等瞧走笑])\1|[吗呢吧啊呀哦嗯嘛啦]/g;
const PARTICLE = /[的了着]/;
// Conversational wording may support an independent clue, but cannot anchor one.
const CASUAL = /到底|有些|还没|(?:[我你他她它]也?不)?知道|觉得|不好意思/g;
const SENTENCE_END = /[。！？!?\r\n；;.]/;
const NEAR = 64;
const MAX_PHRASE = 18;
const FOLLOW_UP = /那件|那位|那些|这件|这位|[他她它](?:们)?(?:呢|的|还|现在|怎么|到底|在|说|有|是|会|去|要|能|想|[？?])|^(?:[他她它]|那人|此人)|\b(?:he|she|they|that one)\b/i;
const TOPIC_CHANGE = /换(?:个|一个)?话题|另一个问题|镜头(?:一)?转|切换场景|场景切换|转场到|说点别的/;
const FILLER = /^(?:嗯|好[的吧啊]?|哦|是[啊的]?|行|知道了|继续|笑了笑|ok(?:ay)?|yes|no|[\s\p{P}\p{S}])+$/iu;

// Strip hidden material before all lookups, including regexes and secondary keys.
// Keep the original punctuation for user-defined regular expressions.
export function visibleText(text) {
    return String(text ?? '')
        .replace(/<!--[\s\S]*?(?:-->|$)|<(think|thinking|reasoning)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi, ' ')
        .replace(/<[^<>\n]{1,100}>|\{\{[^{}\n]+\}\}/g, ' ').replace(/^@@[^\n]*/gm, ' ').trim();
}

const RUNS = /[\u3400-\u9fff]{2,}|[a-z0-9][a-z0-9_-]+/gi;
const maskDiscourse = text => text.replace(DISCOURSE, word => ' '.repeat(word.length));

function* terms(text) {
    for (const match of maskDiscourse(text).matchAll(RUNS)) {
        const word = match[0];
        if (word.charCodeAt(0) < 0x3400) {
            if (!STOP.has(word.toLowerCase()) && !/^\d+$/.test(word)) yield [word, match.index];
            continue;
        }
        for (let i = 0; i < word.length - 1; i++) {
            for (let size = 2; size <= 3 && i + size <= word.length; size++) {
                const token = word.slice(i, i + size);
                // An exact trigram with one particle can corroborate another clue.
                // Do not count a particle as a word or an independent anchor.
                const support = PARTICLE.test(token);
                if (support && (size < 3 || PARTICLE.test(token.replace(PARTICLE, '')))) continue;
                if (!STOP.has(token)) yield [token, match.index + i, support];
            }
        }
    }
}

// Index Han positions once. Materialize BM25F weights only for n-grams used
// by a query, instead of allocating two tokens and posting lists per character.
function buildPostings(rows) {
    const postings = new Map();
    // Link positions in field order, reserving 0 for the end of a chain.
    const size = rows.reduce((n, r) => n + r.names.length + r.description.length + r.body.length, 1);
    const first = new Uint32Array(16384), last = new Uint32Array(16384);
    const next = new Uint32Array(size), owner = new Uint32Array(size);
    const sources = [];
    let offset = 1;
    const slot = (text, at) => (text.charCodeAt(at) * 31 + text.charCodeAt(at + 1)) & 16383;
    function add(list, i, norm) {
        if (list[list.length - 2] === i) list[list.length - 1] += norm;
        else list.push(i, norm);
    }
    const fields = [['names', 2.8, .35], ['description', 1.8, .5], ['body', 1, .65]].map(([key, weight, b]) => {
        const lengths = rows.map(row => row[key].length).filter(Boolean);
        const average = lengths.reduce((a, n) => a + n, 0) / (lengths.length || 1);
        return { key, weight, b, average };
    });
    for (const [i, row] of rows.entries()) {
        for (const { key, weight, b, average } of fields) {
            if (!row[key]) continue;
            const norm = weight / (1 - b + b * row[key].length / average);
            const text = maskDiscourse(row[key]);
            const source = sources.push({ text, i, norm, offset }) - 1;
            RUNS.lastIndex = 0;
            let match;
            while ((match = RUNS.exec(text))) {
                if (text.charCodeAt(match.index) >= 0x3400) {
                    for (let at = match.index; at + 1 < RUNS.lastIndex; at++) {
                        const bucket = slot(text, at), pos = offset + at;
                        owner[pos] = source;
                        if (last[bucket]) next[last[bucket]] = pos;
                        else first[bucket] = pos;
                        last[bucket] = pos;
                    }
                } else {
                    const word = match[0];
                    if (STOP.has(word.toLowerCase()) || /^\d+$/.test(word)) continue;
                    const term = row.sensitive && /[a-z]/i.test(word) ? `=${word}` : word.toLowerCase();
                    if (!postings.has(term)) postings.set(term, []);
                    add(postings.get(term), i, norm);
                }
            }
            offset += text.length;
        }
    }
    const maxIdf = Math.log((rows.length + 1) / 1.5);
    function weight(list) {
        const df = list.length / 2;
        if (rows.length >= 6 && df > rows.length * .45) return undefined;
        const idf = Math.log((rows.length + 1) / (df + .5)) / maxIdf;
        for (let j = 1; j < list.length; j += 2) list[j] = idf * (2.2 * list[j]) / (1.2 + list[j]);
        return list;
    }
    for (const [term, list] of postings) postings.set(term, weight(list));
    function get(term) {
        if (term.charCodeAt(0) < 0x3400 || postings.has(term)) return postings.get(term);
        const start = first[slot(term, 0)];
        if (!start) return;
        const list = [];
        for (let pos = start; pos; pos = next[pos]) {
            const field = sources[owner[pos]];
            // Verify every character, including the third one and bucket collisions.
            if (field.text.startsWith(term, pos - field.offset)) add(list, field.i, field.norm);
        }
        if (!list.length) return; // Do not retain words absent from the book.
        const result = weight(list);
        postings.set(term, result);
        return result;
    }
    return { get };
}

function wholeAt(text, start, length) {
    return !/\w/.test(text[start - 1] || '') && !/\w/.test(text[start + length] || '');
}

export function matchesLiteral(text, key, sensitive, whole) {
    const haystack = text.normalize('NFKC');
    const needle = key.normalize('NFKC');
    const source = sensitive ? haystack : haystack.toLowerCase();
    const target = sensitive ? needle : needle.toLowerCase();
    if (!target) return false;
    for (let at = source.indexOf(target); at !== -1; at = source.indexOf(target, at + 1)) {
        if (!whole || /\s/.test(target) || wholeAt(source, at, target.length)) return true;
    }
    return false;
}

export function buildRecallIndex(documents, parseRegex = () => null) {
    const buckets = new Map();
    const patterns = [];
    const rows = documents.map((doc, i) => {
        const names = new Map();
        function addName(raw, title) {
            const name = raw.normalize('NFKC').trim();
            if (!name) return;
            const folded = name.toLowerCase();
            const id = doc.sensitive ? name : folded;
            if (names.has(id)) return;
            names.set(id, name);
            const first = folded[0];
            if (!buckets.has(first)) buckets.set(first, []);
            const whole = (doc.whole ?? /^[a-z0-9_]+$/i.test(name)) && !/\s/.test(name);
            buckets.get(first).push({ name, folded, whole, title, i });
        }
        if (doc.title && !parseRegex(doc.title)) addName(doc.title, true);
        for (const key of doc.keys) {
            const regex = parseRegex(key);
            if (regex) patterns.push({ i, regex });
            else addName(key, false);
        }
        const title = doc.title?.normalize('NFKC').trim() || '';
        return { key: doc.key, world: doc.world, sensitive: doc.sensitive, names: [...names.values()].join(' '), title,
            // Stripping a category or a private note is useful for search,
            // but must never turn that comment into a name in the prompt.
            label: /^[\u3400-\u9fff]{2,5}$/.test(title) && doc.keys.includes(title)
                && (doc.comment ?? title).trim() === title ? title : '',
            description: visibleText(doc.description).normalize('NFKC'), body: visibleText(doc.content).normalize('NFKC') };
    });
    for (const bucket of buckets.values()) bucket.sort((a, b) => b.name.length - a.name.length);
    return { rows, buckets, patterns, postings: null };
}

// Preserve offsets. A name alone cannot serve as body evidence, but it may
// qualify an independent property in the same setting, e.g. 雪港的宵禁.
function scanNames(index, text, eligible, record) {
    const lower = text.toLowerCase();
    const rest = [], names = [];
    let last = 0;
    for (let start = 0; start < lower.length; start++) {
        const bucket = index.buckets.get(lower[start]);
        if (!bucket) continue;
        const owners = [];
        let length = 0;
        for (const alias of bucket) {
            if (alias.name.length < length) break;
            if (!lower.startsWith(alias.folded, start)) continue;
            const row = index.rows[alias.i];
            if (eligible && !eligible.has(row.key)) continue;
            if (row.sensitive && !text.startsWith(alias.name, start)) continue;
            if (alias.whole && !wholeAt(text, start, alias.name.length)) continue;
            length = alias.name.length;
            owners.push(alias);
        }
        if (!length) continue;
        const titles = owners.filter(x => x.title);
        for (const { i, name, title, folded } of owners) {
            const shared = owners.length > 1 && !(title && titles.length === 1);
            const weak = (name.length === 1 && text !== name) || STOP.has(folded);
            record(i, weak ? 'weak' : shared ? 'shared' : title ? 'title' : 'keyword', [name]);
        }
        rest.push(text.slice(last, start), ' '.repeat(length));
        if (length >= 2 && !STOP.has(owners[0].folded)) names.push({ at: start, word: text.slice(start, start + length) });
        last = start + length;
        start = last - 1;
    }
    rest.push(text.slice(last));
    return { rest: rest.join(''), names };
}

// A property can be shared by several entries. Check the full evidence
// against the posting list of that property, not every entry in the book.
function uniqueTo(index, i, hit, matches) {
    if (hit.unique) return true;
    const list = index.postings.get(hit.word);
    for (let j = 0; j < list.length; j += 2) {
        if (list[j] !== i && matches(index.rows[list[j]])) return false;
    }
    return true;
}

function informativePhrase(phrase, text, end) {
    // A question can share the first character of its predicate with the source.
    // Do not let that character complete a short quote unless the rest also matches.
    if (phrase.endsWith('有') && text.startsWith('什么', end)) phrase = phrase.slice(0, -1);
    const core = phrase.replace(DISCOURSE, ' ').replace(/[的了着]/g, ' ');
    if (core.replaceAll(' ', '').length < 4) return false;
    const specific = core.replace(CASUAL, ' ');
    return specific === core || /[\u3400-\u9fff]{3}/.test(specific) || specific.replaceAll(' ', '').length >= 5;
}

// A repeated seed has the same possible quotes up to the next punctuation.
// Do this once for the query, before fanning out to the posting list.
function newPhraseContext(text, at, word, seen, min) {
    const end = at + word.length;
    const left = text.slice(Math.max(0, at - MAX_PHRASE), at).match(/[\u3400-\u9fff]*$/)[0];
    const right = text.slice(end, end + MAX_PHRASE).match(/^[\u3400-\u9fff]*/)[0];
    const length = left.length + word.length + right.length;
    if (length < min) return 0;
    const key = left + '\0' + word + '\0' + right;
    if (seen.has(key)) return 0;
    seen.add(key);
    return Math.min(length, MAX_PHRASE);
}

// Extend a real index hit in both directions in one field. The original text
// keeps particles and names intact. Neither a name nor a particle is a seed.
function findPhrase(index, i, hits, text) {
    const row = index.rows[i];
    let best = '';
    for (const hit of hits) {
        if (hit.maxPhrase <= best.length) continue;
        const { at, word } = hit;
        for (const field of [row.description, row.body, row.names]) {
            for (let pos = field.indexOf(word); pos !== -1; pos = field.indexOf(word, pos + 1)) {
                let a = at, b = at + word.length;
                while (b - a < MAX_PHRASE && a > 0 && text[a - 1] === field[pos + a - at - 1] && /[\u3400-\u9fff]/.test(text[a - 1])) a--;
                while (b - a < MAX_PHRASE && b < text.length && text[b] === field[pos + b - at] && /[\u3400-\u9fff]/.test(text[b])) b++;
                if (b - a <= best.length || b - a < (hit.unique ? 4 : 5)) continue;
                const phrase = text.slice(a, b);
                if (!informativePhrase(phrase, text, b)) continue;
                if (!uniqueTo(index, i, hit, r => r.body.includes(phrase) || r.description.includes(phrase) || r.names.includes(phrase))) continue;
                best = phrase;
                if (best.length === MAX_PHRASE || best.length === text.length) return best;
            }
        }
    }
    return best;
}

// Token ends are nondecreasing (2/3 Han characters or one whole Latin word).
// Weighted interval scheduling prevents overlapping n-grams from voting twice.
function independentScore(hits) {
    const best = [0];
    for (const hit of hits) {
        let n = best.length - 1;
        while (n && hits[n - 1].at + hits[n - 1].word.length > hit.at) n--;
        best.push(Math.max(best.at(-1), best[n] + hit.weight));
    }
    return best.at(-1);
}

function nearInEntry(row, a, b, sameClause) {
    const fold = !row.sensitive && /[a-z]/i.test(a + b);
    const left = fold ? a.toLowerCase() : a;
    const right = fold ? b.toLowerCase() : b;
    if (left === right) return false;
    for (const field of [row.description, row.body, row.names]) {
        const source = fold ? field.toLowerCase() : field;
        let i = source.indexOf(left), j = source.indexOf(right);
        while (i >= 0 && j >= 0) {
            if (Math.abs(i - j) <= NEAR && (i + left.length <= j || j + right.length <= i)) {
                const between = source.slice(Math.min(i, j), Math.max(i, j));
                if (!SENTENCE_END.test(between) && !(sameClause && /[,，]/.test(between))) return true;
            }
            if (i < j) i = source.indexOf(left, i + 1);
            else j = source.indexOf(right, j + 1);
        }
    }
    return false;
}

// Both lists are in query order. Recheck the local context at every occurrence,
// but search the source only once per distinct word pair.
function findPair(index, i, anchors, hits, text, byName = false) {
    const rejected = new Map();
    let first = 0, best, weight = 0;
    for (let k = 0; k < anchors.length; k++) {
        const anchor = anchors[k];
        if (byName ? !/^[\u3400-\u9fff]+$/.test(anchor.word) : anchor.weight <= weight) continue;
        const left = Math.max(anchor.at - NEAR, byName && k ? anchors[k - 1].at + anchors[k - 1].word.length : 0);
        const right = Math.min(anchor.at + NEAR, byName && anchors[k + 1] ? anchors[k + 1].at - 1 : text.length);
        while (first < hits.length && hits[first].at < left) first++;
        if (!rejected.has(anchor.word)) rejected.set(anchor.word, new Set());
        const misses = rejected.get(anchor.word);
        for (let j = first; j < hits.length && hits[j].at <= right; j++) {
            const hit = hits[j];
            if (misses.has(hit.word) || anchor.word.includes(hit.word) || hit.word.includes(anchor.word)) continue;
            const a = anchor.at < hit.at ? anchor : hit, b = a === anchor ? hit : anchor;
            if (a.at + a.word.length > b.at) continue;
            const between = text.slice(a.at + a.word.length, b.at);
            if (SENTENCE_END.test(between) || TOPIC_CHANGE.test(between)) continue;
            if (byName) {
                if (hit.support || hit.word.charCodeAt(0) < 0x3400 || /[,，](?!\s*[和与跟及或])/.test(between)) continue;
                if (hit.word.length === 2 && (!hit.unique || (between && !/[的在有是于和与跟]/.test(between)))) continue;
            } else if (!anchor.unique && (hit.word.length < 3 || anchor.word.charCodeAt(0) < 0x3400)) {
                continue;
            }
            const matches = row => nearInEntry(row, anchor.word, hit.word, byName && hit.word.length === 2);
            if (!matches(index.rows[i]) || !uniqueTo(index, i, byName ? hit : anchor, matches)) {
                misses.add(hit.word);
                continue;
            }
            best = [anchor.word, hit.word];
            if (byName) return best;
            weight = anchor.weight;
            break;
        }
    }
    return best;
}

function lexicalHits(index, text, { rest, names }, eligible) {
    // The question prefix in “银月环有什么用” is not evidence for “银月环有暗槽”.
    rest = rest.replace(/有(?=什么)/g, ' ');
    const anchorText = text.replace(CASUAL, word => ' '.repeat(word.length));
    const candidates = new Map();
    const seen = new Set(), contexts = new Set();
    for (const [word, at, support] of terms(rest)) {
        index.postings ??= buildPostings(index.rows);
        const lookups = /[a-z]/i.test(word) ? [word.toLowerCase(), `=${word}`] : [word];
        for (const term of lookups) {
            const list = index.postings.get(term);
            if (!list) continue;
            const repeated = seen.has(term);
            seen.add(term);
            const maxPhrase = !support && word.charCodeAt(0) >= 0x3400
                ? newPhraseContext(text, at, word, contexts, list.length === 2 ? 4 : 5) : 0;
            for (let j = 0; j < list.length; j += 2) {
                const i = list[j];
                if (eligible && !eligible.has(index.rows[i].key)) continue;
                if (!candidates.has(i)) candidates.set(i, []);
                candidates.get(i).push({ word, at, repeated, support, maxPhrase, unique: list.length === 2,
                    weight: list[j + 1] * (word.length >= 3 ? 1.45 : 1) });
            }
        }
    }
    const result = new Map();
    for (const [i, hits] of candidates) {
        const phrase = findPhrase(index, i, hits, text);
        // Keep every occurrence for proximity, but score each term only once.
        const score = independentScore(hits.filter(x => !x.repeated && !x.support));
        if (phrase) {
            result.set(i, { reason: 'phrase', words: [phrase], score });
            continue;
        }
        // Require a distinctive combination in both texts.
        // A single rare word may resolve a shared name, but cannot trigger alone.
        const anchors = hits.filter(x => !x.support && x.word.length >= 3 && anchorText.startsWith(x.word, x.at));
        const pair = findPair(index, i, anchors, hits, text) ?? findPair(index, i, names, hits, text, true);
        if (pair) result.set(i, { reason: 'clues', words: pair, score });
        else {
            const strongest = anchors.reduce((a, b) => b.unique && (!a || b.weight > a.weight) ? b : a, null);
            if (strongest) result.set(i, { reason: 'partial', words: [strongest.word], score });
        }
    }
    return result;
}

// Priority is used for ordering, never presented as a probability. A weak hit
// cannot enter the result just because there are still free slots.
const PRIORITY = { title: 7, regex: 6, keyword: 5, resolved: 4, phrase: 3, clues: 2, follow: 1, shared: 0, ambiguous: 0, partial: 0, weak: 0 };

function matchMessage(index, visible, eligible) {
    const text = visible.normalize('NFKC');
    const hits = new Map();
    const record = (i, reason, words, score = 0) => {
        const prev = hits.get(i);
        if (!prev || PRIORITY[reason] > prev.priority || (reason === 'shared' && prev.reason === 'weak')) {
            hits.set(i, { reason, words, score, priority: PRIORITY[reason], depth: 0 });
        }
    };
    if (!text) return hits;
    const query = scanNames(index, text, eligible, record);
    for (const { i, regex } of index.patterns) {
        if (eligible && !eligible.has(index.rows[i].key)) continue;
        regex.lastIndex = 0;
        const match = regex.exec(visible);
        if (match) record(i, 'regex', [regex.toString(), match[0].slice(0, 48)].filter(Boolean));
    }
    if (FILLER.test(text)) return hits;
    const evidence = lexicalHits(index, text, query, eligible);
    const shared = new Map();
    for (const [i, hit] of hits) {
        if (hit.reason !== 'shared' || !evidence.has(i)) continue;
        const alias = hit.words[0].toLowerCase();
        shared.set(alias, (shared.get(alias) || 0) + 1);
    }
    for (const [i, lex] of evidence) {
        const prev = hits.get(i);
        if (prev?.priority) {
            prev.score = lex.score;
            if (lex.reason !== 'partial') prev.words.push(...lex.words);
        } else if (prev?.reason === 'shared' && shared.get(prev.words[0].toLowerCase()) === 1) {
            record(i, 'resolved', [...prev.words, ...lex.words], lex.score);
        } else if (lex.reason !== 'partial' || !prev) {
            record(i, lex.reason, lex.words, lex.score);
        }
    }
    return hits;
}

// Index a job only when the profile attributes it to its subject. Claims
// about a visitor, a relative or a former post must not create a link.
// Try the post alone first. In "职业：夜班管理员" the shift is not a venue.
const JOB = /^(?:(?:是|现任|担任|在)?([\u3400-\u9fff]{2,18}?)(?:的|担任)?)??(夜班|白班|日班)?(?:(老板娘?|掌柜|店主|店长|负责人|经理|馆长|院长|校长|掌门)|接待员|前台|柜员|值班员|医师|医生|护士|守卫队长|守卫|门卫|售票员|管理员|服务员)$/;
const ASSIGNMENT = /^(?:(?:负责)?(经营|掌管|管理)着?|常驻|驻守|就职于|任职于)([\u3400-\u9fff]{2,18})$/;
const NIGHT = /深夜|午夜|半夜|夜间|夜里|夜晚|晚上|入夜|夜班|凌晨|夜幕降临|夜色?(?:已经?|渐)?深|天色已晚/;
const DAY = /清晨|早晨|早上|上午|中午|午后|下午|白天|白班|日班/;
const INACTIVE = /曾任|前任|原任|不再|离职|辞职|退休|卸任|调离|调走|迁往|离开|不在|外出|在外地|休假|去世|身亡|停职|闭店|歇业/;
const HISTORY = /^[ \t>*#-]*(?:【|\[)?(?:过往经历|早年经历|过去经历|历史经历)(?:[】\]]|:)/;
const INDIRECT = /曾|过去|以前|当年|从前|原来|已故|听说|据说|计划|打算|亲属|家属|父亲|母亲|父母|朋友|兄弟|姐妹|丈夫|妻子|儿子|女儿|[的之](?:父|母|兄|弟|姐|妹|子|女|妻|夫)|离任|前任|前往|[访游顾常旅过住来]客|客人|来宾|参观者|路过|到访/;
const PAST_POST = /^(?:前(?!台)|原任|原职)/;

function inactive(body) {
    return INACTIVE.test(body) && body.split(/[\n;]/).some(line => !HISTORY.test(line) && INACTIVE.test(line));
}

// Keep fields together only for a single subject. Never join the workplace
// of one person with a second person's duties on a shared roster.
const PROFILE_FIELD = /(?:^|[\n;])[ \t>*#-]*(?:【|\[)?(姓名|身份|职务|职业|职位|工作地点|工作单位|任职地点|任职单位|工作职责|职责|班次)[ \t*]*(?:[】\]][ \t]*:?|:)[ \t*]*([^\n。;!?]{1,96})/g;
function profileFields({ body, title }) {
    const fields = {};
    if (!/[:】\]]/.test(body)) return fields;
    for (const [, key, raw] of body.matchAll(PROFILE_FIELD)) {
        const value = raw.trim();
        const field = key === '姓名' ? 'name' : key.endsWith('职责') ? 'task' : key === '班次' ? 'shift'
            : key.endsWith('地点') || key.endsWith('单位') ? 'place' : 'post';
        if (field === 'name' && value !== title) return null;
        if (fields[field] && (field === 'name' || fields[field] !== value)) return null;
        fields[field] = value;
    }
    return fields;
}

function readDuty(row, fields = profileFields(row)) {
    const { title, body, label } = row;
    if (!title || !fields || (!label && !body.includes(title))) return;
    let line = fields.post ?? body.split(/[。;!?\n]/, 1)[0];
    if (line.startsWith(title)) line = line.slice(title.length).replace(/^[,、:\s]+/, '');
    const [head, next = ''] = line.split(',', 2).map(part => part.trim());
    const job = JOB.exec(head);
    const assignment = !job && ASSIGNMENT.exec(head);
    // An unfamiliar trade needs a named subject, separate explicit fields
    // and a matching service. A title alone cannot supply those facts.
    const needsTask = !job && !assignment;
    if (needsTask && !(fields.name && fields.place && fields.task && fields.post === head
        && /^[\u3400-\u9fff]{2,8}$/.test(head) && !head.includes('的') && !PAST_POST.test(head) && !INDIRECT.test(head))) return;
    if (inactive(body) || /曾经|从前|以前/.test(head)) return;
    const place = job?.[1] || assignment?.[2] || fields.place;
    if (!place || (fields.place && place !== fields.place) || /是|曾|担任|任职|认识|的(?:父|母|兄|弟|姐|妹)/.test(place)) return;
    const owner = Boolean(job?.[3] || assignment?.[1]);
    const task = fields.task || (/^(?:负责|主管|主要负责)|值守|值班/.test(next) ? next : '');
    const hours = [needsTask ? head : job?.[2], fields.shift, !owner && task].filter(Boolean).join(' ');
    const night = NIGHT.test(hours), day = DAY.test(hours);
    if ((night && day) || (!owner && !task && !night && !day)) return;
    return { place, head, task, shift: night ? NIGHT : day ? DAY : null, owner, needsTask, hours: fields.shift,
        workplace: fields.place && !head.includes(place) ? place : '' };
}

const OUTSIDE = /^(?:外|对面|附近|旁|周围|门口|门前|隔壁|不|没|分店|分号)/;
const VENUE = /(?:[馆店局楼堂室所园院坊场宫房居街城厅库镇村宅门山殿部桥区港社舍岛关巷路屋苑庄墅站庙国厂营府校阁市台行派号会班家]|公寓|公司|大学|码头|酒吧|集团|中心|营地|基地|渡口|客栈)(?: |$)/;
const ROLE = /(?:[师匠长员官工士卫医警主厨]|掌柜|经理|主管|主任|负责人|老板娘?|前台|掌门|医生|护士|保安|助手|管家|守门人)$/;
const ROSTER_LINE = /^[ \t]*[-*•][ \t]*([\u3400-\u9fff]{2,5})[ \t]*:[ \t]*([\u3400-\u9fff]{3,36})(?![\u3400-\u9fff])/gm;
function indexDuties({ rows, buckets }) {
    const places = new Map();
    const profiles = new Set(), rosters = [];
    const siteAt = (text, row) => {
        const site = buckets.get(text[0])?.find(a => a.title && a.name.length >= 2 && text.startsWith(a.name));
        const other = rows[site?.i];
        if (other && other !== row && other.world === row.world && !/姓名\s*[:】\]]/.test(other.body)
            && (VENUE.test(other.names) || /(?:^|\n)\s*(?:地址|地理位置|场所类型)\s*:/.test(other.body))) return site.name;
    };
    function add(place, job) {
        if (!places.has(place)) places.set(place, []);
        places.get(place).push(job);
    }
    for (const [i, row] of rows.entries()) {
        const fields = profileFields(row);
        const job = readDuty(row, fields);
        if (job) {
            add(job.place, { i, ...job });
            continue;
        }
        // A named profile can describe an activity without a job title.
        // Bind only an explicit locative to a known venue. An activity
        // always needs matching action words in the current request.
        if (!fields?.name) {
            if (fields && /(?:^|\n)[ \t]*[-*•]/.test(row.body)) rosters.push(i);
            continue;
        }
        if (fields.place || fields.post || inactive(row.body)) continue;
        profiles.add(i);
        if (!row.body.includes('在')) continue;
        for (const line of row.body.split(/[。;!?\n]/)) {
            if (HISTORY.test(line) || INDIRECT.test(line.split(',', 1)[0])) continue;
            const clause = line.slice(line.indexOf(':') + 1).trim();
            const focus = clause.startsWith(row.title) ? clause.slice(row.title.length) : clause;
            const at = /^(?:他|她)?(?:通常|经常|常常|长期|每天|平时|常)?在([\u3400-\u9fff]{4,64})/.exec(focus)?.[1];
            if (!at) continue;
            const site = siteAt(at, row);
            if (!site) continue;
            const task = at.slice(site.length).replace(/^(?:里|内)/, '');
            if (task.length < 2 || task.startsWith('的') || OUTSIDE.test(task)) continue;
            add(site, { i, head: '在' + at, task, needsTask: true, reason: 'activity' });
        }
    }
    // Existing book directories sometimes give a more precise role than
    // standalone job fields. Require the very same phrase in the named
    // profile. The roster itself is never added by this rule.
    for (const source of rosters) {
        const roster = rows[source];
        const members = new Set(), links = [];
        for (const [, name, head] of roster.body.matchAll(ROSTER_LINE)) {
            const named = buckets.get(name[0])?.filter(a => a.title && a.name === name && rows[a.i].world === roster.world);
            if (named?.length !== 1) continue;
            const i = named[0].i;
            members.add(i);
            if (!profiles.has(i) || INDIRECT.test(head) || INACTIVE.test(head)) continue;
            const place = siteAt(head, roster);
            if (!place) continue;
            const task = head.slice(place.length).replace(/^的/, '');
            if (task.length < 2 || OUTSIDE.test(task) || PAST_POST.test(task)) continue;
            const confirmed = rows[i].body.split(/[。;!?\n]/).some(line => {
                const at = line.indexOf(head);
                if (at < 0 || HISTORY.test(line)) return false;
                // Keep the subject and any kinship suffix, ignore later clauses.
                const end = line.indexOf(',', at);
                return !INDIRECT.test(end < 0 ? line : line.slice(0, end));
            });
            if (!confirmed) continue;
            const night = NIGHT.test(task), day = DAY.test(task);
            if (night && day) continue;
            const shift = night ? NIGHT : day ? DAY : null;
            // A matching affiliation alone needs a local task. Only a
            // recognizable post may qualify on an arrival without a task.
            links.push({ i, place, head, task, shift, source, needsTask: !ROLE.test(task), reason: 'roster' });
        }
        if (members.size >= 2) for (const link of links) add(link.place, link);
    }
    return places;
}

const ARRIVAL = /(?:^|,)\s*(?:我们|我|你|他们|她们|他|她)?(?:终于|总算|刚刚|刚|已经|正|缓缓)?((?:推门走进|走进|进了|进入|踏入|步入|跨进|抵达|回到|来到|走到|到达|到了|站在|身处|在|推开|拉开)了?)([\u3400-\u9fff]{2,36})/;
const ENTER_DOOR = /^(?:我|我们|你|他|她)?(?:推开门|推门|开门)(?:走进去|走了进去|进去|进入|而入)[。!！]?$/;
const OFF_SCENE = /听说|据说|传闻|听闻|回忆|回想|曾经|昨天|明天|明年|明晚|下周|假如|如果|要是|梦见|[“”「」『』"]/;
const EXIT = /离开|走了?出|退了?出|出来了|走回|转身离去|回家了|去了|前往|转场|停业|歇业|关门|闭店|没进去|没进门|人去楼空|空无一人|(?:一个人|一人)(?:也|都)?没(?:有|在)|(?:里面|屋里|室内|店内|大厅|大堂)没人/;
const INSIDE = /^(?:$|的?(?:[一二三四五六七八九十]楼)?(?:前台|柜台|大堂|大厅|里|内)|买|卖|找|询问|办理|借|取|看|点餐)/;

function sceneText(message) {
    return message.trimEnd().slice(-180).normalize('NFKC').replace(/^\*{1,2}([^*]+)\*{1,2}$/, '$1').trim();
}

// A short request may borrow the immediately preceding arrival, never
// an older mention. Only its own service words will count as evidence.
function requestText(text) {
    if (!text || text.length > 64) return;
    const request = text.replace(/^[“「『"]([^“”「」『』"]+)[”」』"]$/, '$1');
    if (OFF_SCENE.test(request) || EXIT.test(request) || TOPIC_CHANGE.test(request)
        || /[。!?]\s*\S|不想|不需要|别再|不要|不用|取消|换个|另一个|(?:到|去|(?<!现)在|往)(?!柜台|前台|大堂|侧门|这里|这儿|哪|找|问|办|买|取|还|借)[\u3400-\u9fff]{2,}/.test(request)) return;
    if (/请|帮|麻烦|想|我要|我来|我去|我把|办理|找人|可以|能否|能不能|在哪|怎么|[?]$/.test(request)) return request;
}

function arrival(text, door, request) {
    const parts = text.split(/(?<=[。!?])|\n/).map(s => s.trim()).filter(Boolean);
    const last = parts.at(-1) || '';
    const prior = parts.at(-2) || '';
    // A short interior description may follow the arrival. Never reuse a
    // location across a change of subject or a movement away from it.
    const depth = door || request ? 1 : 0;
    const interior = !depth && /^(?:里面|屋里|屋内|室内|店内|大堂|大厅|门内|院内)/.test(last) && last.length <= 36;
    if (interior && (OFF_SCENE.test(last) || EXIT.test(last) || TOPIC_CHANGE.test(last) || ARRIVAL.test(last) || last.includes('?'))) return;
    if (!depth && prior && !interior && !ARRIVAL.test(last)) request = requestText(last);
    const carry = interior || (!depth && request);
    const sentence = carry ? prior : last;
    if (!sentence || sentence.length > 120 || OFF_SCENE.test(sentence) || sentence.includes('?')) return;
    const start = sentence.match(NIGHT) || sentence.match(DAY);
    const clause = start?.index === 0 ? sentence.slice(start[0].length) : sentence;
    const action = ARRIVAL.exec(clause);
    if (!action || /打算|准备|计划|将要/.test(clause.slice(0, action.index))) return;
    const [, verb, target] = action;
    const after = clause.slice(action.index + action[0].length);
    if (/,(?:我|我们|他|她|你)?(?:又|再|接着|随后)?(?:走进|进入|抵达|来到|回到|走到)/.test(after)) return;
    const opening = /^(?:推开|拉开)/.test(verb);
    const step = opening && after.match(/^,?(?:我|他|她)?(?:走|跨|迈|踏)了?进去/)?.[0];
    if (opening && !step) return;
    const boundary = door ? /^的?(?:门口|门前|入口处?)$/ : opening ? /^的?(?:大|房|木|店)?门$/ : INSIDE;
    // Ignore times in other topics (for example asking about night prices).
    let clock = sentence.slice(0, sentence.length - after.length - target.length - verb.length);
    if (!carry && prior.length <= 14 && /^(?:此时|这时|现在)?(?:已是|已近|正值)?了?[。!]?$/.test(prior.replace(NIGHT, '').replace(DAY, ''))) {
        clock += ' ' + prior;
    }
    clock += ' ' + (after.match(/,(?:此时|这时|眼下|已是|已近|正值)[^,。!?]{1,10}/)?.[0] || '');
    const night = clock.match(NIGHT)?.[0], day = clock.match(DAY)?.[0];
    if (night && day) return;
    return { target, verb, after, boundary, time: night || day, depth, door: door || step, request };
}

function matchScene(index, messages, eligible, hits) {
    const text = sceneText(messages[0]);
    let cue = arrival(text);
    if (!cue && messages[1] && ![...hits.values()].some(hit => hit.priority)) {
        const door = ENTER_DOOR.test(text) && text;
        const request = !door && requestText(text);
        if (door || request) cue = arrival(sceneText(messages[1]), door, request);
    }
    if (!cue) return;
    const { target, verb, after, time, depth, door, request } = cue;
    const duties = index.duties ??= indexDuties(index);
    if (!duties.size) return;
    // Match the longest complete venue. It may be pinned or defined only
    // inside a profile. Use a literal alias only if it has a single owner.
    for (let length = Math.min(18, target.length); length >= 2; length--) {
        const suffix = target.slice(length);
        if (!cue.boundary.test(suffix)) continue;
        const place = target.slice(0, length);
        const anchors = index.buckets.get(place[0])?.filter(a => a.name === place) || [];
        if (anchors.length > 1) return;
        const anchor = anchors[0]?.i;
        const location = index.rows[anchor];
        if (location && eligible && !eligible.has(location.key)) return;
        const pool = duties.get(location?.title || place) ?? duties.get(place);
        if (!pool) {
            if (location) return;
            continue;
        }
        // Without punctuation ARRIVAL captures the action as part of target.
        // Check everything after the actual place, even for a later request.
        const rest = suffix + after;
        if (EXIT.test(rest)) return;
        const tail = request || rest.replace(/^(?:,|\s)+/, '').split(',', 1)[0];
        if (/不想|不要|不用|不必|无需|取消|不需要/.test(tail)) return;
        const words = Array.from(terms(tail), ([word,, support]) => !support && word)
            .filter(word => word && !/负责|办理|值班|值守|主管|想要|可以|帮忙|请问|找人/.test(word));
        const leaders = new Map();
        let score = 0;
        for (const job of pool) {
            const row = index.rows[job.i];
            if (eligible && (!eligible.has(row.key) || (job.source != null && !eligible.has(index.rows[job.source].key)))) continue;
            if (job.reason && location && location.world !== row.world) continue;
            if (hits.get(job.i)?.priority) return;
            if (job.shift && (!time || !job.shift.test(time))) continue;
            const service = words.find(word => job.task.includes(word));
            if ((request || job.needsTask) && !service) continue;
            // Explicit responsibility outranks a shift, then general management.
            const strength = (job.shift ? 2 : 0) + (service ? 3 : 0) || (job.owner ? 1 : job.reason === 'roster' ? .5 : 0);
            if (!strength || strength < score) continue;
            if (strength > score) leaders.clear();
            score = strength;
            leaders.set(job.i, { job, service });
        }
        const action = verb + (door ? target : place);
        if (leaders.size !== 1) {
            for (const [i, { job, service }] of leaders) {
                hits.set(i, { reason: 'sceneTie', words: [action, service, job.head].filter(Boolean), depth, priority: 0, score: 0 });
            }
            return;
        }
        const { job, service } = leaders.values().next().value;
        if (depth && location && !hits.get(anchor)?.priority) {
            hits.set(anchor, { reason: request ? 'venue' : 'door', words: [action, request ? service : door],
                depth, priority: request ? .25 : .75, score: 0 });
        }
        const visit = [job.shift && time, action].filter(Boolean);
        const intent = [door, service].filter(Boolean);
        const profile = [job.workplace, job.head, job.hours, !job.reason && service && job.task].filter(Boolean);
        hits.set(job.i, { reason: job.reason || 'scene', roster: index.rows[job.source]?.key,
            proof: { visit, intent, profile }, words: [...visit, ...intent, job.workplace, job.head].filter(Boolean),
            depth, priority: .5, score });
        return;
    }
}

// References may use two previous turns. Arrivals use at most one.
export function recall(index, newestFirst, eligible) {
    const current = newestFirst[0] || '';
    const hits = matchMessage(index, current, eligible);
    const shared = new Set(), clues = new Set();
    for (const [i, hit] of hits) {
        if (hit.reason === 'shared') shared.add(i);
        if (hit.reason === 'partial') clues.add(i);
    }
    const hasAnswer = [...hits.values()].some(hit => hit.priority);
    const follow = current.length <= 48 && !FILLER.test(current) && !TOPIC_CHANGE.test(current)
        && (FOLLOW_UP.test(current) || (shared.size && /呢|哪|[?？]|怎么|[他她它]/.test(current)));
    if (!hasAnswer && follow) {
        for (let depth = 1; depth <= 2 && depth < newestFirst.length; depth++) {
            const earlier = newestFirst[depth];
            const turn = matchMessage(index, earlier, eligible);
            const named = [...turn].filter(([, h]) => h.priority >= PRIORITY.resolved);
            if (!named.length) {
                if (TOPIC_CHANGE.test(earlier) || [...turn.values()].some(h => h.priority || h.reason === 'shared')) break;
                continue;
            }
            const possible = named.filter(([i]) => (!shared.size || shared.has(i)) && (!clues.size || clues.has(i)));
            if (possible.length === 1) {
                const [i, previous] = possible[0];
                hits.set(i, { reason: 'follow', priority: PRIORITY.follow, score: 0, depth,
                    words: [...(hits.get(i)?.words || []), previous.words[0]] });
            } else if (possible.length > 1) {
                for (const [i, previous] of possible) {
                    hits.set(i, { reason: 'ambiguous', priority: 0, score: 0, depth, words: [previous.words[0]] });
                }
            }
            break;
        }
    }
    if (current) matchScene(index, newestFirst, eligible, hits);
    return new Map(Array.from(hits, ([i, hit]) => {
        const row = index.rows[i];
        // Only an implicitly identified job profile can need its title in
        // the prompt. Never copy a free-form comment into the entry.
        if (row.label && ['scene', 'phrase', 'clues', 'resolved'].includes(hit.reason)
            && !row.body.includes(row.label) && (hit.reason === 'scene' || readDuty(row))) hit.label = row.label;
        return [row.key, hit];
    }));
}
