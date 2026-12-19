// Local World Info retrieval. All inputs are plain text and active book entries.
// No model, embeddings, network access or persistent chat index.
const STOP = new Set(('这个 那个 这些 那些 他们 她们 我们 你们 这里 那里 这样 那样 知道 看到 看着 ' +
    '什么 怎么 为什么 然后 还是 已经 现在 自己 一个 一下 一些 只是 没有 就是 如果 可以 时候 因为 ' +
    '所以 但是 还有 说着 说道 开始 继续 起来 过来 出去 进行 需要 可能 一直 非常 对方 角色 人物 介绍 ' +
    'the and are you she that this for with her his from was have').split(' '));
// Break up function words before slicing, otherwise their edges create false evidence.
const DISCOURSE = /为什么|怎么(?:样)?|什么(?:时候)?|有没有|会不会|好不好|能不能|是不是|没有|已经|刚才|现在|今天|昨天|明天|这次|然后|于是|好像|似乎|([看想问说听试等瞧走笑])\1/g;
const FOLLOW_UP = /(?:那件|那位|那次|那些|这件|这位|刚才|先前|后来呢|结果呢|接着呢|还记得|下落|[他她它](?:们)?(?:呢|的|还|现在|怎么|到底|在|说|有|是|会|去|要|能|想|[？?])|^(?:[他她它]|那人|此人)|\b(?:he|she|they|that one)\b)/i;
const FILLER = /^(?:嗯|好[的吧啊]?|哦|是[啊的]?|行|知道了|继续|笑了笑|ok(?:ay)?|yes|no|[\s\p{P}\p{S}])+$/iu;

function plain(text) {
    return String(text ?? '').normalize('NFKC')
        .replace(/<!--[\s\S]*?-->|<(think|thinking|reasoning)\b[^>]*>[\s\S]*?<\/\1>|<[^<>\n]{1,100}>|\{\{[^{}\n]+\}\}/gi, ' ')
        .replace(/^@@[^\n]*/gm, ' ');
}

// Keep offsets so overlapping bigrams/trigrams cannot count as independent clues.
function* terms(text) {
    const clean = text.replace(DISCOURSE, word => ' '.repeat(word.length));
    for (const match of clean.matchAll(/[\u3400-\u9fff]+|[a-z0-9][a-z0-9_-]+/gi)) {
        const word = match[0];
        if (word.charCodeAt(0) < 0x3400) {
            if (!STOP.has(word.toLowerCase()) && !/^\d+$/.test(word)) yield [word, match.index];
            continue;
        }
        for (let i = 0; i < word.length - 1; i++) {
            for (let size = 2; size <= 3 && i + size <= word.length; size++) {
                const token = word.slice(i, i + size);
                if (!/[的了着吗呢吧啊呀哦嗯嘛啦]/.test(token) && !STOP.has(token)) yield [token, match.index + i];
            }
        }
    }
}

function buildPostings(rows) {
    const postings = new Map();
    // BM25F: normalize term frequency separately for the names, description and body.
    for (const [field, weight, b] of [['names', 2.8, 0.35], ['description', 1.8, 0.5], ['body', 1, 0.65]]) {
        const lengths = rows.map(row => row[field].length);
        const present = lengths.filter(n => n > 0);
        if (!present.length) continue;
        const average = present.reduce((a, n) => a + n, 0) / present.length;
        for (const [i, row] of rows.entries()) {
            const norm = weight / (1 - b + b * lengths[i] / average);
            for (const [word] of terms(row[field])) {
                const term = row.sensitive && /[a-z]/i.test(word) ? `=${word}` : word.toLowerCase();
                if (!postings.has(term)) postings.set(term, new Map());
                const docs = postings.get(term);
                docs.set(i, (docs.get(i) || 0) + norm);
            }
        }
    }
    const maxIdf = Math.log((rows.length + 1) / 1.5);
    for (const [term, docs] of postings) {
        const idf = Math.log((rows.length + 1) / (docs.size + 0.5)) / maxIdf;
        if (rows.length >= 6 && docs.size > rows.length * 0.45) {
            postings.delete(term);
            continue;
        }
        for (const [i, tf] of docs) docs.set(i, idf * (2.2 * tf) / (1.2 + tf));
    }
    return postings;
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

// Longest non-overlapping aliases, with all owners retained for ambiguous names.
function scanNames(index, text, onMatch, eligible) {
    const lower = text.toLowerCase();
    const unclaimed = [];
    let last = 0;
    for (let start = 0; start < lower.length; start++) {
        const bucket = index.buckets.get(lower[start]);
        if (!bucket) continue;
        let length = 0;
        const owners = [];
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
        onMatch(owners);
        unclaimed.push(text.slice(last, start));
        last = start + length;
        start = last - 1;
    }
    unclaimed.push(text.slice(last));
    return unclaimed.join(' ');
}

function buildGraph(index) {
    const neighbors = new Map(index.rows.map(row => [row.key, new Map()]));
    const inDegree = new Map();
    let edgeCount = 0;
    for (const row of index.rows) {
        const seen = new Set();
        scanNames(index, row.body, owners => {
            if (owners.length !== 1) return;
            const alias = owners[0];
            const target = index.rows[alias.i].key;
            if (target === row.key || alias.name.length < 2) return;
            if (!seen.has(target)) inDegree.set(target, (inDegree.get(target) || 0) + 1);
            seen.add(target);
            const prev = neighbors.get(row.key).get(target) || 0;
            const weight = alias.title ? 2 : 1;
            if (prev >= weight) return;
            if (!prev) edgeCount++;
            neighbors.get(row.key).set(target, weight);
            neighbors.get(target).set(row.key, weight);
        });
    }
    for (const [key, edges] of neighbors) {
        const ranked = Array.from(edges, ([key, weight]) => ({ key, weight }));
        ranked.sort((a, b) => b.weight - a.weight || (inDegree.get(a.key) || 0) - (inDegree.get(b.key) || 0));
        neighbors.set(key, ranked);
    }
    return { neighbors, inDegree, edgeCount };
}

export function buildRecallIndex(documents, parseRegex) {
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
        return { key: doc.key, sensitive: doc.sensitive, names: [...names.values()].join(' '),
            description: plain(doc.description), body: plain(doc.content) };
    });
    for (const bucket of buckets.values()) bucket.sort((a, b) => b.name.length - a.name.length);
    const index = { rows, buckets, patterns, postings: buildPostings(rows) };
    index.graph = buildGraph(index);
    return index;
}

// A query term can contribute only once. Prefer the strongest non-overlapping spans.
function lexicalHits(index, text) {
    const candidates = new Map();
    const seen = new Set();
    for (const [word, at] of terms(text)) {
        // The second lookup is for case-sensitive Latin text. Chinese shares one posting list.
        const lookups = /[a-z]/i.test(word) ? [word.toLowerCase(), `=${word}`] : [word];
        for (const term of lookups) {
            const docs = index.postings.get(term);
            if (!docs || seen.has(term)) continue;
            seen.add(term);
            for (const [i, weight] of docs) {
                if (!candidates.has(i)) candidates.set(i, []);
                candidates.get(i).push({ word, at, weight: weight * (word.length >= 3 ? 1.45 : 1) });
            }
        }
    }
    const result = new Map();
    for (const [i, hits] of candidates) {
        // terms() yields spans in increasing end order. Weighted interval scheduling
        // lets two adjacent bigrams beat a single overlapping trigram on a four-character clue.
        const best = [{ score: 0, count: 0 }];
        for (const hit of hits) {
            let n = best.length - 1;
            while (n && hits[n - 1].at + hits[n - 1].word.length > hit.at) n--;
            const prev = best[n];
            const score = prev.score + hit.weight;
            const skip = best[best.length - 1];
            best.push(score > skip.score ? { score, count: prev.count + 1, hit, prev } : skip);
        }
        let node = best[best.length - 1];
        if (node.count < 2) continue;
        const heat = Math.min(82, Math.round(94 * (1 - Math.exp(-node.score / 1.95))));
        const words = [];
        let start = Infinity;
        while (node.hit) {
            const { at, word } = node.hit;
            if (at + word.length === start) words[0] = word + words[0];
            else {
                words.unshift(word);
                if (words.length > 3) words.pop();
            }
            start = at;
            node = node.prev;
        }
        result.set(i, { heat, words: words.map(x => x.slice(0, 24)) });
    }
    return result;
}

function scoreMessage(index, raw, eligible) {
    const text = plain(raw);
    const hits = new Map();
    const record = (i, heat, reason, label) => {
        const prev = hits.get(i);
        if (!prev || heat > prev.heat) hits.set(i, { heat, reason, matchedKeys: [label] });
    };
    const rest = scanNames(index, text, owners => {
        const titles = owners.filter(x => x.title);
        for (const { i, name, title } of owners) {
            const ambiguous = owners.length > 1 && !(title && titles.length === 1);
            const weak = ambiguous || (name.length === 1 && text.trim() !== name) || STOP.has(name.toLowerCase());
            const heat = weak ? 23 : title ? 91 : 82;
            record(i, heat, weak ? 'weak' : title ? 'title' : 'keyword', name);
        }
    }, eligible);
    for (const { i, regex } of index.patterns) {
        if (eligible && !eligible.has(index.rows[i].key)) continue;
        regex.lastIndex = 0;
        if (regex.test(raw)) record(i, 88, 'regex', regex.toString());
    }
    if (FILLER.test(text)) return hits;
    for (const [i, lex] of lexicalHits(index, rest)) {
        if (eligible && !eligible.has(index.rows[i].key)) continue;
        const prev = hits.get(i);
        if (!prev) hits.set(i, { heat: lex.heat, reason: 'lexical', matchedKeys: lex.words });
        else {
            // A shared alias needs independent evidence. An exact match is already strong.
            prev.heat = prev.reason === 'weak' ? Math.min(88, 23 + lex.heat) : Math.min(99, prev.heat + Math.round(lex.heat / 8));
            prev.reason = 'combined';
            prev.matchedKeys.push(...lex.words);
        }
    }
    return hits;
}

export function recall(index, newestFirst, dbState, eligible) {
    const hits = new Map();
    const current = newestFirst[0]?.text || '';
    let followUp = FOLLOW_UP.test(current);
    const filler = FILLER.test(current);
    for (const [depth, message] of newestFirst.entries()) {
        const turn = scoreMessage(index, message.text, eligible);
        const explicit = [...turn.values()].filter(h => h.heat >= 70 && h.reason !== 'lexical');
        if (!depth && explicit.length) followUp = false;
        const resolve = followUp && (depth === 1 || depth === 2) && explicit.length === 1;
        for (const [i, hit] of turn) {
            const key = index.rows[i].key;
            let factor = depth === 0 ? 1 : 0.55 * Math.pow(0.62, depth - 1);
            if (depth && filler) factor *= 0.25;
            if (depth && hit.reason === 'lexical') factor *= Math.min(0.75, 100 / message.text.length);
            const linked = resolve && hit === explicit[0];
            if (linked) factor = 0.94;
            const heat = Math.round(hit.heat * factor);
            if (heat > (hits.get(key)?.heat || 0)) {
                hits.set(key, { heat, reason: linked ? 'follow_up' : depth ? 'recent' : hit.reason, matchedKeys: hit.matchedKeys, depth });
            }
        }
        // No arbitrary choice when the nearest turn names several people.
        if (depth && explicit.length) followUp = false;
    }
    const present = new Set();
    if (dbState) scanNames(index, plain(dbState), owners => {
        if (owners.length === 1 && owners[0].name.length >= 2) present.add(index.rows[owners[0].i].key);
    }, eligible);
    return { hits, present };
}
