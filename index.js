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

// ---------- 诊断记录：只留在内存里，不含接口地址和密钥 ----------
const diag = { hooked: false, seen: 0, last: null };

const ctx = () => window.SillyTavern?.getContext?.();

// 当前聊天里小白X实际存下来的数量，和模型返回的对比就知道丢在哪一步
export function storedCounts(metadata) {
    const json = metadata?.extensions?.LittleWhiteBox?.storySummary?.json;
    if (!json) return null;
    const facts = (json.facts || []).filter(f => f && !f.retracted);
    const relations = facts.filter(f => /^对.+的/.test(String(f.p || '').trim())).length;
    return { events: (json.events || []).length, arcs: (json.arcs || []).length, relations, facts: facts.length - relations };
}

async function lwbVersion() {
    try {
        const res = await fetch('/scripts/extensions/third-party/LittleWhiteBox/manifest.json', { cache: 'no-store' });
        return res.ok ? (await res.json()).version || '未知' : '没找到';
    } catch {
        return '没找到';
    }
}

async function report(response, entry) {
    entry.status = response.status;
    const raw = await response.text();
    entry.reply = replyText(raw) || '';
    if (!response.ok || !entry.reply) {
        entry.reply ||= raw.slice(0, 2000);
        entry.result = response.ok ? '没读到正文' : '接口报错';
        return renderDiag();
    }
    const result = inspect(entry.reply);
    if (!result) {
        entry.result = '返回的 JSON 不完整（可能被截断）';
        window.toastr?.warning?.(entry.result, '小白X总结');
        return renderDiag();
    }
    entry.result = `档案 ${result.arcs}，关系 ${result.relations}，世界状态 ${result.facts}`;
    const line = `模型返回：档案 ${result.arcs} 条，关系 ${result.relations} 条，世界状态 ${result.facts} 条`;
    console.log('[小白X总结补丁]', line);
    window.toastr?.[result.arcs && result.relations ? 'success' : 'warning']?.(line, '小白X总结');
    renderDiag();
}

async function diagText(withReply) {
    const stored = storedCounts(ctx()?.chatMetadata);
    const last = diag.last;
    const lines = [
        `补丁 1.1.0：${diag.hooked && window.fetch?.__lwbSummaryFix ? '已生效' : '已加载（请求可能经过其他扩展）'}`,
        `小白X版本：${await lwbVersion()}`,
        `本次打开后拦截到的总结：${diag.seen} 次`,
        last ? `最近一次：${last.time}，模型 ${last.model}，状态 ${last.status ?? '等待返回'}` : '最近一次：还没有',
        last ? `模型返回：${last.result || '等待返回'}` : '',
        stored
            ? `当前聊天已保存：时间线 ${stored.events}，档案 ${stored.arcs}，关系 ${stored.relations}，世界状态 ${stored.facts}`
            : '当前聊天已保存：没读到总结数据',
    ].filter(Boolean);
    if (withReply && last?.reply) lines.push('', '--- 模型原文 ---', last.reply);
    return lines.join('\n');
}

async function renderDiag() {
    const box = document.querySelector('.lwb-fix-text');
    if (box) box.textContent = await diagText(false);
}

async function copyText(text) {
    try {
        await navigator.clipboard.writeText(text);
        window.toastr?.success?.('已复制');
    } catch {
        window.toastr?.warning?.('复制失败，请直接截图');
    }
}

function buildPanel(container) {
    if (document.querySelector('.lwb-fix-panel')) return;
    const panel = document.createElement('div');
    panel.className = 'lwb-fix-panel';
    panel.innerHTML = `
        <div class="inline-drawer">
            <div class="inline-drawer-toggle inline-drawer-header">
                <b>小白X总结补丁</b>
                <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
            </div>
            <div class="inline-drawer-content">
                <div class="lwb-fix-text" style="white-space:pre-wrap;line-height:1.7;padding:6px 0"></div>
                <div style="display:flex;gap:8px;flex-wrap:wrap">
                    <div class="menu_button lwb-fix-refresh" style="width:auto">刷新</div>
                    <div class="menu_button lwb-fix-copy" style="width:auto">复制诊断和模型原文</div>
                </div>
                <small>模型原文里有剧情内容，发给别人前留意一下。</small>
            </div>
        </div>`;
    container.appendChild(panel);
    panel.querySelector('.lwb-fix-refresh').addEventListener('click', renderDiag);
    panel.querySelector('.lwb-fix-copy').addEventListener('click', async () => copyText(await diagText(true)));
    panel.querySelector('.inline-drawer-toggle').addEventListener('click', renderDiag);
    renderDiag();
}

function mountPanel(tries = 0) {
    const container = document.getElementById('extensions_settings2') || document.getElementById('extensions_settings');
    if (container) buildPanel(container);
    else if (tries < 60) setTimeout(() => mountPanel(tries + 1), 500);
}

function install() {
    if (window.__lwbSummaryFix) return;
    window.__lwbSummaryFix = true;
    const original = window.fetch;
    const patchedFetch = async function (input, init) {
        let entry = null;
        try {
            const url = typeof input === 'string' ? input : input?.url || String(input || '');
            if (url.includes(GENERATE_PATH) && typeof init?.body === 'string' && init.body.includes('mindful_prelude')) {
                const body = JSON.parse(init.body);
                if (patchBody(body)) {
                    init = { ...init, body: JSON.stringify(body) };
                    entry = { time: new Date().toLocaleTimeString(), model: String(body.model || '未知') };
                    diag.seen++;
                    diag.last = entry;
                }
            }
        } catch (err) {
            console.warn('[小白X总结补丁] 没能修改请求，按原样发送', err);
        }
        let response;
        try {
            response = await original.call(this, input, init);
        } catch (err) {
            if (entry) entry.result = `请求失败：${err?.message || err}`;
            throw err;
        }
        if (entry) {
            try {
                report(response.clone(), entry).catch((err) => { entry.result = `读取返回失败：${err?.message || err}`; });
            } catch { /* 只影响诊断，不影响总结 */ }
        }
        return response;
    };
    patchedFetch.__lwbSummaryFix = true;
    window.fetch = patchedFetch;
    diag.hooked = true;
}

if (typeof window !== 'undefined') {
    install();
    if (typeof document !== 'undefined') mountPanel();
}
