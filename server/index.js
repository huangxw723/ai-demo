const path = require("path");
const express = require("express");
const cors = require("cors");
const dotenv = require("dotenv");
const { v4: uuidv4 } = require("uuid");
const { z } = require("zod");

dotenv.config();

const PORT = Number(process.env.PORT || 5174);
const MOCK_MODE = String(process.env.MOCK_MODE || "").toLowerCase() === "true";

const OPENAI_API_KEY = process.env.OPENAI_API_KEY || "";
const OPENAI_BASE_URL = (process.env.OPENAI_BASE_URL || "https://api.openai.com").replace(/\/+$/, "");
const OPENAI_MODEL = process.env.OPENAI_MODEL || "gpt-4.1-mini";

/** @type {Map<string, {id: string, story: string, solution: string, history: Array<{role:'user'|'ai'|'system', content:string}>, createdAt: number}>} */
const games = new Map();

const app = express();
app.use(cors());
app.use(express.json({ limit: "1mb" }));
app.use(
  "/",
  express.static(path.join(__dirname, "public"), {
    etag: false,
    lastModified: false,
    setHeaders(res, filePath) {
      if (filePath.endsWith(".html")) {
        res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
        res.setHeader("Pragma", "no-cache");
        res.setHeader("Expires", "0");
        res.setHeader("Surrogate-Control", "no-store");
      }
    }
  })
);

function pickMockGame() {
  return {
    story:
      "一个男人走进酒吧，向酒保要了一杯水。酒保突然掏出一把枪对着他。男人愣了一下，随后说了声“谢谢”，就离开了。",
    solution:
      "男人打嗝打得很厉害，想喝水止嗝。酒保看出来后，用枪吓了他一下把嗝吓停了。男人不需要水了，所以道谢离开。"
  };
}

function mockJudge(question) {
  const q = String(question || "").trim().toLowerCase();
  if (!q) return "无关";
  const yesKeywords = ["打嗝", "嗝", "吓", "惊", "吓唬", "吓一跳", "止嗝", "吓停"];
  const noKeywords = ["抢劫", "杀", "谋杀", "犯罪", "打伤", "开枪", "射击", "劫持"];
  if (yesKeywords.some((k) => q.includes(k))) return "是";
  if (noKeywords.some((k) => q.includes(k))) return "否";
  return "无关";
}

async function openAiChatJson({ messages, responseSchema }) {
  if (!OPENAI_API_KEY) throw new Error("OPENAI_API_KEY 未配置");

  const url = `${OPENAI_BASE_URL}/v1/chat/completions`;
  const res = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${OPENAI_API_KEY}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      model: OPENAI_MODEL,
      temperature: 0.3,
      messages,
      response_format: { type: "json_object" }
    })
  });

  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`上游AI请求失败：${res.status} ${res.statusText} ${text}`.slice(0, 800));
  }

  const data = await res.json();
  const content = data?.choices?.[0]?.message?.content;
  if (!content) throw new Error("上游AI返回为空");

  let parsed;
  try {
    parsed = JSON.parse(content);
  } catch {
    throw new Error("上游AI未返回合法JSON");
  }

  return responseSchema.parse(parsed);
}

async function generateGame() {
  if (MOCK_MODE || !OPENAI_API_KEY) return pickMockGame();
  const schema = z.object({ story: z.string().min(10), solution: z.string().min(20) });
  return await openAiChatJson({
    responseSchema: schema,
    messages: [
      {
        role: "system",
        content:
          "你是海龟汤主持人。你只输出JSON对象，不要输出多余文本。请生成一则可推理的海龟汤：story为汤面（2-4句），solution为汤底（清晰解释真相）。避免超自然设定，保证逻辑自洽。"
      },
      { role: "user", content: "生成一个新的海龟汤。" }
    ]
  });
}

async function judgeAnswer({ question, solution, story }) {
  if (MOCK_MODE || !OPENAI_API_KEY) return { answer: mockJudge(question) };
  const schema = z.object({ answer: z.enum(["是", "否", "无关"]) });
  return await openAiChatJson({
    responseSchema: schema,
    messages: [
      {
        role: "system",
        content:
          "你是海龟汤主持人。你必须严格根据汤底判断玩家问题是否为真/假/无关，并且只能输出JSON：{answer:\"是\"|\"否\"|\"无关\"}。不要解释。"
      },
      { role: "system", content: `汤面：${story}` },
      { role: "system", content: `汤底：${solution}` },
      { role: "user", content: `玩家问题：${String(question || "")}` }
    ]
  });
}

app.post("/api/game/new", async (_req, res) => {
  try {
    const { story, solution } = await generateGame();
    const id = uuidv4();
    games.set(id, { id, story, solution, history: [], createdAt: Date.now() });
    res.json({ gameId: id, story });
  } catch (e) {
    res.status(500).json({ error: String(e?.message || e) });
  }
});

app.post("/api/game/ask", async (req, res) => {
  const schema = z.object({ gameId: z.string().min(8), question: z.string().min(1).max(500) });
  try {
    const { gameId, question } = schema.parse(req.body);
    const game = games.get(gameId);
    if (!game) return res.status(404).json({ error: "gameId不存在或已过期" });
    game.history.push({ role: "user", content: question });
    const { answer } = await judgeAnswer({ question, solution: game.solution, story: game.story });
    game.history.push({ role: "ai", content: answer });
    res.json({ answer, history: game.history });
  } catch (e) {
    res.status(400).json({ error: String(e?.message || e) });
  }
});

app.get("/api/game/solution", (req, res) => {
  const schema = z.object({ gameId: z.string().min(8) });
  try {
    const { gameId } = schema.parse(req.query);
    const game = games.get(gameId);
    if (!game) return res.status(404).json({ error: "gameId不存在或已过期" });
    res.json({ solution: game.solution });
  } catch (e) {
    res.status(400).json({ error: String(e?.message || e) });
  }
});

app.listen(PORT, () => {
  console.log(`AI海龟汤已启动: http://localhost:${PORT}`);
});

