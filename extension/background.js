const BRIDGE_BASE = "http://127.0.0.1:8787";
const GEMINI_URL = "https://gemini.google.com/app";
const BRIDGE_HEADERS = { "X-Gemini-Bridge": "1" };

let polling = false;

function waitForTabComplete(tabId, timeoutMs = 15000) {
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      chrome.tabs.onUpdated.removeListener(listener);
      clearTimeout(timer);
      setTimeout(resolve, 1200);
    };
    const listener = (id, info) => {
      if (id === tabId && info.status === "complete") finish();
    };
    chrome.tabs.onUpdated.addListener(listener);
    const timer = setTimeout(finish, timeoutMs);
  });
}

async function findOrOpenGeminiTab(newChat) {
  const tabs = await chrome.tabs.query({ url: ["https://gemini.google.com/*"] });
  let tab = tabs.find((t) => t.url && t.url.includes("gemini.google.com/app")) || tabs[0];

  if (!tab) {
    const win = await chrome.windows.getLastFocused({ windowTypes: ["normal"] }).catch(() => null);
    tab = await chrome.tabs.create({
      ...(win?.id ? { windowId: win.id } : {}),
      url: GEMINI_URL,
      active: false,
      pinned: true,
    });
    await waitForTabComplete(tab.id, 15000);
  } else {
    if (tab.discarded) {
      const wait = waitForTabComplete(tab.id, 15000);
      await chrome.tabs.reload(tab.id);
      await wait;
    } else if (newChat) {
      const wait = waitForTabComplete(tab.id, 15000);
      await chrome.tabs.update(tab.id, { url: GEMINI_URL });
      await wait;
    }
  }

  // Prevent Chrome Memory Saver from discarding the bridge tab
  try {
    await chrome.tabs.update(tab.id, { autoDiscardable: false });
  } catch {}

  return tab;
}

// Runs inside the existing logged-in https://gemini.google.com/app tab
async function pageExecutePrompt(promptText, timeoutMs) {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  let editor = null;
  const edDeadline = Date.now() + 12000;
  while (Date.now() < edDeadline) {
    editor = document.querySelector(
      "div.ql-editor[contenteditable='true'], rich-textarea [contenteditable='true'], [role='textbox'][contenteditable='true']"
    );
    if (editor && editor.getBoundingClientRect().height > 0) break;
    await sleep(400);
  }
  if (!editor) {
    return {
      ok: false,
      error: "Gemini 입력창을 찾지 못했습니다. 기존 Chrome에서 gemini.google.com 로그인 상태를 확인해 주세요.",
    };
  }

  const getResponses = () => [...document.querySelectorAll("model-response, message-content")];
  const beforeCount = getResponses().length;

  editor.focus();
  document.execCommand("selectAll", false, null);
  document.execCommand("delete", false, null);
  const inserted = document.execCommand("insertText", false, promptText);
  if (!inserted) {
    editor.innerText = promptText;
    editor.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: promptText }));
  }
  await sleep(600);

  // Exclude both [disabled] and [aria-disabled='true'] (Gemini uses aria-disabled)
  const sendSelectors = [
    "button.send-button:not([disabled]):not([aria-disabled='true'])",
    "button[aria-label*='보내기']:not([disabled]):not([aria-disabled='true'])",
    "button[aria-label*='Send']:not([disabled]):not([aria-disabled='true'])",
    "button[aria-label*='전송']:not([disabled]):not([aria-disabled='true'])",
  ];
  let clicked = false;
  for (const sel of sendSelectors) {
    const btn = document.querySelector(sel);
    if (btn && btn.getBoundingClientRect().width > 0) {
      btn.click();
      clicked = true;
      break;
    }
  }
  if (!clicked) {
    editor.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", keyCode: 13, bubbles: true }));
  }

  const respDeadline = Date.now() + (timeoutMs || 180000);
  let lastText = "";
  let stableTicks = 0;

  while (Date.now() < respDeadline) {
    await sleep(800);
    const nodes = getResponses();
    const latest = nodes.length > 0 ? nodes[nodes.length - 1] : null;
    const text = latest ? (latest.innerText || "").trim() : "";
    const stopBtn = document.querySelector("button[aria-label*='중지'], button[aria-label*='Stop'], button.stop-button");
    const isStreaming = Boolean(stopBtn && stopBtn.getBoundingClientRect().width > 0);

    if (nodes.length > beforeCount && text.length > 0) {
      if (!isStreaming && text === lastText) {
        stableTicks += 1;
        if (stableTicks >= 2) break;
      } else {
        stableTicks = 0;
        lastText = text;
      }
    }
  }

  if (!lastText || stableTicks < 2) {
    return {
      ok: false,
      error: "Gemini 응답이 완료되기 전에 시간 초과되었습니다.",
      partial: lastText || undefined,
    };
  }
  return { ok: true, response: lastText };
}

async function handleJob(job) {
  if (job.type === "open_gemini") {
    try {
      const tab = await findOrOpenGeminiTab(false);
      await chrome.tabs.update(tab.id, { active: true });
      if (tab.windowId) {
        await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
      }
      await fetch(`${BRIDGE_BASE}/ext/result`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...BRIDGE_HEADERS },
        body: JSON.stringify({ id: job.id, ok: true, opened: true }),
      });
    } catch (err) {
      try {
        await fetch(`${BRIDGE_BASE}/ext/result`, {
          method: "POST",
          headers: { "Content-Type": "application/json", ...BRIDGE_HEADERS },
          body: JSON.stringify({ id: job.id, ok: false, error: err?.message || String(err) }),
        });
      } catch {}
    }
    return;
  }

  // Keep MV3 service worker alive while executeScript awaits Gemini streaming (up to 180s)
  const keepAlive = setInterval(() => {
    try { chrome.runtime.getPlatformInfo(() => {}); } catch {}
  }, 20000);

  try {
    const tab = await findOrOpenGeminiTab(job.newChat !== false);
    const results = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: pageExecutePrompt,
      args: [job.prompt, job.timeoutMs || 180000],
    });
    const payload = results?.[0]?.result || { ok: false, error: "Script execution returned empty result" };
    await fetch(`${BRIDGE_BASE}/ext/result`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...BRIDGE_HEADERS },
      body: JSON.stringify({ id: job.id, ...payload }),
    });
  } catch (err) {
    try {
      await fetch(`${BRIDGE_BASE}/ext/result`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...BRIDGE_HEADERS },
        body: JSON.stringify({ id: job.id, ok: false, error: err?.message || String(err) }),
      });
    } catch {}
  } finally {
    clearInterval(keepAlive);
  }
}

async function pollLoop() {
  if (polling) return;
  polling = true;
  try {
    while (true) {
      try {
        const res = await fetch(`${BRIDGE_BASE}/ext/poll`, {
          cache: "no-store",
          headers: BRIDGE_HEADERS,
        });
        if (!res.ok) {
          await new Promise((r) => setTimeout(r, 4000));
          continue;
        }
        const data = await res.json();
        if (data?.job) {
          await handleJob(data.job);
        }
      } catch {
        await new Promise((r) => setTimeout(r, 4000));
      }
    }
  } finally {
    polling = false;
  }
}

chrome.runtime.onInstalled.addListener(() => {
  chrome.alarms.create("keepalive", { periodInMinutes: 0.5 });
  pollLoop();
});

chrome.runtime.onStartup.addListener(() => {
  chrome.alarms.create("keepalive", { periodInMinutes: 0.5 });
  pollLoop();
});

chrome.alarms.onAlarm.addListener(() => {
  pollLoop();
});

pollLoop();
