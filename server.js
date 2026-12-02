const express = require('express');
const fs = require('fs');
// API Key などの環境変数は .env.local から読み込む
require('dotenv').config({ path: '.env.local' });

const app = express();
const PORT = process.env.PORT || 8080;

app.use(express.json());
app.use(express.static('public'));

// ===== 設定 =====
// 利用するLLMプロバイダを選択します（'openai' または 'gemini'）
const PROVIDER = 'openai';

// プロバイダごとに利用するモデル
const MODELS = {
    openai: 'gpt-6-luna',        // OpenAI（デフォルト）
    gemini: 'gemini-4-hydrogen', // Google Gemini
};
const MODEL = MODELS[PROVIDER];

let promptTemplate;
try {
    promptTemplate = fs.readFileSync('prompt.md', 'utf8');
} catch (error) {
    console.error('Error reading prompt.md:', error);
    process.exit(1);
}

const OPENAI_API_ENDPOINT = 'https://api.openai.com/v1/chat/completions';
const GEMINI_API_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta/models/';

// public/ 内の .html 一覧を返す（index.html がこの一覧を使ってリンクを表示する）
app.get('/api/pages', (req, res) => {
    const files = fs.readdirSync('public')
        .filter(name => name.endsWith('.html') && name !== 'index.html');
    res.json(files);
});

// 問題数の上限（過剰なリクエストでトークンを浪費しないようにする）
const MAX_COUNT = 20;

app.post('/api/', async (req, res) => {
    try {
        // title と、変数置換に使うその他のキーを受け取る
        // （prompt.md がプロンプトを定義するので、リクエストでの上書きは許可しない）
        const { title = 'Generated Content', ...variables } = req.body;

        // count が指定されている場合は 1〜MAX_COUNT の範囲に収める
        if (variables.count !== undefined) {
            const count = Number(variables.count);
            if (!Number.isInteger(count) || count < 1 || count > MAX_COUNT) {
                return res.status(400).json({
                    error: `count must be an integer between 1 and ${MAX_COUNT}`,
                });
            }
        }

        // prompt.md のテンプレート変数 ${key} をリクエストの値で置換する
        const isMalatangRequest = ["初級", "中級", "上級"].includes(variables.difficulty);
        let requestedTargetPrice = null;
        if (isMalatangRequest) {
            if (variables.targetPrice !== undefined && variables.targetPrice !== '') {
                requestedTargetPrice = Number(variables.targetPrice);
                if (!Number.isInteger(requestedTargetPrice) || requestedTargetPrice < 800 || requestedTargetPrice > 2000) {
                    return res.status(400).json({ error: 'targetPrice must be an integer between 800 and 2000' });
                }
                variables.targetPrice = JSON.stringify(requestedTargetPrice);
            } else {
                variables.targetPrice = JSON.stringify('指定なし');
            }
        }
        const selectedPrompt = isMalatangRequest
            ? fs.readFileSync('prompt-malatang.md', 'utf8')
            : promptTemplate;
        const finalPrompt = fillTemplate(selectedPrompt, variables);

        let result;
        if (PROVIDER === 'openai') {
            result = await callOpenAI(finalPrompt, isMalatangRequest, requestedTargetPrice);
        } else if (PROVIDER === 'gemini') {
            result = await callGemini(finalPrompt, isMalatangRequest, requestedTargetPrice);
        } else {
            return res.status(400).json({ error: 'Invalid provider configuration' });
        }

        res.json({
            title: title,
            data: result,
        });

    } catch (error) {
        // 詳細はサーバーログにのみ出力し、クライアントには汎用メッセージを返す
        console.error('API Error:', error);
        res.status(500).json({ error: 'Failed to generate content. Please try again.' });
    }
});

// prompt.md 内の ${key} を variables の値で安全に置換する
function fillTemplate(template, variables) {
    return template.replace(/\$\{(\w+)\}/g, (match, key) => {
        return Object.prototype.hasOwnProperty.call(variables, key)
            ? String(variables[key])
            : match; // 対応する値がなければそのまま残す
    });
}

async function callOpenAI(prompt, preserveObject = false, requestedTargetPrice = null) {
    const apiKey = process.env.OPENAI_API_KEY;
    if (!apiKey) {
        throw new Error('OPENAI_API_KEY environment variable is not set');
    }

    const response = await fetch(OPENAI_API_ENDPOINT, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${apiKey}`
        },
        body: JSON.stringify({
            model: MODEL,
            messages: [
                { role: 'system', content: prompt }
            ],
            max_completion_tokens: 2000,
            response_format: { type: "json_object" }
        })
    });

    if (!response.ok) {
        const error = await response.json();
        throw new Error(error.error?.message || 'OpenAI API error');
    }

    const data = await response.json();
    const responseText = data.choices[0].message.content;
    return preserveObject ? parseGeneratedObject(responseText, requestedTargetPrice) : extractArray(responseText);
}

async function callGemini(prompt, preserveObject = false, requestedTargetPrice = null) {
    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) {
        throw new Error('GEMINI_API_KEY environment variable is not set');
    }

    const response = await fetch(`${GEMINI_API_BASE_URL}${MODEL}:generateContent?key=${apiKey}`, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json'
        },
        body: JSON.stringify({
            contents: [{
                parts: [{ text: prompt }]
            }],
            generationConfig: {
                // 思考型モデルでは思考トークンもこの上限に含まれるため、余裕を持たせる
                maxOutputTokens: 8192,
                response_mime_type: "application/json",
                // クイズ生成に深い思考は不要。HIGH（既定）だと思考で上限に達し JSON が途中で切れることがある
                thinkingConfig: { thinkingLevel: "LOW" }
            }
        })
    });

    if (!response.ok) {
        const error = await response.json();
        throw new Error(error.error?.message || 'Gemini API error');
    }

    const data = await response.json();
    const responseText = data.candidates[0].content.parts[0].text;
    return preserveObject ? parseGeneratedObject(responseText, requestedTargetPrice) : extractArray(responseText);
}

// 麻辣湯では目標金額などを含むオブジェクト全体をクライアントへ渡す。
function parseGeneratedObject(responseText, requestedTargetPrice = null) {
    let parsedData;
    try {
        parsedData = JSON.parse(responseText);
    } catch (parseError) {
        throw new Error('Failed to parse LLM response: ' + parseError.message);
    }

    if (!parsedData || typeof parsedData !== 'object' || Array.isArray(parsedData) || !Array.isArray(parsedData.ingredients)) {
        throw new Error('The LLM response must be an object with an ingredients array.');
    }

    return ensureReachableTarget(parsedData, requestedTargetPrice);
}

// 指定金額は必ず維持し、未指定時は到達可能な目標額に補正する。
function ensureReachableTarget(data, requestedTargetPrice = null) {
    const prices = data.ingredients
        .map((item) => Number(item.price))
        .filter((price) => Number.isInteger(price) && price > 0);
    if (prices.length === 0) {
        throw new Error('The LLM response does not contain valid ingredient prices.');
    }

    const originalTarget = Number(data.targetPrice);
    const target = requestedTargetPrice ?? (
        Number.isInteger(originalTarget) && originalTarget >= 800 && originalTarget <= 2000
            ? originalTarget
            : 1400
    );
    const reachable = new Set([0]);

    // 同じ具材を複数回追加できるため、無制限ナップサックで到達額を調べる。
    for (let amount = 1; amount <= 2000; amount += 1) {
        if (prices.some((price) => amount >= price && reachable.has(amount - price))) {
            reachable.add(amount);
        }
    }

    if (reachable.has(target)) {
        data.targetPrice = target;
        return data;
    }

    if (requestedTargetPrice !== null) {
        // 指定金額が作れない場合は具材価格を調整し、指定額を必ず作れるようにする。
        const itemCount = Math.ceil(target / 300);
        const basePrice = Math.floor(target / itemCount);
        const remainder = target % itemCount;
        data.ingredients.slice(0, itemCount).forEach((item, index) => {
            item.price = basePrice + (index < remainder ? 1 : 0);
        });
        data.targetPrice = target;
        return data;
    }

    let nearestTarget = null;
    for (let amount = 800; amount <= 2000; amount += 1) {
        if (!reachable.has(amount)) continue;
        if (nearestTarget === null || Math.abs(amount - target) < Math.abs(nearestTarget - target)) {
            nearestTarget = amount;
        }
    }

    if (nearestTarget === null) {
        throw new Error('Could not create a reachable target price.');
    }

    data.targetPrice = nearestTarget;
    return data;
}

// LLM が返した JSON 文字列をパースし、最初に見つかった配列を取り出す
function extractArray(responseText) {
    let parsedData;
    try {
        parsedData = JSON.parse(responseText);
    } catch (parseError) {
        throw new Error('Failed to parse LLM response: ' + parseError.message);
    }

    const arrayData = Object.values(parsedData).find(Array.isArray);
    if (!arrayData) {
        throw new Error('No array found in the LLM response object.');
    }
    return arrayData;
}

app.listen(PORT, () => {
    console.log(`Server running on http://localhost:${PORT}`);
    console.log(`Config: ${PROVIDER} - ${MODEL}`);
});
