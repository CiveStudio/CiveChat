// 🔀 双模型网关（Anthropic Messages API 兼容，适配 chat-demo）
// 文字 → 8080 文本模型；图片 → 8081 视觉描述 → 8080 回答
import http from 'node:http';

const PORT = 5300;
const TEXT_API = 'http://127.0.0.1:8080/v1/chat/completions';
const VISION_API = 'http://127.0.0.1:8081/v1/chat/completions';

function toOpenAIContent(content) {
    if (typeof content === 'string') return content;
    if (!Array.isArray(content)) return String(content || '');
    const parts = [];
    for (const block of content) {
        if (!block) continue;
        if (block.type === 'text') parts.push({ type: 'text', text: block.text || '' });
        else if (block.type === 'image' && block.source) {
            if (block.source.type === 'base64') {
                parts.push({ type: 'image_url', image_url: { url: `data:${block.source.media_type || 'image/jpeg'};base64,${block.source.data}` } });
            } else if (block.source.type === 'url') {
                parts.push({ type: 'image_url', image_url: { url: block.source.url } });
            }
        }
    }
    return parts;
}

function hasImage(msgs) {
    return msgs.some(m => Array.isArray(m.content) && m.content.some(b => b && b.type === 'image'));
}

async function callModel(url, messages, enableThinking = false) {
    const tryCall = async (withThinking) => {
        const body = { model: 'local', messages, stream: false };
        if (withThinking) body.chat_template_kwargs = { enable_thinking: true };
        const res = await fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
        });
        return res;
    };
    let res = await tryCall(enableThinking);
    // 老版本 llama.cpp 不认 chat_template_kwargs，降级重试
    if (!res.ok && enableThinking) res = await tryCall(false);
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${await res.text()}`);
    const j = await res.json();
    const msg = j?.choices?.[0]?.message || {};
    return { content: msg.content || '', reasoning: msg.reasoning_content || '' };
}

function sse(res, event, data) {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

const server = http.createServer(async (req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Headers', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
    if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }

    if (req.method === 'GET' && req.url === '/models') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ object: 'list', data: [{ id: 'dual-gateway', object: 'model' }] }));
    }

    if (req.method === 'DELETE' && req.url.startsWith('/anthropic/v1/files/')) {
        res.writeHead(204); return res.end();
    }

    if (req.method === 'POST' && req.url.startsWith('/anthropic/v1/files')) {
        // 附件上传暂不支持（返回占位）
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ id: 'file_' + Date.now(), type: 'file', size_bytes: 0 }));
    }

    if (req.method === 'POST' && req.url === '/anthropic/v1/messages') {
        let body = '';
        req.on('data', c => body += c);
        req.on('end', async () => {
            try {
                const payload = JSON.parse(body || '{}');
                const system = payload.system;
                const rawMessages = payload.messages || [];
                const hasImg = hasImage(rawMessages);

                const messages = [];
                if (system) {
                    const sysText = typeof system === 'string'
                        ? system
                        : (Array.isArray(system) ? system.map(b => b.text || '').join('\n') : '');
                    if (sysText) messages.push({ role: 'system', content: sysText });
                }

                for (const m of rawMessages) {
                    const role = m.role === 'assistant' ? 'assistant' : 'user';
                    const content = toOpenAIContent(m.content);
                    if (hasImg && role === 'user' && Array.isArray(content) && content.some(p => p.type === 'image_url')) {
                        console.log('🖼️ 视觉模型 8081 看图中...');
                        const textParts = content.filter(p => p.type === 'text').map(p => p.text).join('\n');
                        const vDesc = await callModel(VISION_API, [
                            { role: 'system', content: '你是图片识别助手，请用中文详细描述这张图片：主体、场景、文字等。' },
                            { role: 'user', content }
                        ]);
                        console.log('🖼️ 描述:', vDesc.slice(0, 80));
                        messages.push({ role, content: `【图片内容描述】${vDesc}\n\n${textParts}` });
                    } else {
                        messages.push({ role, content });
                    }
                }

                console.log(hasImg ? '💬 图片+文字 → 文本模型 8080' : '💬 文字 → 文本模型 8080');
                const result = await callModel(TEXT_API, messages, true);
                const reply = result.content;
                const reasoning = result.reasoning;

                res.writeHead(200, {
                    'Content-Type': 'text/event-stream',
                    'Cache-Control': 'no-cache',
                    'Connection': 'keep-alive',
                });
                const msgId = 'msg_' + Date.now();
                sse(res, 'message_start', {
                    type: 'message_start',
                    message: { id: msgId, type: 'message', role: 'assistant', model: 'dual-gateway', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } }
                });
                let blockIndex = 0;
                if (reasoning) {
                    sse(res, 'content_block_start', { type: 'content_block_start', index: blockIndex, content_block: { type: 'thinking', thinking: '' } });
                    sse(res, 'content_block_delta', { type: 'content_block_delta', index: blockIndex, delta: { type: 'thinking_delta', thinking: reasoning } });
                    sse(res, 'content_block_stop', { type: 'content_block_stop', index: blockIndex });
                    blockIndex++;
                }
                sse(res, 'content_block_start', { type: 'content_block_start', index: blockIndex, content_block: { type: 'text', text: '' } });
                sse(res, 'content_block_delta', { type: 'content_block_delta', index: blockIndex, delta: { type: 'text_delta', text: reply } });
                sse(res, 'content_block_stop', { type: 'content_block_stop', index: blockIndex });
                sse(res, 'message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } });
                sse(res, 'message_stop', { type: 'message_stop' });
                res.end();
            } catch (e) {
                console.log('网关错误:', e.message);
                if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: { message: e.message } }));
            }
        });
        return;
    }

    res.writeHead(404); res.end('not found');
});

server.listen(PORT, '0.0.0.0', () => {
    console.log(`🔀 双模型网关（Anthropic 兼容）已启动：http://127.0.0.1:${PORT}`);
    console.log(`   文字 → 8080 文本模型`);
    console.log(`   图片 → 8081 视觉模型 → 描述 → 8080`);
});