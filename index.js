import express from "express";

const app = express();
const PORT = process.env.PORT || 3000;

const BOT_TOKEN = process.env.BOT_TOKEN;
const OWNER_CHAT_ID = process.env.CHAT_ID ? String(process.env.CHAT_ID).trim() : "";

const GITHUB_TOKEN = process.env.GITHUB_TOKEN;
const GH_OWNER = process.env.GH_OWNER;
const GH_REPO = process.env.GH_REPO;
const GH_BRANCH = process.env.GH_BRANCH || "main";
const GH_FOLDER = (process.env.GH_FOLDER || "hosted-pages").replace(/^\/+|\/+$/g, "");
const GH_PAGES_BASE = (process.env.GH_PAGES_BASE || "").replace(/\/+$/g, "");

const TG_API = BOT_TOKEN ? `https://api.telegram.org/bot${BOT_TOKEN}` : "";

app.use((req, res, next) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  if (req.method === "OPTIONS") return res.sendStatus(204);
  next();
});

app.use(express.json({ limit: "128kb" }));

app.get("/", (_req, res) => {
  res.status(200).json({ status: "ok", service: "tg-html-host-tracker" });
});

async function sendTelegramMessage(chatId, text, extra = {}) {
  if (!TG_API || !chatId) return null;
  const resp = await fetch(`${TG_API}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      chat_id: chatId,
      text,
      disable_web_page_preview: true,
      ...extra
    })
  });
  return resp.json().catch(() => null);
}

function sanitizeHtmlFilename(rawName = "page.html") {
  const base = String(rawName)
    .split("/").pop()
    .split("\\").pop()
    .replace(/\.html?$/i, "")
    .toLowerCase()
    .replace(/[^a-z0-9-_]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return `${base || `page-${Date.now()}`}.html`;
}

async function uploadHtmlToGitHub(fileName, htmlContent) {
  if (!GITHUB_TOKEN || !GH_OWNER || !GH_REPO) {
    throw new Error("GitHub environment variables missing (GITHUB_TOKEN, GH_OWNER, GH_REPO)");
  }

  const repoPath = GH_FOLDER ? `${GH_FOLDER}/${fileName}` : fileName;
  const apiUrl = `https://api.github.com/repos/${GH_OWNER}/${GH_REPO}/contents/${encodeURIComponent(repoPath).replace(/%2F/g, "/")}`;

  const headers = {
    Authorization: `Bearer ${GITHUB_TOKEN}`,
    Accept: "application/vnd.github+json",
    "Content-Type": "application/json",
    "User-Agent": "tg-html-host-bot"
  };

  let existingSha = null;
  const checkResp = await fetch(`${apiUrl}?ref=${encodeURIComponent(GH_BRANCH)}`, { headers });
  if (checkResp.ok) {
    const existing = await checkResp.json();
    if (existing?.sha) existingSha = existing.sha;
  }

  const payload = {
    message: `Publish ${repoPath} via Telegram Bot`,
    content: Buffer.from(htmlContent, "utf8").toString("base64"),
    branch: GH_BRANCH,
    ...(existingSha ? { sha: existingSha } : {})
  };

  const putResp = await fetch(apiUrl, {
    method: "PUT",
    headers,
    body: JSON.stringify(payload)
  });

  if (!putResp.ok) {
    const errText = await putResp.text();
    throw new Error(`GitHub upload failed (${putResp.status}): ${errText}`);
  }

  const liveUrl = GH_PAGES_BASE
    ? `${GH_PAGES_BASE}/${repoPath}`
    : `https://${GH_OWNER}.github.io/${GH_REPO}/${repoPath}`;

  return { repoPath, liveUrl };
}

async function downloadTelegramFileText(fileId) {
  const infoResp = await fetch(`${TG_API}/getFile?file_id=${encodeURIComponent(fileId)}`);
  const info = await infoResp.json();
  if (!info?.ok || !info?.result?.file_path) {
    throw new Error("Could not fetch file metadata from Telegram");
  }

  const fileUrl = `https://api.telegram.org/file/bot${BOT_TOKEN}/${info.result.file_path}`;
  const fileResp = await fetch(fileUrl);
  if (!fileResp.ok) {
    throw new Error(`Failed to download file from Telegram (${fileResp.status})`);
  }

  return fileResp.text();
}

async function handleTelegramUpdate(update) {
  const msg = update?.message;
  if (!msg) return;

  const chatId = String(msg.chat?.id || "");
  if (OWNER_CHAT_ID && chatId !== OWNER_CHAT_ID) {
    await sendTelegramMessage(chatId, "⛔ এই বটটি শুধুমাত্র অনুমোদিত অ্যাডমিনের জন্য।");
    return;
  }

  if (msg.text === "/start" || msg.text === "/help") {
    await sendTelegramMessage(
      chatId,
      [
        "🤖 *TG HTML Host & Tracker Bot চালু আছে*",
        "",
        "• একটি `.html` ফাইল পাঠালে সেটি GitHub-এ আপলোড হয়ে লাইভ লিংক পাবেন।",
        "• ফাইলে `data-tg=\"লেবেল\"` ও `data-tg-send` এবং ট্র্যাকিং `<script>` যুক্ত থাকলে ভিজিট ও ইনপুট এখানে আসবে।"
      ].join("\n"),
      { parse_mode: "Markdown" }
    );
    return;
  }

  const doc = msg.document;
  if (doc) {
    const isHtml =
      /\.html?$/i.test(doc.file_name || "") || doc.mime_type === "text/html";

    if (!isHtml) {
      await sendTelegramMessage(chatId, "⚠️ অনুগ্রহ করে একটি বৈধ `.html` ফাইল পাঠান।");
      return;
    }

    await sendTelegramMessage(chatId, `⏳ \`${doc.file_name}\` আপলোড হচ্ছে...`, {
      parse_mode: "Markdown"
    });

    try {
      const htmlContent = await downloadTelegramFileText(doc.file_id);
      const safeName = sanitizeHtmlFilename(doc.file_name);
      const { repoPath, liveUrl } = await uploadHtmlToGitHub(safeName, htmlContent);

      await sendTelegramMessage(
        chatId,
        [
          "✅ *ফাইল সফলভাবে পাবলিশ হয়েছে!*",
          `📄 ফাইল: \`${repoPath}\``,
          `🌐 লিংক: ${liveUrl}`,
          "ℹ️ GitHub Pages প্রথমবার চালু হলে বা আপডেট হলে লাইভ হতে কয়েক সেকেন্ড থেকে ১ মিনিট লাগতে পারে।"
        ].join("\n"),
        { parse_mode: "Markdown" }
      );
    } catch (err) {
      console.error("Upload error:", err);
      await sendTelegramMessage(chatId, `❌ আপলোড ব্যর্থ হয়েছে: ${err.message}`);
    }
  }
}

let pollingOffset = 0;
let pollingActive = false;

async function startTelegramPolling() {
  if (!TG_API || pollingActive) return;
  pollingActive = true;
  console.log("Telegram polling started...");

  while (pollingActive) {
    try {
      const url = `${TG_API}/getUpdates?timeout=25&offset=${pollingOffset}`;
      const resp = await fetch(url);
      if (!resp.ok) {
        await new Promise((r) => setTimeout(r, 3000));
        continue;
      }

      const data = await resp.json();
      if (data?.ok && Array.isArray(data.result)) {
        for (const item of data.result) {
          pollingOffset = item.update_id + 1;
          await handleTelegramUpdate(item);
        }
      }
    } catch (err) {
      console.error("Polling error:", err.message);
      await new Promise((r) => setTimeout(r, 3000));
    }
  }
}

app.post("/track", async (req, res) => {
  try {
    const { event, page, url, data } = req.body || {};
    const targetChat = OWNER_CHAT_ID;

    if (!targetChat) {
      return res.status(200).json({ ok: true, warning: "CHAT_ID not configured" });
    }

    if (event === "visit") {
      await sendTelegramMessage(
        targetChat,
        `👀 নতুন ভিজিট\n• পেজ: ${page || "অজানা"}\n• লিংক: ${url || ""}`
      );
    } else if (data && typeof data === "object") {
      const entries = Object.entries(data).filter(
        ([k, v]) => String(k).trim() && String(v ?? "").trim()
      );
      if (entries.length) {
        const formatted = entries.map(([k, v]) => `• ${String(k).trim()}: ${String(v).trim()}`).join("\n");
        await sendTelegramMessage(
          targetChat,
          `📩 নতুন তথ্য (${page || "পেজ"})\n${formatted}`
        );
      }
    }

    res.status(200).json({ ok: true });
  } catch (err) {
    console.error("/track error:", err);
    res.status(500).json({ ok: false });
  }
});

app.listen(PORT, () => {
  console.log(`Server listening on port ${PORT}`);
  startTelegramPolling();
});
