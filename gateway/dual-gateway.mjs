// 🔀 双模型网关：文字→8080 文本模型；图片→8081 视觉描述→8080 回答
import http from 'node:http';

const PORT = 5300;
const TEXT_API = 'http://127.0.0.1:8080/v1/chat/completions';
const VISION_API = 'http://127.0.0.1:8081/v1/chat/completions';

function hasImage(content) {
    return Array.isArray(content) && content.some(p => p && p.type === 'image_url');
}

async function callModel(url, messages) {
    const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'local', messages, stream: false }),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${await res.text()}`);
    return await res.json();
}

const server = http.createServer(async (req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Headers', '*');
    res.setHeader('Access-Control-Allow-Methods', 'POST, GET, OPTIONS');
    if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }

    if (req.url !== '/v1/chat/completions' || req.method !== 'POST') {
        res.writeHead(404); return res.end('not found');
    }

    let body = '';
    req.on('data', c => body += c);
    req.on('end', async () => {
        try {
            const payload = JSON.parse(body || '{}');
            const messages = payload.messages || [];
            const wantStream = !!payload.stream;
            const last = [...messages].reverse().find(m => m.role === 'user');

            let finalMessages = messages;
            if (last && hasImage(last.content)) {
                console.log('🖼️ 检测到图片 → 视觉模型 8081 先看');
                const v = await callModel(VISION_API, [
                    { role: 'system', content: '你是图片识别助手，请用中文详细描述这张图片：主体、场景、文字等。' },
                    { role: 'user', content: last.content }
                ]);
                const desc = v?.choices?.[0]?.message?.content || '（视觉模型没有返回描述）';
                console.log('🖼️ 描述:', desc.slice(0, 80));
                finalMessages = messages.map((m) => {
                    if (m !== last) return m;
                    const textParts = Array.isArray(m.content)
                        ? m.content.filter(p => p.type === 'text').map(p => p.text).join('\n')
                        : String(m.content || '');
                    return { role: 'user', content: `【图片内容描述】${desc}\n\n${textParts}` };
                });
            } else {
                console.log('💬 纯文字 → 文本模型 8080');
            }

            const t = await callModel(TEXT_API, finalMessages);
            const reply = t?.choices?.[0]?.message?.content || '（文本模型没有返回内容）';
            const out = {
                id: 'gateway-' + Date.now(),
                object: 'chat.completion',
                created: Math.floor(Date.now() / 1000),
                model: 'dual-gateway',
                choices: [{ index: 0, message: { role: 'assistant', content: reply }, finish_reason: 'stop' }]
            };

            if (!wantStream) {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify(out));
            }
            res.writeHead(200, {
                'Content-Type': 'text/event-stream',
                'Cache-Control': 'no-cache',
                'Connection': 'keep-alive',
            });
            res.write(`data: ${JSON.stringify({ ...out, choices: [{ index: 0, delta: { role: 'assistant', content: reply }, finish_reason: null }] })}\n\n`);
            res.write(`data: ${JSON.stringify({ ...out, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`);
            res.write('data: [DONE]\n\n');
            res.end();
        } catch (e) {
            console.log('网关错误:', e.message);
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: { message: e.message } }));
        }
    });
});

server.listen(PORT, '0.0.0.0', () => {
    console.log(`🔀 双模型网关已启动：http://127.0.0.1:${PORT}`);
    console.log(`   文字 → 8080 文本模型`);
    console.log(`   图片 → 8081 视觉模型 → 描述 → 8080`);
});