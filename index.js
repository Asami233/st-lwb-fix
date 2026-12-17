// 小白X总结补丁：让剧情总结必须返回人物关系、人物档案和世界状态
// 只在小白X的剧情总结请求发出时修改提示词，不改小白X的文件，也不碰正常聊天

const GENERATE_PATH = '/api/backends/chat-completions/generate';
const PREFILL = '下面重新生成完整JSON。';
const TRENDS = '破裂、厌恶、反感、陌生、投缘、亲密、交融';

const textOf = content => typeof content === 'string'
    ? content
    : Array.isArray(content) ? content.map(p => (typeof p === 'string' ? p : p?.text || '')).join('') : '';

function appendText(message, text) {
    if (Array.isArray(message.content)) message.content.push({ type: 'text', text });
    else message.content = `${message.content || ''}${text}`;
}

function replaceText(message, from, to) {
    if (typeof message.content === 'string') {
        message.content = message.content.replaceAll(from, to);
    } else if (Array.isArray(message.content)) {
        for (const part of message.content) {
            if (typeof part?.text === 'string') part.text = part.text.replaceAll(from, to);
        }
    }
}

// 3.0.2 的进度是 0～1 的小数，新版是 0～100 的整数，跟着原提示词走
function requirement(all) {
    const progress = all.includes('"progress": 0.0-1.0') ? '0.0～1.0 的小数' : '0～100 的整数';
    return `

【输出前必须核对】JSON 里除了 events，还必须包含 newCharacters、arcUpdates、factUpdates 三个字段，这次不得省略。
1. arcUpdates：新对话中每个有实际戏份的主要角色各写一条，包含 name、trajectory、progress（${progress}）、newMoment。已有总结里还没有角色弧光的，必须新建。
2. factUpdates 里的人物关系：新对话中有互动的主要角色之间，每个方向各写一条，格式为 {"s":"角色甲","p":"对角色乙的看法","o":"具体看法和缘由","isState":true,"trend":"投缘"}。p 必须严格写成“对X的看法”，trend 只能从这些词里选一个：${TRENDS}。
3. factUpdates 里的世界状态：写出新对话确认的身份、所在位置、物品归属、生死、规则等事实。
4. 已有总结或事实图谱里缺少上述内容时，根据新对话补上；已经有且没有变化的不用重复。没有依据的不要编造。
5. 篇幅不够时压缩 events 的文字，不要省略这三个字段。
只输出一个完整的 JSON 对象。`;
}

export function patchBody(body) {
    const messages = body?.messages;
    if (!Array.isArray(messages)) return false;
    const all = messages.map(m => textOf(m?.content)).join('\n');
    if (!all.includes('Summary Specialist') || !all.includes('"mindful_prelude"')
        || !all.includes('"arcUpdates"') || !all.includes('"factUpdates"')) return false;

    for (const m of messages) {
        replaceText(m, '- factUpdates 可为空数组\n', '');
        replaceText(m, '- 只输出有变化的条目，确保少、硬、稳定', '- 输出新出现、有变化，以及已有图谱里缺少的条目');
    }

    // 新版 Gemini 不接受以 assistant 结尾的请求，顺手去掉旧版的预填充
    const tail = messages[messages.length - 1];
    if (tail?.role === 'assistant' && textOf(tail.content).trim() === PREFILL) messages.pop();

    const last = messages[messages.length - 1];
    if (last?.role === 'user') appendText(last, requirement(all));
    else messages.push({ role: 'user', content: requirement(all).trim() });
    return true;
}

function pieceText(data) {
    const choice = data?.choices?.[0];
    const parts = data?.candidates?.[0]?.content?.parts;
    return textOf(choice?.delta?.content ?? choice?.message?.content ?? choice?.text)
        || (Array.isArray(parts) ? parts.filter(p => !p.thought).map(p => p.text || '').join('') : '')
        || data?.delta?.text
        || textOf(data?.content);
}

export function replyText(raw) {
    try {
        return pieceText(JSON.parse(raw));
    } catch { /* 不是整段 JSON，按流式解析 */ }
    let out = '';
    for (const line of raw.split(/\r?\n/)) {
        if (!line.startsWith('data:')) continue;
        try {
            out += pieceText(JSON.parse(line.slice(5))) || '';
        } catch { /* [DONE] 等 */ }
    }
    return out;
}

export function inspect(text) {
    const start = text.indexOf('{');
    const end = text.lastIndexOf('}');
    if (start < 0 || end <= start) return null;
    let json;
    try {
        json = JSON.parse(text.slice(start, end + 1).replace(/,(\s*[}\]])/g, '$1'));
    } catch {
        return null;
    }
    const facts = Array.isArray(json.factUpdates) ? json.factUpdates.filter(f => f && !f.retracted) : [];
    const relations = facts.filter(f => /^对.+的/.test(String(f.p || '').trim())).length;
    return { arcs: Array.isArray(json.arcUpdates) ? json.arcUpdates.length : 0, relations, facts: facts.length - relations };
}

async function report(response) {
    if (!response.ok) return;
    const result = inspect(replyText(await response.text()));
    // 读不懂的返回交给小白X自己报错
    if (!result) return;
    const line = `模型返回：档案 ${result.arcs} 条，关系 ${result.relations} 条，世界状态 ${result.facts} 条`;
    console.log('[小白X总结补丁]', line);
    const level = result.arcs && result.relations ? 'success' : 'warning';
    window.toastr?.[level]?.(line, '小白X总结');
}

function install() {
    if (window.__lwbSummaryFix) return;
    window.__lwbSummaryFix = true;
    const original = window.fetch;
    window.fetch = async function (input, init) {
        let patched = false;
        try {
            const url = typeof input === 'string' ? input : input?.url || String(input || '');
            if (url.includes(GENERATE_PATH) && typeof init?.body === 'string' && init.body.includes('mindful_prelude')) {
                const body = JSON.parse(init.body);
                patched = patchBody(body);
                if (patched) init = { ...init, body: JSON.stringify(body) };
            }
        } catch (err) {
            console.warn('[小白X总结补丁] 没能修改请求，按原样发送', err);
        }
        const response = await original.call(this, input, init);
        if (patched) {
            try {
                report(response.clone()).catch(() => {});
            } catch { /* 只影响提示，不影响总结 */ }
        }
        return response;
    };
}

if (typeof window !== 'undefined') install();
