import "./style.css";
import { ALL_ITEMS, SCORE_CATEGORIES, SCALE_FACTOR, evaluateHorse, getRankedEvaluations } from "./scoring.js";
import { buildFormationTicket, estimateTrioOdds } from "./ticket.js";
import { registerPwaUpdates } from "./pwa.js";

// ========================================================================
// 1. 中央競馬（JRA）全10場・理論配点（比例配分×100/89）定義
//    ・騎手と調教師の成績統計、馬体重、調教の評価は採点に入れない
//    ・除外3要素分（11点）を残りの全19項目（計89点）へ比例配分して100点にする
// ========================================================================
const JRA_COURSES = ["札幌", "函館", "福島", "新潟", "東京", "中山", "中京", "京都", "阪神", "小倉"];
const RACE_NUMBERS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12];

// ========================================================================
// 2. 日付・枠番ユーティリティ
// ========================================================================
const WEEKDAYS_JA = ["日", "月", "火", "水", "木", "金", "土"];

function formatIsoDate(dateObj) {
  const y = dateObj.getFullYear();
  const m = String(dateObj.getMonth() + 1).padStart(2, "0");
  const d = String(dateObj.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function formatDateShort(isoStr) {
  if (!isoStr || !/^\d{4}-\d{2}-\d{2}$/.test(isoStr)) return isoStr || "";
  const [y, m, d] = isoStr.split("-").map(Number);
  const dt = new Date(y, m - 1, d);
  return `${m}/${d}(${WEEKDAYS_JA[dt.getDay()]})`;
}

function getUpcomingWeekendDates() {
  const now = new Date();
  const day = now.getDay(); // 0=日..6=土
  // 直近の土曜・日曜を計算（今日が土日なら今週末）
  const satDiff = day === 0 ? -1 : (6 - day);
  const sat = new Date(now.getFullYear(), now.getMonth(), now.getDate() + satDiff);
  const sun = new Date(sat.getFullYear(), sat.getMonth(), sat.getDate() + 1);
  return {
    today: formatIsoDate(now),
    sat: formatIsoDate(sat),
    sun: formatIsoDate(sun)
  };
}

/** JRA標準の枠番割当（出走頭数に応じた1〜8枠） */
function computeJraWaku(no, total) {
  if (total <= 8) return Math.max(1, Math.min(8, no));
  const counts = [1, 1, 1, 1, 1, 1, 1, 1];
  let rem = total - 8;
  for (let w = 7; w >= 0 && rem > 0; w--) { counts[w]++; rem--; }
  for (let w = 7; w >= 0 && rem > 0; w--) { counts[w]++; rem--; }
  let acc = 0;
  for (let w = 0; w < 8; w++) {
    acc += counts[w];
    if (no <= acc) return w + 1;
  }
  return 8;
}

function makeRaceKey(date, course, raceNum) {
  return `${date}_${course}_${raceNum}R`;
}

// ========================================================================
// 3. アプリ状態管理（サンプルなし：ユーザーが指定して出したレースのみ保持）
// ========================================================================
const STORAGE_KEY = "jra_theory_100pt_app_v5";
const wkInit = getUpcomingWeekendDates();

const appState = {
  races: [],
  activeTab: "races", // races | predict | ticket | finished
  selectedRaceId: null,
  selectedFinishedId: null,
  predictTarget: "summary", // "summary" または 馬番(数値)
  // ユーザーが自由に指定する「日付・開催地・レース番号」
  picker: {
    date: wkInit.sat,
    course: "東京",
    raceNum: 11
  },
  pages: {
    races: 0,
    predict: 0,
    ticket: 0,
    finished: 0
  }
};

let activeAbortController = null;

// APIキー・モデル設定（端末内のみ保存。予想データとは別キー）
const SETTINGS_KEY = "jra_theory_settings_v1";
const DEFAULT_MODEL = "gemini-flash-latest";
const settings = { apiKey: "", model: DEFAULT_MODEL };
function loadSettings() {
  try {
    const s = JSON.parse(localStorage.getItem(SETTINGS_KEY) || "{}");
    if (typeof s.apiKey === "string") settings.apiKey = s.apiKey;
    if (typeof s.model === "string" && s.model.trim()) settings.model = s.model.trim();
  } catch (e) { /* noop */ }
}
function saveSettings() {
  try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings)); } catch (e) { /* noop */ }
}

function loadState() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw);
    if (parsed && Array.isArray(parsed.races)) {
      // サンプルデータは一切読み込まない
      appState.races = parsed.races.filter(r => r && !r.isSample);
      const actives = appState.races.filter(r => !r.isFinished);
      appState.selectedRaceId = actives.length > 0 ? actives[0].id : null;
      const fins = appState.races.filter(r => r.isFinished);
      appState.selectedFinishedId = fins.length > 0 ? fins[0].id : null;
    }
    if (parsed && parsed.picker && parsed.picker.date) {
      appState.picker = parsed.picker;
    }
  } catch (e) {
    console.warn("保存データの読み込みをスキップ:", e);
  }
}

function saveState() {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({
      races: appState.races,
      picker: appState.picker
    }));
  } catch (e) {
    console.warn("保存スキップ:", e);
  }
}

function getActiveRaces() {
  return appState.races.filter(r => !r.isFinished);
}

function getFinishedRaces() {
  return appState.races.filter(r => r.isFinished);
}

function getCurrentRace() {
  if (appState.activeTab === "finished") {
    const fins = getFinishedRaces();
    return fins.find(r => r.id === appState.selectedFinishedId) || fins[0] || null;
  }
  const actives = getActiveRaces();
  return actives.find(r => r.id === appState.selectedRaceId) || actives[0] || null;
}

function findRaceByPicker(date, course, raceNum) {
  return appState.races.find(r => r.raceDate === date && r.course === course && Number(r.raceNum) === Number(raceNum)) || null;
}

// ========================================================================
// 5. Gemini API + Google Search グラウンディングによる任意レース取得＆独立100点評価
// ========================================================================
function extractJsonFromText(text) {
  const cleaned = String(text || "").replace(/```json\s*/gi, "").replace(/```/g, "").trim();
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start === -1 || end === -1 || end <= start) {
    throw new Error("予想データのJSON解析に失敗しました。");
  }
  return JSON.parse(cleaned.slice(start, end + 1));
}

async function fetchWithBackoff(url, options, maxRetries = 3) {
  const delays = [1000, 2000, 4000];
  let lastErr = null;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      const res = await fetch(url, options);
      if (res.ok) return res;
      if (res.status === 429 || res.status >= 500) {
        lastErr = new Error(`HTTP ${res.status}`);
      } else {
        const errBody = await res.text().catch(() => "");
        throw new Error(`APIエラー (${res.status}): ${errBody.slice(0, 120)}`);
      }
    } catch (err) {
      if (err.name === "AbortError") throw err;
      lastErr = err;
    }
    if (attempt < maxRetries) {
      await new Promise(resolve => setTimeout(resolve, delays[attempt]));
    }
  }
  throw lastErr || new Error("通信に失敗しました。");
}

/**
 * 指定した「日付・開催地・レース番号」のJRA実レースをGoogle検索で調べ、
 * ご提示の競馬理論（比例配分前の基本89点19項目・欠損はnull・採点外コメント＆定性理論）で評価を作成
 */
async function searchAndPredictRace(dateIso, course, raceNum) {
  if (navigator.onLine === false) {
    openNotFoundModal(dateIso, course, raceNum, "オフラインのため新しいレースを取得できません。保存済みのレースは引き続き利用できます。");
    return;
  }
  const dateShort = formatDateShort(dateIso);
  const [y, m, d] = dateIso.split("-").map(Number);
  const jpDate = `${y}年${m}月${d}日`;

  if (!settings.apiKey) {
    openSettingsModal("予想を出すには Gemini APIキーの設定が必要です。");
    return;
  }

  const overlay = document.getElementById("loading-overlay");
  document.getElementById("loading-target").textContent = `${dateShort} ${course}${raceNum}R`;
  document.getElementById("loading-step").textContent = "JRA中央競馬の出馬表・馬場傾向を検索し、独立100点評価を作成しています...";
  overlay.classList.remove("hidden");

  activeAbortController = new AbortController();

  const systemPrompt = [
    "あなたはユーザー指定の『独立100点評価・競馬理論』のみを厳格に実行する中央競馬（JRA）データ分析エンジンです。",
    "一般的な競馬セオリーで勝手に置き換えず、以下の理論ルールだけをそのまま守ってください。",
    "",
    "【厳守する理論ルール】",
    "1. 対象は中央競馬（JRA）のみ。指定された日付・開催地・レース番号の実在する出馬表をGoogle検索で確認する。",
    "2. 開催が無い日、その競馬場で開催していない日、または出馬表が未確定で出走馬が確認できない場合は、架空の馬を絶対に作らず found: false と具体的な理由を返す。",
    "3. 各馬を以下の基本89点（19項目）で独立評価する（アプリ側で全項目へ×100/89を比例配分し100点満点にする）：",
    "   A 近走能力(30): a1直近3〜5走補正(0〜12), a2対戦相手とクラス水準(0〜7), a3時計と着差補正(0〜5), a4出遅れ・不利・進路ロス補正(0〜4), a5再現性と安定性(0〜2)",
    "   B コース距離(15): b1同場同コース適性(0〜5), b2距離適性と延長短縮(0〜5), b3左右回り・坂・コーナー適性(0〜3), b4芝ダート適性(0〜2)",
    "   C 馬場と当日傾向(20): c1馬場状態別適性(0〜8), c2当日の内外・前後偏り適合(0〜6), c3天候・含水率適合(0〜2), c4季節・開催進み具合馬場特性(0〜4)",
    "   D 展開と脚質(15): d1想定ペース適合(0〜7), d2予想ポジション確保能力(0〜4), d3他馬脚質競合とペース耐性(0〜4)",
    "   E 状態と枠と斤量(9): e1休養間隔とローテ(0〜3), e2枠順と馬番適性(0〜3), e3斤量と増減(0〜3)",
    "4. 騎手と調教師の成績統計、馬体重、調教の評価は採点に一切入れない。",
    "5. 採点（a1〜e3）は人気やオッズを一切考慮せず独立して決める。",
    "6. 検索してもデータが無い・確認できない項目は推測で埋めず、必ず JSON の null にする。",
    "7. 調教師・騎手のコメント（comment）と、展開の組み立てや条件替わりの妙味などの定性理論（qualitativeTheory / horseTheory）は採点とは別フィールドに記載する。",
    "8. 人気（popularity）と単勝オッズ（winOdds）は検索で確認できれば数値で入れ、未発表で確認できない場合は null にする。",
    "9. 出力は必ず有効な JSON オブジェクト1つのみとする（余計な前置きや後書きは書かない）。"
  ].join("\n");

  const userQuery = [
    `以下のJRA中央競馬レースをGoogle検索で調べ、出馬表と上記理論に基づく独立評価をJSONで出力してください。`,
    `・日付：${jpDate}（${dateIso}）`,
    `・開催地：${course}競馬場`,
    `・レース番号：${raceNum}R`,
    "",
    `必ず次のJSON形式で返してください：`,
    `{`,
    `  "found": true または false,`,
    `  "reason": "foundがfalseの場合の理由（例：開催日ではない、出馬表未発表など）",`,
    `  "race": {`,
    `    "name": "レース名",`,
    `    "grade": "G1 / G2 / G3 / リステッド / オープン / 3勝クラス / 2勝クラス / 1勝クラス / 未勝利 / 新馬 など",`,
    `    "surface": "芝 または ダート または 障害",`,
    `    "distance": 数値(m),`,
    `    "direction": "左 または 右 または 直線",`,
    `    "trackCondition": "良 / 稍重 / 重 / 不良 / 確認できない",`,
    `    "weather": "晴 / 曇 / 雨 / 小雨 / 雪 / 確認できない",`,
    `    "biasNote": "当日の馬場傾向（確認できない場合は『確認できない』）",`,
    `    "paceForecast": "スロー / ミドル / ハイ / 確認できない",`,
    `    "postTime": "15:45発走 など（不明なら空文字）",`,
    `    "qualitativeTheory": "展開の組み立てや条件替わりの妙味などデータ外の定性理論（100字以内）",`,
    `    "isAlreadyFinished": false または true,`,
    `    "result": null または { "top3": [1着馬番, 2着馬番, 3着馬番], "trioPayout": 三連複払戻円(100円あたり), "reviewNote": "結果要約" },`,
    `    "horses": [`,
    `      {`,
    `        "no": 馬番(整数),`,
    `        "waku": 枠番(1〜8整数),`,
    `        "name": "馬名",`,
    `        "sexAge": "牡4 など",`,
    `        "weight": 斤量数値(例: 57),`,
    `        "style": "逃げ / 先行 / 好位 / 差し / 追込 / 不明",`,
    `        "popularity": 人気順位(整数 または null),`,
    `        "winOdds": 単勝オッズ(数値 または null),`,
    `        "comment": "陣営コメント（確認できない場合は『確認できない』）",`,
    `        "commentTone": "plus / flat / caution",`,
    `        "shortReview": "A〜Eの採点根拠となる強み・課題をまとめた短評（35〜50字。人気・騎手調教師成績・馬体重・調教には触れない）",`,
    `        "horseTheory": "買い目理由・個別メモ（40字以内）",`,
    `        "scores": { "a1": 数値またはnull, "a2": 数値またはnull, "a3": 数値またはnull, "a4": 数値またはnull, "a5": 数値またはnull, "b1": 数値またはnull, "b2": 数値またはnull, "b3": 数値またはnull, "b4": 数値またはnull, "c1": 数値またはnull, "c2": 数値またはnull, "c3": 数値またはnull, "c4": 数値またはnull, "d1": 数値またはnull, "d2": 数値またはnull, "d3": 数値またはnull, "e1": 数値またはnull, "e2": 数値またはnull, "e3": 数値またはnull }`,
    `      }`,
    `    ]`,
    `  }`,
    `}`
  ].join("\n");

  // キーはURLに載せずヘッダーで送る（履歴・ログに残りにくくする）
  const apiUrl = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(settings.model || DEFAULT_MODEL)}:generateContent`;
  const payload = {
    contents: [{ role: "user", parts: [{ text: userQuery }] }],
    tools: [{ google_search: {} }],
    systemInstruction: { parts: [{ text: systemPrompt }] }
  };

  try {
    const response = await fetchWithBackoff(apiUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": settings.apiKey },
      body: JSON.stringify(payload),
      signal: activeAbortController.signal
    });

    const data = await response.json();
    const candidate = data?.candidates?.[0];
    const text = candidate?.content?.parts?.map(p => p.text || "").join("\n") || "";
    if (!text) {
      throw new Error("検索結果から有効な応答を取得できませんでした。");
    }

    // 参照ソース抽出（Google Search グラウンディング）
    // 現行APIは groundingChunks、旧APIは groundingAttributions。両方に対応
    let sources = [];
    const gm = candidate?.groundingMetadata;
    const rawSrc = [
      ...(Array.isArray(gm?.groundingChunks) ? gm.groundingChunks : []),
      ...(Array.isArray(gm?.groundingAttributions) ? gm.groundingAttributions : [])
    ];
    const seenUri = new Set();
    sources = rawSrc
      .map(a => ({ uri: a.web?.uri, title: a.web?.title || a.web?.domain }))
      .filter(s => s.uri && s.title && /^https?:\/\//.test(s.uri) && !seenUri.has(s.uri) && seenUri.add(s.uri))
      .slice(0, 8);

    const parsed = extractJsonFromText(text);
    overlay.classList.add("hidden");

    if (!parsed.found || !parsed.race || !Array.isArray(parsed.race.horses) || parsed.race.horses.length === 0) {
      openNotFoundModal(dateIso, course, raceNum, parsed.reason || "指定した日付・開催地・レース番号の出馬表を確認できませんでした。");
      return;
    }

    // 取得データを正規化してアプリ形式へ変換
    const rawRace = parsed.race;
    const totalH = rawRace.horses.length;
    const normalizedHorses = rawRace.horses
      .map((h, idx) => {
        const no = Number(h.no) || (idx + 1);
        const waku = (Number(h.waku) >= 1 && Number(h.waku) <= 8) ? Number(h.waku) : computeJraWaku(no, totalH);
        const popVal = (h.popularity !== null && h.popularity !== undefined && !Number.isNaN(Number(h.popularity)) && Number(h.popularity) >= 1)
          ? Math.round(Number(h.popularity)) : null;
        const oddsVal = (h.winOdds !== null && h.winOdds !== undefined && !Number.isNaN(Number(h.winOdds)) && Number(h.winOdds) >= 1)
          ? Number(Number(h.winOdds).toFixed(1)) : null;

        const cleanScores = {};
        ALL_ITEMS.forEach(item => {
          const rawV = h.scores ? h.scores[item.key] : null;
          if (rawV === null || rawV === undefined || rawV === "" || Number.isNaN(Number(rawV))) {
            cleanScores[item.key] = null; // 確認できない項目は推測せずnull
          } else {
            const clamped = Math.max(0, Math.min(item.baseMax, Number(rawV)));
            cleanScores[item.key] = Math.round(clamped * 2) / 2; // 0.5刻み
          }
        });

        return {
          no,
          waku,
          name: String(h.name || `${no}番馬`),
          sexAge: String(h.sexAge || "不明"),
          weight: Number(h.weight) || 57,
          style: String(h.style || "不明"),
          popularity: popVal,
          winOdds: oddsVal,
          comment: String(h.comment || "確認できない"),
          commentTone: ["plus", "flat", "caution"].includes(h.commentTone) ? h.commentTone : "flat",
          shortReview: String(h.shortReview || h.horseTheory || ""),
          horseTheory: String(h.horseTheory || h.shortReview || "独立評価をもとに選定"),
          scores: cleanScores
        };
      })
      .sort((a, b) => a.no - b.no);

    const raceId = makeRaceKey(dateIso, course, raceNum);
    const newRace = {
      id: raceId,
      raceDate: dateIso,
      raceDateShort: dateShort,
      course,
      raceNum: Number(raceNum),
      raceNo: `${raceNum}R`,
      name: String(rawRace.name || `${course}${raceNum}R`),
      grade: String(rawRace.grade || "中央競馬"),
      surface: String(rawRace.surface || "芝"),
      distance: Number(rawRace.distance) || 1600,
      direction: String(rawRace.direction || "右"),
      trackCondition: String(rawRace.trackCondition || "確認できない"),
      weather: String(rawRace.weather || "確認できない"),
      biasNote: String(rawRace.biasNote || "確認できない"),
      paceForecast: String(rawRace.paceForecast || "確認できない"),
      dateLabel: `${dateShort}${rawRace.postTime ? " " + rawRace.postTime : ""}`,
      isSample: false,
      isFinished: false, // ユーザーが今予想を出したので、まず未終了側でそのまま見られるようにする
      isFinalized: false, // 理論通り：人気・オッズを見る前のブラインド採点状態で提示
      sources,
      qualitativeTheory: String(rawRace.qualitativeTheory || "展開と条件替わりの妙味を確認してください。"),
      customTicket: null,
      result: rawRace.result && Array.isArray(rawRace.result.top3) && rawRace.result.top3.length === 3 ? {
        top3: rawRace.result.top3.map(Number),
        trioPayout: Number(rawRace.result.trioPayout) || 0,
        reviewNote: String(rawRace.result.reviewNote || "確定結果を取得済")
      } : null,
      horses: normalizedHorses
    };

    // 同じ日付・開催地・Rがあれば上書き、なければ先頭に追加
    const existingIdx = appState.races.findIndex(r => r.id === raceId);
    if (existingIdx >= 0) {
      appState.races[existingIdx] = newRace;
    } else {
      appState.races.unshift(newRace);
    }

    appState.selectedRaceId = newRace.id;
    appState.predictTarget = "summary";
    appState.pages.predict = 0;
    appState.pages.ticket = 0;
    appState.activeTab = "predict";
    saveState();
    renderApp();
    showToast(`${course}${raceNum}R「${newRace.name}」の100点評価を作成しました`);
  } catch (err) {
    overlay.classList.add("hidden");
    if (err.name === "AbortError") {
      showToast("検索をキャンセルしました");
      return;
    }
    openNotFoundModal(dateIso, course, raceNum, `取得中にエラーが発生しました（${err.message}）。もう一度試すか、手動作成を利用してください。`);
  } finally {
    activeAbortController = null;
  }
}

function openNotFoundModal(dateIso, course, raceNum, reason) {
  const label = `${formatDateShort(dateIso)} ${course}${raceNum}R`;
  openModal(`出馬表を取得できませんでした`, `
    <div class="space-y-3">
      <div class="bg-amber-50 border border-amber-200 rounded-xl p-2.5">
        <div class="text-[11px] font-black text-amber-900">${escapeHtml(label)}</div>
        <p class="text-[11px] text-amber-800 mt-1 leading-relaxed">${escapeHtml(reason)}</p>
      </div>
      <p class="text-[10px] text-slate-500 leading-relaxed">
        ※ ご提示の理論ルール（データが無い項目を推測で埋めない）に従い、存在しない開催や未発表の出馬表は架空生成していません。
      </p>
      <div class="grid grid-cols-2 gap-2">
        <button id="btn-retry-pick" type="button" class="py-2.5 rounded-xl bg-slate-100 text-slate-800 text-xs font-bold">条件を選び直す</button>
        <button id="btn-create-manual-race" type="button" class="py-2.5 rounded-xl bg-emerald-600 text-white text-xs font-extrabold">手動で出馬表作成</button>
      </div>
    </div>
  `);
  document.getElementById("btn-retry-pick").onclick = closeModal;
  document.getElementById("btn-create-manual-race").onclick = () => {
    closeModal();
    openManualRaceModal(dateIso, course, raceNum);
  };
}

/** 出馬表を手動登録して予想を動かすためのフォーム */
function openManualRaceModal(dateIso, course, raceNum) {
  openModal(`手動で出馬表を作成（${formatDateShort(dateIso)} ${course}${raceNum}R）`, `
    <div class="space-y-2.5">
      <div class="grid grid-cols-2 gap-2">
        <div>
          <label class="block text-[10px] font-bold text-slate-500 mb-1">レース名</label>
          <input id="man-name" type="text" value="${course}${raceNum}R" class="w-full rounded-lg border border-slate-300 p-1.5 text-xs font-bold" />
        </div>
        <div>
          <label class="block text-[10px] font-bold text-slate-500 mb-1">芝/ダート・距離</label>
          <div class="flex gap-1">
            <select id="man-surface" class="rounded-lg border border-slate-300 p-1.5 text-xs font-bold">
              <option value="芝">芝</option>
              <option value="ダート">ダート</option>
            </select>
            <input id="man-dist" type="number" value="1600" step="100" class="w-full rounded-lg border border-slate-300 p-1.5 text-xs font-bold" />
          </div>
        </div>
      </div>
      <div>
        <label class="block text-[10px] font-bold text-slate-500 mb-1">出走馬名（1行に1頭、馬番順・最低8頭）</label>
        <textarea id="man-horses" rows="6" placeholder="1行に1頭ずつ入力&#10;例：&#10;サンプルホースA&#10;サンプルホースB" class="w-full rounded-xl border border-slate-300 p-2 text-xs leading-snug"></textarea>
      </div>
      <p class="text-[10px] text-slate-500">※ 作成直後は全19項目が「確認できない」状態で作成され、各馬をタップして採点できます。</p>
      <button id="btn-save-manual-race" type="button" class="w-full py-2.5 rounded-xl bg-emerald-600 text-white text-xs font-extrabold">この出馬表で採点を始める</button>
    </div>
  `);

  document.getElementById("btn-save-manual-race").onclick = () => {
    const lines = document.getElementById("man-horses").value
      .split(/\r?\n/)
      .map(s => s.trim())
      .filter(Boolean);
    if (lines.length < 8) {
      showToast("三連複1-3-7のため8頭以上入力してください");
      return;
    }
    const raceId = makeRaceKey(dateIso, course, raceNum);
    const totalH = Math.min(18, lines.length);
    const horses = lines.slice(0, 18).map((name, idx) => {
      const no = idx + 1;
      const scores = {};
      ALL_ITEMS.forEach(item => { scores[item.key] = null; }); // 未入力＝確認できない
      return {
        no,
        waku: computeJraWaku(no, totalH),
        name,
        sexAge: "不明",
        weight: 57,
        style: "不明",
        popularity: null,
        winOdds: null,
        comment: "確認できない",
        commentTone: "flat",
        shortReview: "",
        horseTheory: "採点後に理由を記入してください",
        scores
      };
    });

    const newRace = {
      id: raceId,
      raceDate: dateIso,
      raceDateShort: formatDateShort(dateIso),
      course,
      raceNum: Number(raceNum),
      raceNo: `${raceNum}R`,
      name: document.getElementById("man-name").value.trim() || `${course}${raceNum}R`,
      grade: "手動登録",
      surface: document.getElementById("man-surface").value,
      distance: Number(document.getElementById("man-dist").value) || 1600,
      direction: ["東京", "新潟", "中京"].includes(course) ? "左" : "右",
      trackCondition: "確認できない",
      weather: "確認できない",
      biasNote: "確認できない",
      paceForecast: "確認できない",
      dateLabel: `${formatDateShort(dateIso)} 手動登録`,
      isSample: false,
      isFinished: false,
      isFinalized: false,
      sources: [],
      qualitativeTheory: "展開の組み立てや条件替わりの妙味を記入してください。",
      customTicket: null,
      result: null,
      horses
    };

    const existingIdx = appState.races.findIndex(r => r.id === raceId);
    if (existingIdx >= 0) appState.races[existingIdx] = newRace;
    else appState.races.unshift(newRace);

    appState.selectedRaceId = newRace.id;
    appState.predictTarget = "summary";
    appState.pages.predict = 0;
    appState.activeTab = "predict";
    saveState();
    closeModal();
    renderApp();
    showToast(`${course}${raceNum}R の出馬表を作成しました`);
  };
}

// ========================================================================
// 6. 採点・比例配分・三連複1-3-7フォーメーション算出ロジック
// ========================================================================
function escapeHtml(str) {
  return String(str == null ? "" : str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** 各馬の短評を取得（未設定時はA〜Eの採点バランスから自動要約） */
function getHorseShortReview(ev) {
  const h = ev.horse;
  const raw = (h.shortReview || "").trim();
  if (raw) return raw;
  const theory = (h.horseTheory || "").trim();
  if (theory && theory !== "独立評価をもとに選定" && theory !== "採点後に理由を記入してください" && theory !== "メモ未入力") {
    return theory;
  }
  if (ev.totalScore <= 0 && ev.unconfirmedCount >= ALL_ITEMS.length) {
    return "未採点（各項目が「確認できない」状態）";
  }
  const catNames = { A: "近走能力", B: "コース距離", C: "馬場・傾向", D: "展開・脚質", E: "状態・枠・斤量" };
  const ratios = SCORE_CATEGORIES.map(c => ({
    id: c.id,
    name: catNames[c.id],
    ratio: ev.catTotals[c.id] / (c.baseTotal * SCALE_FACTOR)
  })).sort((a, b) => b.ratio - a.ratio);

  const best1 = ratios[0];
  const best2 = ratios[1];
  const worst = ratios[ratios.length - 1];
  const parts = [];
  if (best1.ratio >= 0.72) {
    parts.push(best2.ratio >= 0.72 ? `${best1.name}・${best2.name}が高評価` : `${best1.name}が強み`);
  } else {
    parts.push(`${best1.name}を中心に平均圏`);
  }
  if (worst.ratio < 0.55) {
    parts.push(`${worst.name}に課題`);
  } else {
    parts.push(`大きな死角少なく安定`);
  }
  if (ev.unconfirmedCount > 0) {
    parts.push(`未確認${ev.unconfirmedCount}項目あり`);
  }
  return parts.join("。");
}

// ========================================================================
// 7. ページ管理・UIユーティリティ
// ========================================================================
function getPageMeta() {
  const tab = appState.activeTab;
  const race = getCurrentRace();

  if (tab === "races") {
    const labels = ["日付・開催地・R指定"];
    if (race) {
      const entryPages = Math.ceil(race.horses.length / 5);
      for (let i = 0; i < entryPages; i++) {
        const s = i * 5 + 1;
        const e = Math.min((i + 1) * 5, race.horses.length);
        labels.push(`出馬表 ${s}〜${e}番`);
      }
    }
    return { total: labels.length, labels };
  }

  if (tab === "predict") {
    if (!race) return { total: 1, labels: ["予想"] };
    if (appState.predictTarget === "summary") {
      const rankPages = Math.ceil(race.horses.length / 5);
      const labels = [];
      for (let i = 0; i < rankPages; i++) {
        const s = i * 5 + 1;
        const e = Math.min((i + 1) * 5, race.horses.length);
        labels.push(`100点順位 ${s}〜${e}位`);
      }
      labels.push("展開理論・採点外メモ");
      return { total: labels.length, labels };
    } else {
      const horse = race.horses.find(h => h.no === appState.predictTarget) || race.horses[0];
      const prefix = `${horse.no}番 `;
      return {
        total: 6,
        labels: [
          prefix + "A 近走能力",
          prefix + "B コース距離",
          prefix + "C 馬場・傾向",
          prefix + "D 展開・脚質",
          prefix + "E 状態・枠・斤量",
          prefix + "コメント・定性メモ"
        ]
      };
    }
  }

  if (tab === "ticket") {
    if (!race || !race.isFinalized) return { total: 1, labels: ["買い目（評価確定前）"] };
    const tk = buildFormationTicket(race);
    if (tk.needsOdds || tk.error) return { total: 1, labels: ["買い目（人気・オッズ確認）"] };
    return {
      total: 4,
      labels: ["1-3-7 買い目一覧", "選定理由（軸・2列目）", "選定理由（3列目・見送り）", "全15点 組み合わせ"]
    };
  }

  if (tab === "finished") {
    const fins = getFinishedRaces();
    if (fins.length === 0) return { total: 1, labels: ["終わった分"] };
    return { total: 2, labels: ["終わった分一覧", "結果・理論振り返り"] };
  }

  return { total: 1, labels: [""] };
}

function switchTab(tabName) {
  appState.activeTab = tabName;
  if (tabName === "predict") {
    appState.predictTarget = "summary";
    appState.pages.predict = 0;
  }
  renderApp();
}

function stepPage(delta) {
  const meta = getPageMeta();
  const cur = appState.pages[appState.activeTab] || 0;
  const next = Math.max(0, Math.min(meta.total - 1, cur + delta));
  if (next !== cur) {
    appState.pages[appState.activeTab] = next;
    renderApp();
  }
}

let toastTimer = null;
function showToast(msg) {
  const el = document.getElementById("app-toast");
  el.textContent = msg;
  el.classList.remove("opacity-0");
  el.classList.add("opacity-100");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.classList.remove("opacity-100");
    el.classList.add("opacity-0");
  }, 2300);
}

function openModal(title, htmlContent) {
  document.getElementById("modal-title").textContent = title;
  document.getElementById("modal-body").innerHTML = htmlContent;
  document.getElementById("app-modal").classList.remove("hidden");
}

function closeModal() {
  document.getElementById("app-modal").classList.add("hidden");
}

function wakuBadgeHtml(horse, sizeClass = "w-6 h-6 text-xs") {
  const w = Math.max(1, Math.min(8, Number(horse.waku) || 1));
  return `<span class="waku-${w} ${sizeClass} rounded-lg font-black inline-flex items-center justify-center shrink-0 tabular-nums shadow-xs">${horse.no}</span>`;
}

function toneBadgeHtml(tone) {
  if (tone === "plus") return `<span class="text-[9px] font-bold px-1.5 py-0.5 rounded bg-emerald-100 text-emerald-800">好気配</span>`;
  if (tone === "caution") return `<span class="text-[9px] font-bold px-1.5 py-0.5 rounded bg-rose-100 text-rose-700">課題あり</span>`;
  return `<span class="text-[9px] font-bold px-1.5 py-0.5 rounded bg-slate-100 text-slate-600">普通</span>`;
}

function formatPopOdds(h, isFinalized) {
  if (!isFinalized) {
    return `<span class="text-[10px] font-bold px-1.5 py-0.5 rounded bg-amber-100 text-amber-800">人気非表示</span>`;
  }
  const popStr = h.popularity != null ? `${h.popularity}人気` : "人気未確認";
  const oddsStr = h.winOdds != null ? `${Number(h.winOdds).toFixed(1)}倍` : "オッズ未確認";
  const colorCls = (h.popularity != null && h.popularity >= 4) ? "text-emerald-700" : "text-slate-700";
  return `<span class="text-[10px] font-extrabold ${colorCls}">${popStr} <span class="text-slate-500 font-normal">${oddsStr}</span></span>`;
}

// ========================================================================
// 8. 画面描画：ヘッダー・ページャー・ボトムタブ
// ========================================================================
function renderChrome() {
  const race = getCurrentRace();
  const metaEl = document.getElementById("header-race-meta");
  const titleEl = document.getElementById("header-race-title");
  const badgeEl = document.getElementById("header-status-badge");

  if (!race) {
    metaEl.textContent = "日付・場・Rを指定してください";
    titleEl.textContent = "中央競馬予想アプリ";
    badgeEl.textContent = "--";
    badgeEl.className = "text-[10px] font-bold px-2 py-1 rounded-full bg-slate-700 text-slate-300";
  } else {
    metaEl.textContent = `${race.raceDateShort} ${race.course}${race.raceNo} ${race.surface}${race.distance}m ${race.trackCondition}`;
    titleEl.textContent = `${race.name}`;
    if (race.isFinished) {
      badgeEl.textContent = "終了済";
      badgeEl.className = "text-[10px] font-bold px-2 py-1 rounded-full bg-slate-700 text-slate-200 border border-slate-600";
    } else if (!race.isFinalized) {
      badgeEl.textContent = "🔒採点中";
      badgeEl.className = "text-[10px] font-bold px-2 py-1 rounded-full bg-amber-500/20 text-amber-300 border border-amber-400/40";
    } else {
      const tk = buildFormationTicket(race);
      if (tk.needsOdds) {
        badgeEl.textContent = "オッズ待";
        badgeEl.className = "text-[10px] font-bold px-2 py-1 rounded-full bg-sky-500/20 text-sky-200 border border-sky-400/40";
      } else if (tk.isSkip) {
        badgeEl.textContent = "⛔見送り";
        badgeEl.className = "text-[10px] font-bold px-2 py-1 rounded-full bg-rose-500/25 text-rose-200 border border-rose-400/40";
      } else {
        badgeEl.textContent = "確定済";
        badgeEl.className = "text-[10px] font-bold px-2 py-1 rounded-full bg-emerald-500/20 text-emerald-300 border border-emerald-400/40";
      }
    }
  }

  const pageMeta = getPageMeta();
  if (appState.pages[appState.activeTab] >= pageMeta.total) {
    appState.pages[appState.activeTab] = Math.max(0, pageMeta.total - 1);
  }
  const curPage = appState.pages[appState.activeTab];
  document.getElementById("pager-label").textContent = `${pageMeta.labels[curPage] || ""}（${curPage + 1}/${pageMeta.total}）`;
  document.getElementById("btn-prev-page").disabled = curPage <= 0;
  document.getElementById("btn-next-page").disabled = curPage >= pageMeta.total - 1;

  const dotsEl = document.getElementById("pager-dots");
  dotsEl.innerHTML = Array.from({ length: pageMeta.total }, (_, i) => {
    const active = i === curPage;
    return `<span class="h-1.5 rounded-full transition-all ${active ? "w-4 bg-emerald-600" : "w-1.5 bg-slate-300"}"></span>`;
  }).join("");

  document.querySelectorAll(".tab-btn").forEach(btn => {
    const t = btn.getAttribute("data-tab");
    const active = t === appState.activeTab;
    btn.className = `tab-btn flex flex-col items-center justify-center py-1.5 rounded-xl transition ${
      active ? "bg-emerald-50 text-emerald-700 ring-1 ring-emerald-200" : "text-slate-500 active:bg-slate-100"
    }`;
  });
}

// ========================================================================
// 9. タブ1：レース（ユーザー指定：日付・JRA10場・1R〜12R → 予想を出す / 出馬表）
// ========================================================================
function renderRacesTab(container) {
  const page = appState.pages.races;
  const actives = getActiveRaces();
  const currentRace = getCurrentRace();

  // Page 0：日付・開催地（JRA全10場）・レース番号（1R〜12R）の自由指定＆予想実行
  if (page === 0) {
    const p = appState.picker;
    const wk = getUpcomingWeekendDates();
    const matchedRace = findRaceByPicker(p.date, p.course, p.raceNum);
    const matchedActive = matchedRace && !matchedRace.isFinished;

    container.innerHTML = `
      <div class="flex flex-col h-full justify-between gap-2">
        <!-- ① ユーザー側からの自由指定カード（日付 / 開催地 / レース番号） -->
        <div class="bg-white rounded-2xl p-2.5 border border-slate-200 shadow-sm flex flex-col gap-2 shrink-0">
          <!-- 1段目：日付 -->
          <div class="flex items-center gap-1.5">
            <span class="text-[10px] font-extrabold text-slate-500 w-9 shrink-0">日付</span>
            <input id="picker-date-input" type="date" value="${escapeHtml(p.date)}" class="flex-1 min-w-0 bg-slate-50 border border-slate-300 rounded-lg px-2 py-1 text-xs font-extrabold text-slate-900 focus:outline-none focus:border-emerald-600" />
            <button data-quick-date="${wk.sat}" type="button" class="px-2 py-1 rounded-lg text-[10px] font-extrabold shrink-0 ${p.date === wk.sat ? "bg-slate-900 text-white" : "bg-slate-100 text-slate-600"}">土</button>
            <button data-quick-date="${wk.sun}" type="button" class="px-2 py-1 rounded-lg text-[10px] font-extrabold shrink-0 ${p.date === wk.sun ? "bg-slate-900 text-white" : "bg-slate-100 text-slate-600"}">日</button>
          </div>

          <!-- 2段目：開催地（中央競馬 全10場） -->
          <div>
            <div class="text-[10px] font-extrabold text-slate-500 mb-1">開催地（JRA中央 全10場）</div>
            <div class="grid grid-cols-5 gap-1">
              ${JRA_COURSES.map(c => {
                const active = c === p.course;
                return `
                  <button data-pick-course="${c}" type="button" class="py-1.5 rounded-lg text-[11px] font-extrabold transition ${active ? "bg-emerald-600 text-white shadow-xs" : "bg-slate-100 text-slate-700 active:bg-slate-200"}">
                    ${c}
                  </button>
                `;
              }).join("")}
            </div>
          </div>

          <!-- 3段目：レース番号（1R〜12R） -->
          <div>
            <div class="text-[10px] font-extrabold text-slate-500 mb-1">レース番号（1R〜12R）</div>
            <div class="grid grid-cols-6 gap-1">
              ${RACE_NUMBERS.map(n => {
                const active = Number(p.raceNum) === n;
                const hasSaved = !!findRaceByPicker(p.date, p.course, n);
                return `
                  <button data-pick-rnum="${n}" type="button" class="py-1.5 rounded-lg text-[11px] font-black tabular-nums relative transition ${active ? "bg-slate-900 text-white shadow-xs" : "bg-slate-100 text-slate-700 active:bg-slate-200"}">
                    ${n}R
                    ${hasSaved ? `<span class="absolute top-0.5 right-0.5 w-1.5 h-1.5 rounded-full ${active ? "bg-emerald-400" : "bg-emerald-500"}"></span>` : ""}
                  </button>
                `;
              }).join("")}
            </div>
          </div>

          <!-- 実行アクションボタン -->
          <div class="pt-1 border-t border-slate-100">
            ${matchedActive ? `
              <div class="grid grid-cols-3 gap-1.5">
                <button id="btn-open-matched" type="button" class="col-span-2 py-2.5 rounded-xl bg-emerald-600 text-white text-xs font-black active:bg-emerald-700 shadow-xs">
                  📊 ${formatDateShort(p.date)} ${p.course}${p.raceNum}R の予想を開く
                </button>
                <button id="btn-run-predict" type="button" class="py-2.5 rounded-xl bg-slate-900 text-white text-[11px] font-extrabold active:bg-slate-700">
                  🔄 再取得
                </button>
              </div>
            ` : `
              <button id="btn-run-predict" type="button" class="w-full py-2.5 rounded-xl bg-emerald-600 text-white text-xs font-black active:bg-emerald-700 shadow-sm flex items-center justify-center gap-1.5">
                <span>🔍</span>
                <span>${formatDateShort(p.date)} ${p.course}${p.raceNum}R の予想を出す</span>
              </button>
            `}
          </div>
        </div>

        <!-- ② 予想を出した現在選択中レースの表示エリア（未取得時は案内のみ） -->
        ${currentRace ? `
          <div class="bg-white rounded-2xl p-2.5 border border-slate-200 flex-1 min-h-0 flex flex-col justify-between overflow-hidden">
            <div>
              <div class="flex items-center justify-between gap-1.5">
                <div class="flex items-center gap-1.5 min-w-0">
                  <span class="text-[10px] font-black px-1.5 py-0.5 rounded bg-slate-900 text-white shrink-0">${currentRace.course}${currentRace.raceNo}</span>
                  <span class="text-xs font-black text-slate-900 truncate">${escapeHtml(currentRace.name)}</span>
                </div>
                <span class="text-[10px] font-bold px-2 py-0.5 rounded-full shrink-0 ${currentRace.isFinalized ? "bg-emerald-100 text-emerald-800" : "bg-amber-100 text-amber-800"}">
                  ${currentRace.isFinalized ? "確定済" : "🔒採点中"}
                </span>
              </div>
              <div class="text-[10px] text-slate-500 mt-1 flex items-center justify-between">
                <span>${currentRace.raceDateShort}・${currentRace.surface}${currentRace.distance}m（${currentRace.trackCondition}）</span>
                <span>${currentRace.horses.length}頭立て</span>
              </div>
              <div class="text-[10px] text-slate-600 mt-1 truncate bg-slate-50 rounded-lg px-2 py-1 border border-slate-100">
                <span class="font-bold text-slate-800">傾向：</span>${escapeHtml(currentRace.biasNote)}
              </div>
            </div>
            <div class="grid grid-cols-4 gap-1 pt-1.5">
              <button id="btn-cur-entries" type="button" class="py-1.5 rounded-xl bg-slate-100 text-slate-800 text-[10px] font-extrabold active:bg-slate-200">出馬表 ▶</button>
              <button id="btn-cur-predict" type="button" class="py-1.5 rounded-xl bg-slate-900 text-white text-[10px] font-extrabold active:bg-slate-700">100点評価</button>
              <button id="btn-cur-finish" type="button" class="py-1.5 rounded-xl bg-slate-50 border border-slate-200 text-slate-600 text-[10px] font-bold active:bg-slate-200">終了へ</button>
              <button id="btn-cur-delete" type="button" class="py-1.5 rounded-xl bg-rose-50 border border-rose-200 text-rose-700 text-[10px] font-bold active:bg-rose-100">削除</button>
            </div>
          </div>
        ` : `
          <div class="bg-white rounded-2xl p-3 border border-dashed border-slate-300 flex-1 min-h-0 flex flex-col items-center justify-center text-center gap-1">
            <div class="text-xs font-extrabold text-slate-800">予想を出したいレースを指定してください</div>
            <p class="text-[10px] text-slate-500 leading-relaxed">
              上で「日付・開催地・レース番号」を選んでボタンを押すと、<br />そのレースだけ取得して独立100点評価を作成します。
            </p>
          </div>
        `}

        <!-- ③ 予想済みレース切替 ＆ 手動作成バー -->
        <div class="flex items-center justify-between gap-2 shrink-0">
          <button id="btn-open-saved-list" type="button" ${actives.length === 0 ? "disabled" : ""} class="flex-1 bg-slate-200/80 active:bg-slate-300 disabled:opacity-45 rounded-xl px-3 py-1.5 text-[10px] font-extrabold text-slate-800 flex items-center justify-between">
            <span>📂 予想済みレース（未終了 ${actives.length}R）</span>
            <span class="text-emerald-700">${actives.length > 0 ? "切替 ▾" : "なし"}</span>
          </button>
          <button id="btn-manual-direct" type="button" class="px-2.5 py-1.5 rounded-xl bg-white border border-slate-300 text-[10px] font-bold text-slate-700 active:bg-slate-100 shrink-0">
            手動作成
          </button>
        </div>
      </div>
    `;

    // ピッカーのイベント
    document.getElementById("picker-date-input").onchange = (e) => {
      if (e.target.value) {
        appState.picker.date = e.target.value;
        saveState();
        renderApp();
      }
    };
    container.querySelectorAll("[data-quick-date]").forEach(btn => {
      btn.onclick = () => {
        appState.picker.date = btn.getAttribute("data-quick-date");
        saveState();
        renderApp();
      };
    });
    container.querySelectorAll("[data-pick-course]").forEach(btn => {
      btn.onclick = () => {
        appState.picker.course = btn.getAttribute("data-pick-course");
        saveState();
        renderApp();
      };
    });
    container.querySelectorAll("[data-pick-rnum]").forEach(btn => {
      btn.onclick = () => {
        appState.picker.raceNum = Number(btn.getAttribute("data-pick-rnum"));
        saveState();
        renderApp();
      };
    });

    const openMatchedBtn = document.getElementById("btn-open-matched");
    if (openMatchedBtn && matchedActive) {
      openMatchedBtn.onclick = () => {
        appState.selectedRaceId = matchedRace.id;
        appState.predictTarget = "summary";
        appState.pages.predict = 0;
        switchTab("predict");
      };
    }

    document.getElementById("btn-run-predict").onclick = () => {
      searchAndPredictRace(appState.picker.date, appState.picker.course, appState.picker.raceNum);
    };

    if (currentRace) {
      document.getElementById("btn-cur-entries").onclick = () => {
        appState.pages.races = 1;
        renderApp();
      };
      document.getElementById("btn-cur-predict").onclick = () => {
        appState.predictTarget = "summary";
        appState.pages.predict = 0;
        switchTab("predict");
      };
      document.getElementById("btn-cur-finish").onclick = () => markRaceFinished(currentRace.id);
      document.getElementById("btn-cur-delete").onclick = () => deleteRace(currentRace.id);
    }

    document.getElementById("btn-open-saved-list").onclick = openQuickRacePickerModal;
    document.getElementById("btn-manual-direct").onclick = () => {
      openManualRaceModal(appState.picker.date, appState.picker.course, appState.picker.raceNum);
    };
    return;
  }

  // Page 1..N：現在選択中レースの出馬表（5頭ずつページ送り）
  if (!currentRace) return;
  const startIdx = (page - 1) * 5;
  const slice = currentRace.horses.slice(startIdx, startIdx + 5);
  const evalMap = new Map(getRankedEvaluations(currentRace).map(e => [e.horse.no, e]));

  container.innerHTML = `
    <div class="flex flex-col h-full justify-between gap-1.5">
      <div class="bg-slate-900 text-white rounded-xl px-3 py-1.5 flex items-center justify-between text-[11px] shrink-0">
        <span class="font-bold truncate">${currentRace.raceDateShort} ${currentRace.course}${currentRace.raceNo} ${escapeHtml(currentRace.name)}</span>
        <span class="text-[10px] font-bold ${currentRace.isFinalized ? "text-emerald-300" : "text-amber-300"} shrink-0">
          ${currentRace.isFinalized ? "人気開示済" : "🔒人気・オッズ非表示"}
        </span>
      </div>

      <div class="flex-1 min-h-0 flex flex-col justify-between gap-1.5">
        ${slice.map(h => {
          const ev = evalMap.get(h.no);
          return `
            <button data-score-horse="${h.no}" type="button" class="w-full text-left bg-white rounded-xl px-2.5 py-2 border border-slate-200 active:border-emerald-500 flex items-center justify-between gap-2 flex-1">
              <div class="flex items-center gap-2 min-w-0">
                ${wakuBadgeHtml(h, "w-7 h-7 text-xs")}
                <div class="min-w-0">
                  <div class="flex items-center gap-1.5">
                    <span class="text-xs font-extrabold text-slate-900 truncate">${escapeHtml(h.name)}</span>
                    <span class="text-[10px] text-slate-500 shrink-0">${escapeHtml(h.sexAge)} ${h.weight}kg</span>
                  </div>
                  <div class="flex items-center gap-1.5 mt-0.5">
                    <span class="text-[10px] px-1.5 rounded bg-slate-100 text-slate-700 font-bold">${escapeHtml(h.style)}</span>
                    ${formatPopOdds(h, currentRace.isFinalized)}
                    ${ev.unconfirmedCount > 0 ? `<span class="text-[9px] font-bold px-1 rounded bg-sky-100 text-sky-800">未確認${ev.unconfirmedCount}</span>` : ""}
                  </div>
                </div>
              </div>
              <div class="text-right shrink-0">
                <div class="text-sm font-black text-emerald-700 tabular-nums">${ev.totalScore.toFixed(1)}<span class="text-[9px] font-bold text-slate-400">点</span></div>
                <div class="text-[9px] text-slate-400">採点 ▶</div>
              </div>
            </button>
          `;
        }).join("")}
      </div>

      <div class="text-[10px] text-slate-500 text-center shrink-0">
        馬をタップで19項目の採点画面へ（馬体重・騎手調教師成績・調教は採点除外）
      </div>
    </div>
  `;

  container.querySelectorAll("[data-score-horse]").forEach(btn => {
    btn.onclick = () => {
      appState.predictTarget = Number(btn.getAttribute("data-score-horse"));
      appState.pages.predict = 0;
      appState.activeTab = "predict";
      renderApp();
    };
  });
}

// ========================================================================
// 10. タブ2：予想（100点評価ランキング／馬別項目採点／定性理論メモ）
// ========================================================================
function renderPredictTab(container) {
  const race = getCurrentRace();
  if (!race) {
    container.innerHTML = `
      <div class="bg-white rounded-2xl p-5 border border-slate-200 text-center m-auto space-y-3">
        <div class="text-xs font-extrabold text-slate-800">まだ予想対象のレースがありません</div>
        <p class="text-[11px] text-slate-500">「レース」タブで日付・開催地・レース番号を指定して予想を出してください。</p>
        <button id="btn-go-pick-from-predict" type="button" class="px-4 py-2 rounded-xl bg-emerald-600 text-white text-xs font-extrabold">レースを指定する</button>
      </div>
    `;
    document.getElementById("btn-go-pick-from-predict").onclick = () => switchTab("races");
    return;
  }

  // モードA：全体ランキング＆定性理論
  if (appState.predictTarget === "summary") {
    const ranked = getRankedEvaluations(race);
    const page = appState.pages.predict;
    const rankPages = Math.ceil(race.horses.length / 5);

    if (page < rankPages) {
      const slice = ranked.slice(page * 5, page * 5 + 5);
      const ticket = race.isFinalized ? buildFormationTicket(race) : null;
      const axisNo = ticket && !ticket.error && !ticket.locked && !ticket.needsOdds ? ticket.axisEntry.horse.no : null;

      container.innerHTML = `
        <div class="flex flex-col h-full justify-between gap-1.5">
          <div class="rounded-xl px-3 py-2 flex items-center justify-between gap-2 shrink-0 ${race.isFinalized ? "bg-emerald-50 border border-emerald-200" : "bg-amber-50 border border-amber-300"}">
            <div class="min-w-0">
              <div class="text-[11px] font-extrabold ${race.isFinalized ? "text-emerald-900" : "text-amber-900"}">
                ${race.isFinalized ? "✅ 100点評価確定済（人気開示中）" : "🔒 ブラインド採点中（人気非表示）"}
              </div>
              <div class="text-[9px] ${race.isFinalized ? "text-emerald-700" : "text-amber-700"} truncate">
                ${race.isFinalized ? "4番人気以下の評価上位から◎軸を選定" : "人気を見る前に採点を確認・調整して確定"}
              </div>
            </div>
            <button id="btn-toggle-finalize" type="button" class="px-2.5 py-1.5 rounded-lg text-[10px] font-extrabold shrink-0 ${race.isFinalized ? "bg-white text-slate-700 border border-slate-300" : "bg-amber-600 text-white shadow-sm"}">
              ${race.isFinalized ? "再採点" : "確定＆買い目 ▶"}
            </button>
          </div>

          <div class="flex-1 min-h-0 flex flex-col justify-between gap-1.5">
            ${slice.map(ev => {
              const h = ev.horse;
              const isAxis = axisNo === h.no;
              const barPct = Math.min(100, Math.max(0, ev.totalScore));
              const reviewText = getHorseShortReview(ev);
              return `
                <button data-edit-horse="${h.no}" type="button" class="w-full text-left bg-white rounded-xl px-2.5 py-1.5 border ${isAxis ? "border-emerald-600 ring-1 ring-emerald-500" : "border-slate-200"} active:bg-slate-50 flex flex-col justify-center flex-1 min-h-0">
                  <div class="flex items-center justify-between gap-2">
                    <div class="flex items-center gap-1.5 min-w-0">
                      <span class="text-[11px] font-black w-5 text-center ${ev.rank <= 3 ? "text-emerald-700" : "text-slate-400"}">${ev.rank}位</span>
                      ${wakuBadgeHtml(h, "w-6 h-6 text-[11px]")}
                      <span class="text-xs font-extrabold text-slate-900 truncate">${escapeHtml(h.name)}</span>
                      ${isAxis ? `<span class="text-[9px] font-black px-1.5 py-0.5 rounded bg-emerald-600 text-white shrink-0">◎軸</span>` : ""}
                    </div>
                    <div class="flex items-center gap-2 shrink-0">
                      ${formatPopOdds(h, race.isFinalized)}
                      <span class="text-sm font-black text-slate-900 tabular-nums">${ev.totalScore.toFixed(1)}<span class="text-[9px] text-slate-400">点</span></span>
                    </div>
                  </div>
                  <div class="flex items-center gap-2 mt-1">
                    <div class="flex-1 h-1.5 bg-slate-100 rounded-full overflow-hidden">
                      <div class="h-full rounded-full ${isAxis ? "bg-emerald-600" : "bg-slate-700"}" style="width:${barPct}%"></div>
                    </div>
                    <span class="text-[9px] text-slate-500 shrink-0 tabular-nums">
                      A:${ev.catTotals.A.toFixed(0)} B:${ev.catTotals.B.toFixed(0)} C:${ev.catTotals.C.toFixed(0)} D:${ev.catTotals.D.toFixed(0)} E:${ev.catTotals.E.toFixed(0)}
                      ${ev.unconfirmedCount > 0 ? ` <strong class="text-sky-700">[未確認${ev.unconfirmedCount}]</strong>` : ""}
                    </span>
                  </div>
                  <p class="text-[10px] text-slate-600 mt-1 leading-tight line-clamp-2 bg-slate-50 rounded-lg px-2 py-0.5 border border-slate-100">
                    ${escapeHtml(reviewText)}
                  </p>
                </button>
              `;
            }).join("")}
          </div>

          <div class="text-[10px] text-slate-500 text-center shrink-0">
            馬をタップして19項目の調整・「確認できない」設定・コメント閲覧へ
          </div>
        </div>
      `;

      document.getElementById("btn-toggle-finalize").onclick = () => toggleRaceFinalized(race);
      container.querySelectorAll("[data-edit-horse]").forEach(btn => {
        btn.onclick = () => {
          appState.predictTarget = Number(btn.getAttribute("data-edit-horse"));
          appState.pages.predict = 0;
          renderApp();
        };
      });
      return;
    }

    // 最終ページ：レース定性理論メモ＆調教師・騎手コメント（採点外）＋ 参照ソース
    const top3 = ranked.slice(0, 3);
    const hasSources = Array.isArray(race.sources) && race.sources.length > 0;
    container.innerHTML = `
      <div class="flex flex-col h-full justify-between gap-2">
        <div class="bg-white rounded-2xl p-3 border border-slate-200 flex-1 min-h-0 flex flex-col gap-2 overflow-hidden">
          <div class="grid grid-cols-2 gap-1.5 text-[10px] shrink-0">
            <div class="bg-slate-50 rounded-lg px-2 py-1 border border-slate-100"><span class="font-bold">馬場：</span>${escapeHtml(race.trackCondition)}／${escapeHtml(race.weather)}</div>
            <div class="bg-slate-50 rounded-lg px-2 py-1 border border-slate-100"><span class="font-bold">想定ペース：</span>${escapeHtml(race.paceForecast)}</div>
            <div class="col-span-2 bg-slate-50 rounded-lg px-2 py-1 border border-slate-100 truncate"><span class="font-bold">当日傾向：</span>${escapeHtml(race.biasNote)}</div>
          </div>
          <div class="shrink-0">
            <div class="flex items-center justify-between mb-1">
              <span class="text-xs font-extrabold text-slate-900">🧭 展開理論・条件替わり（採点外）</span>
              <button id="btn-edit-race-theory" type="button" class="text-[10px] font-bold px-2 py-0.5 rounded bg-slate-100 text-slate-700">編集</button>
            </div>
            <div class="bg-emerald-50/60 rounded-xl p-2 border border-emerald-100 text-[11px] text-slate-800 leading-relaxed line-clamp-4">
              ${escapeHtml(race.qualitativeTheory)}
            </div>
          </div>
          <div class="flex-1 min-h-0 flex flex-col gap-1 overflow-hidden">
            <span class="text-[11px] font-extrabold text-slate-900">🎙️ 評価上位3頭の陣営コメント（採点外）</span>
            ${top3.map(e => `
              <div class="bg-slate-50 rounded-lg px-2 py-1 border border-slate-100 flex items-start gap-1.5 min-h-0">
                ${wakuBadgeHtml(e.horse, "w-5 h-5 text-[10px]")}
                <p class="text-[10px] text-slate-700 leading-snug line-clamp-2 flex-1">${escapeHtml(e.horse.comment)}</p>
                ${toneBadgeHtml(e.horse.commentTone)}
              </div>
            `).join("")}
          </div>
          ${hasSources ? `<button id="btn-show-sources" type="button" class="shrink-0 py-1.5 rounded-lg bg-slate-100 text-slate-700 text-[10px] font-bold">🔗 検索参照ソース（${race.sources.length}件）</button>` : ""}
        </div>

        <button id="btn-go-ticket-from-theory" type="button" class="w-full py-2.5 rounded-xl bg-emerald-600 text-white text-xs font-extrabold active:bg-emerald-700 shrink-0">
          ${race.isFinalized ? "買い目（三連複1-3-7）を見る ▶" : "評価を確定して買い目を作る ▶"}
        </button>
      </div>
    `;

    document.getElementById("btn-edit-race-theory").onclick = () => openEditRaceTheoryModal(race);
    const srcBtn = document.getElementById("btn-show-sources");
    if (srcBtn) {
      srcBtn.onclick = () => {
        openModal("検索参照ソース", `
          <ul class="space-y-2">
            ${race.sources.filter(s => /^https?:\/\//.test(String(s.uri || ""))).map(s => `
              <li class="bg-slate-50 rounded-xl p-2 border border-slate-200">
                <a href="${escapeHtml(s.uri)}" target="_blank" rel="noopener noreferrer" class="text-xs font-bold text-emerald-700 underline break-all">${escapeHtml(s.title)}</a>
              </li>
            `).join("")}
          </ul>
        `);
      };
    }
    document.getElementById("btn-go-ticket-from-theory").onclick = () => {
      if (!race.isFinalized) toggleRaceFinalized(race);
      else {
        appState.pages.ticket = 0;
        switchTab("ticket");
      }
    };
    return;
  }

  // モードB：馬別の詳細100点採点（Page 0〜4: A〜Eカテゴリ / Page 5: コメント＆定性メモ）
  const horse = race.horses.find(h => h.no === appState.predictTarget) || race.horses[0];
  const ev = evaluateHorse(horse);
  const page = appState.pages.predict;
  const hIdx = race.horses.findIndex(h => h.no === horse.no);
  const prevHorse = race.horses[(hIdx - 1 + race.horses.length) % race.horses.length];
  const nextHorse = race.horses[(hIdx + 1) % race.horses.length];

  const topHorseNav = `
    <div class="bg-slate-900 text-white rounded-xl px-2.5 py-2 flex items-center justify-between gap-2 shrink-0">
      <button id="btn-back-summary" type="button" class="px-2 py-1 rounded-lg bg-slate-800 text-[10px] font-bold text-slate-200 shrink-0">◀ 順位表</button>
      <div class="flex items-center gap-1.5 min-w-0">
        ${wakuBadgeHtml(horse, "w-6 h-6 text-[11px]")}
        <div class="min-w-0">
          <div class="text-xs font-extrabold truncate">${escapeHtml(horse.name)}</div>
          <div class="text-[9px] text-slate-300 truncate">
            ${escapeHtml(horse.style)}・${race.isFinalized ? `${horse.popularity != null ? horse.popularity + "人気" : "人気不明"} ${horse.winOdds != null ? Number(horse.winOdds).toFixed(1) + "倍" : ""}` : "🔒人気非表示"}
          </div>
        </div>
      </div>
      <div class="flex items-center gap-1 shrink-0">
        <div class="text-right mr-1">
          <div id="live-horse-score" class="text-sm font-black text-emerald-400 tabular-nums leading-none">${ev.totalScore.toFixed(1)}</div>
          <div class="text-[8px] text-slate-400">/ 100点</div>
        </div>
        <button id="btn-prev-horse" type="button" class="w-6 h-6 rounded bg-slate-800 text-[10px] font-bold">↑</button>
        <button id="btn-next-horse" type="button" class="w-6 h-6 rounded bg-slate-800 text-[10px] font-bold">↓</button>
      </div>
    </div>
  `;

  if (page < 5) {
    const cat = SCORE_CATEGORIES[page];
    const catScaledMax = (cat.baseTotal * SCALE_FACTOR).toFixed(1);
    const catEarned = ev.catTotals[cat.id].toFixed(1);

    container.innerHTML = `
      <div class="flex flex-col h-full justify-between gap-1.5">
        ${topHorseNav}

        <div class="bg-white rounded-2xl p-2.5 border border-slate-200 flex-1 min-h-0 flex flex-col justify-between">
          <div class="flex items-center justify-between border-b border-slate-100 pb-1.5 shrink-0">
            <div>
              <div class="text-xs font-extrabold text-slate-900">${cat.name}</div>
              <div class="text-[9px] text-slate-500">基本${cat.baseTotal}点 → 比例配分後 ${catScaledMax}点満点</div>
            </div>
            <div id="live-cat-score" class="text-xs font-black px-2 py-1 rounded-lg bg-emerald-50 text-emerald-800 tabular-nums">
              ${catEarned} / ${catScaledMax}点
            </div>
          </div>

          <div class="flex-1 min-h-0 flex flex-col justify-around py-1">
            ${cat.items.map(item => {
              const rawVal = horse.scores[item.key];
              const isNull = rawVal === null || rawVal === undefined;
              const scaledMax = (item.baseMax * SCALE_FACTOR).toFixed(1);
              const scaledVal = isNull ? "確認できない" : `${(rawVal * SCALE_FACTOR).toFixed(1)} / ${scaledMax}`;
              return `
                <div class="py-1 border-b border-slate-50 last:border-b-0">
                  <div class="flex items-center justify-between gap-1 mb-1">
                    <span class="text-[11px] font-bold text-slate-800 truncate">${item.label}</span>
                    <div class="flex items-center gap-1.5 shrink-0">
                      <span id="val-${item.key}" class="text-[10px] font-extrabold tabular-nums ${isNull ? "text-sky-700" : "text-emerald-700"}">${scaledVal}</span>
                      <button data-toggle-null="${item.key}" type="button" class="text-[9px] font-bold px-1.5 py-0.5 rounded border ${isNull ? "bg-sky-600 text-white border-sky-600" : "bg-slate-50 text-slate-500 border-slate-200"}">
                        ${isNull ? "確認できない" : "不明にする"}
                      </button>
                    </div>
                  </div>
                  <input data-slider="${item.key}" type="range" min="0" max="${item.baseMax}" step="0.5" value="${isNull ? 0 : rawVal}" ${isNull ? "disabled" : ""} class="w-full" />
                </div>
              `;
            }).join("")}
          </div>

          ${cat.id === "E" ? `
            <div class="bg-slate-50 border border-slate-200 rounded-xl px-2.5 py-1.5 text-[9px] text-slate-600 shrink-0">
              ※ 騎手・調教師成績統計、馬体重、調教評価（計11点相当）は採点対象外とし、全19項目へ比例配分しています。
            </div>
          ` : `
            <div class="text-[9px] text-slate-400 text-right shrink-0">
              データが無い項目は推測で埋めず「不明にする（確認できない）」を選択
            </div>
          `}
        </div>
      </div>
    `;

    document.getElementById("btn-back-summary").onclick = () => {
      appState.predictTarget = "summary";
      appState.pages.predict = 0;
      renderApp();
    };
    document.getElementById("btn-prev-horse").onclick = () => {
      appState.predictTarget = prevHorse.no;
      renderApp();
    };
    document.getElementById("btn-next-horse").onclick = () => {
      appState.predictTarget = nextHorse.no;
      renderApp();
    };

    container.querySelectorAll("[data-slider]").forEach(slider => {
      slider.oninput = (e) => {
        const key = slider.getAttribute("data-slider");
        const itemDef = ALL_ITEMS.find(x => x.key === key);
        const val = Number(e.target.value);
        horse.scores[key] = val;
        saveState();

        const updated = evaluateHorse(horse);
        document.getElementById("live-horse-score").textContent = updated.totalScore.toFixed(1);
        document.getElementById("live-cat-score").textContent = `${updated.catTotals[cat.id].toFixed(1)} / ${catScaledMax}点`;
        document.getElementById(`val-${key}`).textContent = `${(val * SCALE_FACTOR).toFixed(1)} / ${(itemDef.baseMax * SCALE_FACTOR).toFixed(1)}`;
      };
    });

    container.querySelectorAll("[data-toggle-null]").forEach(btn => {
      btn.onclick = () => {
        const key = btn.getAttribute("data-toggle-null");
        const itemDef = ALL_ITEMS.find(x => x.key === key);
        if (horse.scores[key] === null || horse.scores[key] === undefined) {
          horse.scores[key] = Number((itemDef.baseMax * 0.5).toFixed(1));
        } else {
          horse.scores[key] = null;
        }
        saveState();
        renderApp();
      };
    });
    return;
  }

  // Page 5：馬別の採点外コメント＆定性メモ編集
  container.innerHTML = `
    <div class="flex flex-col h-full justify-between gap-2">
      ${topHorseNav}

      <div class="bg-white rounded-2xl p-3 border border-slate-200 flex-1 min-h-0 flex flex-col justify-between">
        <div class="space-y-2.5">
          <div>
            <div class="flex items-center justify-between mb-1">
              <span class="text-xs font-extrabold text-slate-900">🎙️ 調教師・騎手コメント（採点外）</span>
              ${toneBadgeHtml(horse.commentTone)}
            </div>
            <div class="bg-slate-50 rounded-xl p-2.5 border border-slate-100 text-[11px] text-slate-700 leading-relaxed">
              ${escapeHtml(horse.comment)}
            </div>
            <div class="grid grid-cols-3 gap-1.5 mt-1.5">
              <button data-set-tone="plus" type="button" class="py-1.5 rounded-lg text-[10px] font-bold border ${horse.commentTone === "plus" ? "bg-emerald-600 text-white border-emerald-600" : "bg-white text-slate-600 border-slate-200"}">好気配</button>
              <button data-set-tone="flat" type="button" class="py-1.5 rounded-lg text-[10px] font-bold border ${horse.commentTone === "flat" ? "bg-slate-800 text-white border-slate-800" : "bg-white text-slate-600 border-slate-200"}">普通</button>
              <button data-set-tone="caution" type="button" class="py-1.5 rounded-lg text-[10px] font-bold border ${horse.commentTone === "caution" ? "bg-rose-600 text-white border-rose-600" : "bg-white text-slate-600 border-slate-200"}">課題あり</button>
            </div>
          </div>

          <div>
            <div class="flex items-center justify-between mb-1">
              <span class="text-xs font-extrabold text-slate-900">📝 個別の理論メモ・買い目理由</span>
              <button id="btn-edit-horse-memo" type="button" class="text-[10px] font-bold px-2 py-0.5 rounded bg-slate-100 text-slate-700">編集</button>
            </div>
            <div class="bg-emerald-50/60 rounded-xl p-2.5 border border-emerald-100 text-[11px] text-slate-800 leading-relaxed">
              ${escapeHtml(horse.horseTheory)}
            </div>
          </div>
        </div>

        <div class="bg-slate-50 rounded-xl px-2.5 py-2 border border-slate-100 flex items-center justify-between text-[10px]">
          <span class="text-slate-600">確認できない項目：<strong>${ev.unconfirmedCount}件</strong>（${ev.unconfirmedScaledMax.toFixed(1)}点分）</span>
          <span class="font-extrabold text-emerald-700">合計 ${ev.totalScore.toFixed(1)}点</span>
        </div>
      </div>
    </div>
  `;

  document.getElementById("btn-back-summary").onclick = () => {
    appState.predictTarget = "summary";
    appState.pages.predict = 0;
    renderApp();
  };
  document.getElementById("btn-prev-horse").onclick = () => {
    appState.predictTarget = prevHorse.no;
    renderApp();
  };
  document.getElementById("btn-next-horse").onclick = () => {
    appState.predictTarget = nextHorse.no;
    renderApp();
  };
  container.querySelectorAll("[data-set-tone]").forEach(btn => {
    btn.onclick = () => {
      horse.commentTone = btn.getAttribute("data-set-tone");
      saveState();
      renderApp();
    };
  });
  document.getElementById("btn-edit-horse-memo").onclick = () => openEditHorseMemoModal(horse);
}

// ========================================================================
// 11. タブ3：買い目（三連複1-3-7 15点／見送り判定／短い選定理由）
// ========================================================================
function renderTicketTab(container) {
  const race = getCurrentRace();
  if (!race) {
    container.innerHTML = `
      <div class="bg-white rounded-2xl p-5 border border-slate-200 text-center m-auto space-y-3">
        <div class="text-xs font-extrabold text-slate-800">まだ予想対象のレースがありません</div>
        <p class="text-[11px] text-slate-500">「レース」タブで日付・開催地・レース番号を指定して予想を出してください。</p>
        <button id="btn-go-pick-from-ticket" type="button" class="px-4 py-2 rounded-xl bg-emerald-600 text-white text-xs font-extrabold">レースを指定する</button>
      </div>
    `;
    document.getElementById("btn-go-pick-from-ticket").onclick = () => switchTab("races");
    return;
  }

  const tk = buildFormationTicket(race);

  if (tk.locked) {
    container.innerHTML = `
      <div class="bg-white rounded-2xl p-5 border-2 border-amber-300 shadow-sm m-auto text-center space-y-3">
        <div class="w-12 h-12 rounded-2xl bg-amber-100 text-amber-700 text-2xl flex items-center justify-center mx-auto">🔒</div>
        <div>
          <h2 class="text-sm font-black text-slate-900">人気・オッズを見る前の採点中です</h2>
          <p class="text-[11px] text-slate-600 mt-1 leading-relaxed">
            理論ルールにより、独立100点評価を確定するまで人気・オッズと買い目を非表示にしています。「予想」タブで採点を確認後に確定してください。
          </p>
        </div>
        <div class="grid grid-cols-2 gap-2 pt-1">
          <button id="btn-go-score-first" type="button" class="py-2.5 rounded-xl bg-slate-100 text-slate-800 text-xs font-extrabold">採点を確認</button>
          <button id="btn-finalize-now" type="button" class="py-2.5 rounded-xl bg-amber-600 text-white text-xs font-extrabold">評価確定＆開示</button>
        </div>
      </div>
    `;
    document.getElementById("btn-go-score-first").onclick = () => switchTab("predict");
    document.getElementById("btn-finalize-now").onclick = () => toggleRaceFinalized(race);
    return;
  }

  if (tk.needsOdds) {
    container.innerHTML = `
      <div class="bg-white rounded-2xl p-5 border-2 border-sky-300 shadow-sm m-auto text-center space-y-3">
        <div class="w-12 h-12 rounded-2xl bg-sky-100 text-sky-700 text-2xl flex items-center justify-center mx-auto">🔢</div>
        <div>
          <h2 class="text-sm font-black text-slate-900">人気・オッズが未確認です</h2>
          <p class="text-[11px] text-slate-600 mt-1 leading-relaxed">${escapeHtml(tk.error)}</p>
        </div>
        <button id="btn-input-odds-now" type="button" class="w-full py-2.5 rounded-xl bg-sky-600 text-white text-xs font-extrabold">人気・オッズを入力して買い目を出す</button>
      </div>
    `;
    document.getElementById("btn-input-odds-now").onclick = () => openBulkOddsModal(race);
    return;
  }

  if (tk.error) {
    container.innerHTML = `<div class="bg-rose-50 border border-rose-200 rounded-2xl p-4 text-xs text-rose-700 m-auto">${escapeHtml(tk.error)}</div>`;
    return;
  }

  const page = appState.pages.ticket;

  // Page 0：パッと見て分かるフォーメーション＆買い／見送り判定
  if (page === 0) {
    container.innerHTML = `
      <div class="flex flex-col h-full justify-between gap-2">
        <div class="rounded-2xl p-3 text-white shadow-sm shrink-0 ${tk.isSkip ? "bg-gradient-to-r from-rose-600 to-rose-700" : "bg-gradient-to-r from-emerald-600 to-teal-700"}">
          <div class="flex items-center justify-between">
            <div>
              <div class="text-[10px] font-bold opacity-90">三連複 1-3-7 フォーメーション（15点）</div>
              <div class="text-lg font-black tracking-tight mt-0.5">
                ${tk.isSkip ? "⛔ 見送り（15倍以下）" : "✅ 買い（15点勝負）"}
              </div>
            </div>
            <div class="text-right bg-black/20 rounded-xl px-2.5 py-1.5">
              <div class="text-[9px] opacity-85">${tk.actualCount === tk.combos.length ? "実オッズ" : "想定配当"}レンジ</div>
              <div class="text-sm font-black tabular-nums">${tk.minOdds.toFixed(1)}〜${tk.maxOdds.toFixed(0)}倍</div>
              <div class="text-[8px] opacity-80">${escapeHtml(tk.oddsBasisNote)}</div>
            </div>
          </div>
        </div>

        <div class="bg-white rounded-2xl p-2.5 border border-slate-200 flex-1 min-h-0 flex flex-col justify-between">
          <div class="bg-emerald-50 rounded-xl p-2.5 border border-emerald-200">
            <div class="flex items-center justify-between mb-1">
              <span class="text-[10px] font-black text-emerald-800">1列目 ◎軸（4番人気以下・評価最上位）</span>
              <span class="text-[10px] font-bold text-emerald-700">${tk.axisEntry.totalScore.toFixed(1)}点</span>
            </div>
            <div class="flex items-center justify-between">
              <div class="flex items-center gap-2 min-w-0">
                ${wakuBadgeHtml(tk.axisEntry.horse, "w-8 h-8 text-sm")}
                <div class="min-w-0">
                  <div class="text-sm font-black text-slate-900 truncate">${escapeHtml(tk.axisEntry.horse.name)}</div>
                  <div class="text-[10px] text-slate-600">${tk.axisEntry.horse.popularity}人気（${Number(tk.axisEntry.horse.winOdds || 0).toFixed(1)}倍）・${escapeHtml(tk.axisEntry.horse.style)}</div>
                </div>
              </div>
              <span class="text-[10px] font-black px-2 py-0.5 rounded-full bg-emerald-600 text-white shrink-0">評価${tk.axisEntry.rank}位</span>
            </div>
          </div>

          <div class="bg-slate-50 rounded-xl p-2 border border-slate-200">
            <div class="text-[10px] font-black text-slate-700 mb-1">2列目 相手3頭（1〜3人気から2頭＋もう1頭）</div>
            <div class="grid grid-cols-3 gap-1.5">
              ${tk.col2Entries.map(e => `
                <div class="bg-white rounded-lg p-1.5 border border-slate-200 flex items-center gap-1.5 min-w-0">
                  ${wakuBadgeHtml(e.horse, "w-6 h-6 text-xs")}
                  <div class="min-w-0">
                    <div class="text-[10px] font-extrabold text-slate-900 truncate">${escapeHtml(e.horse.name)}</div>
                    <div class="text-[9px] text-slate-500">${e.horse.popularity != null ? e.horse.popularity + "人" : "-"} ${e.totalScore.toFixed(0)}pt</div>
                  </div>
                </div>
              `).join("")}
            </div>
          </div>

          <div class="bg-slate-50 rounded-xl p-2 border border-slate-200">
            <div class="text-[10px] font-black text-slate-700 mb-1">3列目 追加4頭（2列目3頭＋下記4頭＝計7頭）</div>
            <div class="grid grid-cols-4 gap-1">
              ${tk.col3ExtraEntries.map(e => `
                <div class="bg-white rounded-lg py-1.5 px-1 border border-slate-200 text-center">
                  <div class="flex justify-center">${wakuBadgeHtml(e.horse, "w-6 h-6 text-xs")}</div>
                  <div class="text-[9px] font-bold text-slate-800 truncate mt-1">${escapeHtml(e.horse.name)}</div>
                  <div class="text-[8px] text-slate-500">${e.horse.popularity != null ? e.horse.popularity + "人気" : "-"}</div>
                </div>
              `).join("")}
            </div>
          </div>
        </div>

        <div class="grid grid-cols-3 gap-1.5 shrink-0">
          <button id="btn-edit-odds" type="button" class="py-2 rounded-xl bg-white border border-slate-300 text-slate-700 text-[10px] font-extrabold active:bg-slate-100">人気・オッズ</button>
          <button id="btn-custom-ticket" type="button" class="py-2 rounded-xl bg-white border border-slate-300 text-slate-800 text-[10px] font-extrabold active:bg-slate-100">買い目調整</button>
          <button id="btn-copy-ticket" type="button" class="py-2 rounded-xl bg-slate-900 text-white text-[10px] font-extrabold active:bg-slate-700">コピー</button>
        </div>
      </div>
    `;

    document.getElementById("btn-edit-odds").onclick = () => openBulkOddsModal(race);
    document.getElementById("btn-custom-ticket").onclick = () => openCustomizeTicketModal(race, tk);
    document.getElementById("btn-copy-ticket").onclick = () => copyTicketText(race, tk);
    return;
  }

  // Page 1：選んだ理由（◎軸・2列目3頭）
  if (page === 1) {
    const targets = [
      { role: "◎ 軸（1列目）", badge: "bg-emerald-600 text-white", entry: tk.axisEntry },
      ...tk.col2Entries.map(e => ({
        role: (e.horse.popularity != null && e.horse.popularity <= 3) ? "○ 2列目（1〜3人気枠）" : "▲ 2列目（もう1頭枠）",
        badge: "bg-slate-800 text-white",
        entry: e
      }))
    ];

    container.innerHTML = `
      <div class="flex flex-col h-full justify-between gap-1.5">
        <div class="text-[11px] font-extrabold text-slate-700 px-1 shrink-0">◎軸・2列目（計4頭）の選定理由</div>
        <div class="flex-1 min-h-0 flex flex-col justify-between gap-1.5">
          ${targets.map(t => `
            <div class="bg-white rounded-xl p-2.5 border border-slate-200 flex-1 flex flex-col justify-center">
              <div class="flex items-center justify-between gap-1.5">
                <div class="flex items-center gap-1.5 min-w-0">
                  ${wakuBadgeHtml(t.entry.horse, "w-6 h-6 text-[11px]")}
                  <span class="text-xs font-extrabold text-slate-900 truncate">${escapeHtml(t.entry.horse.name)}</span>
                  <span class="text-[9px] font-bold px-1.5 py-0.5 rounded ${t.badge} shrink-0">${t.role}</span>
                </div>
                <span class="text-[11px] font-black text-emerald-700 shrink-0 tabular-nums">${t.entry.totalScore.toFixed(1)}点 / ${t.entry.horse.popularity != null ? t.entry.horse.popularity + "人" : "-"}</span>
              </div>
              <p class="text-[10px] text-slate-600 mt-1 leading-snug line-clamp-2">${escapeHtml(t.entry.horse.horseTheory)}</p>
            </div>
          `).join("")}
        </div>
      </div>
    `;
    return;
  }

  // Page 2：選んだ理由（3列目4頭＋見送り判定根拠）
  if (page === 2) {
    container.innerHTML = `
      <div class="flex flex-col h-full justify-between gap-1.5">
        <div class="rounded-xl p-2.5 border shrink-0 ${tk.isSkip ? "bg-rose-50 border-rose-200 text-rose-900" : "bg-emerald-50 border-emerald-200 text-emerald-900"}">
          <div class="text-[11px] font-black">${tk.isSkip ? "⛔ 見送り判定の根拠" : "✅ 買い判定の根拠"}</div>
          <p class="text-[10px] mt-0.5 leading-snug">${escapeHtml(tk.skipReason)}</p>
        </div>

        <div class="flex-1 min-h-0 flex flex-col justify-between gap-1.5">
          ${tk.col3ExtraEntries.map(e => `
            <div class="bg-white rounded-xl p-2.5 border border-slate-200 flex-1 flex flex-col justify-center">
              <div class="flex items-center justify-between gap-1.5">
                <div class="flex items-center gap-1.5 min-w-0">
                  ${wakuBadgeHtml(e.horse, "w-6 h-6 text-[11px]")}
                  <span class="text-xs font-extrabold text-slate-900 truncate">${escapeHtml(e.horse.name)}</span>
                  <span class="text-[9px] font-bold px-1.5 py-0.5 rounded bg-slate-100 text-slate-700 shrink-0">△ 3列目</span>
                </div>
                <span class="text-[11px] font-bold text-slate-700 shrink-0 tabular-nums">${e.totalScore.toFixed(1)}点 / ${e.horse.popularity != null ? e.horse.popularity + "人" : "-"}</span>
              </div>
              <p class="text-[10px] text-slate-600 mt-1 leading-snug truncate">${escapeHtml(e.horse.horseTheory)}</p>
            </div>
          `).join("")}
        </div>
      </div>
    `;
    return;
  }

  // Page 3：三連複 全15点一覧（3列×5行）
  container.innerHTML = `
    <div class="flex flex-col h-full justify-between gap-2">
      <div class="flex items-center justify-between px-1 shrink-0">
        <span class="text-xs font-extrabold text-slate-800">三連複 全15点（倍率順）</span>
        <button id="btn-input-trio-odds" type="button" class="text-[10px] font-extrabold px-2 py-1 rounded-lg bg-slate-900 text-white">実オッズ入力</button>
      </div>
      <div class="text-[9px] text-slate-500 px-1 -mt-1 shrink-0">赤＝15倍以下（取りガミ圏）／「実」＝実オッズ、無印＝推定</div>

      <div class="grid grid-cols-3 gap-1.5 flex-1 min-h-0">
        ${tk.combos.map((c, idx) => {
          const under = c.estOdds <= 15.0;
          return `
            <div class="bg-white rounded-xl px-2 py-1.5 border ${under ? "border-rose-300 bg-rose-50/50" : "border-slate-200"} flex flex-col items-center justify-center">
              <div class="text-[9px] text-slate-400 font-bold">#${idx + 1}</div>
              <div class="text-xs font-black text-slate-900 tabular-nums tracking-tight">${c.label}</div>
              <div class="text-[10px] font-extrabold tabular-nums ${under ? "text-rose-600" : "text-emerald-700"}">${c.isActual ? "実 " : ""}${c.estOdds.toFixed(1)}倍</div>
            </div>
          `;
        }).join("")}
      </div>

      <div class="bg-slate-900 text-white rounded-xl px-3 py-2 text-[10px] flex items-center justify-between shrink-0">
        <span>合計 <strong>15点</strong>（100円×15＝1,500円）</span>
        <span>中央値 <strong>${tk.medianOdds.toFixed(1)}倍</strong></span>
      </div>
    </div>
  `;
  document.getElementById("btn-input-trio-odds").onclick = () => openTrioOddsModal(race, tk);
}

/** 三連複の実オッズを15点分入力（推定式より優先して見送り判定に使う） */
function openTrioOddsModal(race, tk) {
  const cur = race.trioOdds || {};
  openModal(`${race.course}${race.raceNo} 三連複 実オッズ入力`, `
    <div class="space-y-2">
      <p class="text-[10px] text-slate-500">JRA公式等で確認した三連複オッズを入力。空欄は推定配当のまま判定します。</p>
      <div class="grid grid-cols-3 gap-1.5">
        ${tk.combos.map(c => `
          <label class="bg-slate-50 rounded-lg p-1.5 border border-slate-200 text-center">
            <div class="text-[11px] font-black tabular-nums">${c.label}</div>
            <input data-trio-key="${c.label}" type="number" inputmode="decimal" min="1" step="0.1" placeholder="推定${estimateTrioOdds(...c.horses).toFixed(0)}" value="${cur[c.label] != null ? cur[c.label] : ""}" class="w-full mt-1 rounded border border-slate-300 px-1 py-1 text-[11px] font-bold text-center" />
          </label>
        `).join("")}
      </div>
      <div class="grid grid-cols-2 gap-2">
        <button id="btn-clear-trio" type="button" class="py-2.5 rounded-xl bg-slate-100 text-slate-700 text-xs font-bold">すべて消去</button>
        <button id="btn-save-trio" type="button" class="py-2.5 rounded-xl bg-emerald-600 text-white text-xs font-extrabold">反映する</button>
      </div>
    </div>
  `);
  document.getElementById("btn-clear-trio").onclick = () => {
    race.trioOdds = {};
    saveState(); closeModal(); renderApp();
    showToast("実オッズを消去しました");
  };
  document.getElementById("btn-save-trio").onclick = () => {
    const next = { ...(race.trioOdds || {}) };
    document.querySelectorAll("[data-trio-key]").forEach(inp => {
      const v = Number(inp.value);
      const k = inp.getAttribute("data-trio-key");
      if (inp.value && v >= 1) next[k] = Number(v.toFixed(1));
      else delete next[k];
    });
    race.trioOdds = next;
    saveState(); closeModal(); renderApp();
    showToast("実オッズを反映しました");
  };
}

// ========================================================================
// 12. タブ4：終わった分（初期表示から隔離された終了済みレース）
// ========================================================================
function renderFinishedTab(container) {
  const fins = getFinishedRaces();
  if (fins.length === 0) {
    container.innerHTML = `
      <div class="bg-white rounded-2xl p-5 border border-slate-200 text-center m-auto">
        <div class="text-2xl mb-1">📂</div>
        <div class="text-sm font-extrabold text-slate-800">終わったレースはまだありません</div>
        <p class="text-xs text-slate-500 mt-1">「レース」タブで「終了へ移動」を押すとこちらへ隔離されます。</p>
      </div>
    `;
    return;
  }

  const page = appState.pages.finished;
  const sel = getCurrentRace();
  const tk = buildFormationTicket(sel);

  // Page 0：終わった分一覧（3件まで1画面表示）
  if (page === 0) {
    const visible = fins.slice(0, 3);
    container.innerHTML = `
      <div class="flex flex-col h-full justify-between gap-2">
        <div class="text-[11px] font-extrabold text-slate-600 px-1 shrink-0">終了済みレース（計${fins.length}R・初期一覧から除外済）</div>

        <div class="flex-1 min-h-0 flex flex-col gap-2">
          ${visible.map(r => {
            const isSel = r.id === sel.id;
            const rtk = buildFormationTicket(r);
            let badge = `<span class="text-[10px] font-bold px-2 py-0.5 rounded-full bg-slate-100 text-slate-600">結果未入力</span>`;
            if (r.result && !rtk.locked && !rtk.error && !rtk.needsOdds) {
              const key = [...r.result.top3].sort((a, b) => a - b).join("-");
              if (rtk.isSkip) badge = `<span class="text-[10px] font-bold px-2 py-0.5 rounded-full bg-amber-100 text-amber-800">⛔ 見送り回避</span>`;
              else if (rtk.combos.some(c => c.label === key)) badge = `<span class="text-[10px] font-bold px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-800">🎯 的中 ${(r.result.trioPayout / 100).toFixed(1)}倍</span>`;
              else badge = `<span class="text-[10px] font-bold px-2 py-0.5 rounded-full bg-rose-100 text-rose-700">不的中</span>`;
            }
            return `
              <div data-pick-fin="${r.id}" class="bg-white rounded-2xl p-3 border-2 transition cursor-pointer flex flex-col justify-between ${isSel ? "border-slate-900 shadow-sm" : "border-slate-200"}">
                <div>
                  <div class="flex items-center justify-between gap-2">
                    <div class="flex items-center gap-1.5 min-w-0">
                      <span class="text-[10px] font-extrabold px-1.5 py-0.5 rounded bg-slate-700 text-white shrink-0">${r.raceDateShort} ${r.course}${r.raceNo}</span>
                      <span class="text-xs font-extrabold text-slate-900 truncate">${escapeHtml(r.name)}</span>
                    </div>
                    ${badge}
                  </div>
                  <p class="text-[10px] text-slate-600 mt-1.5 truncate">${escapeHtml(r.result ? r.result.reviewNote : "結果未入力（次ページで記録可能）")}</p>
                </div>
                <div class="grid grid-cols-2 gap-1.5 mt-2">
                  <button data-fin-detail="${r.id}" type="button" class="py-1.5 rounded-xl bg-slate-900 text-white text-[11px] font-bold">結果・振り返り ▶</button>
                  <button data-restore-race="${r.id}" type="button" class="py-1.5 rounded-xl bg-slate-100 text-slate-700 text-[11px] font-bold">未終了へ戻す</button>
                </div>
              </div>
            `;
          }).join("")}
        </div>

        ${fins.length > 3 ? `
          <button id="btn-all-finished-modal" type="button" class="py-2 rounded-xl bg-slate-200 text-slate-800 text-[11px] font-extrabold shrink-0">すべての終了済み（${fins.length}R）から選ぶ</button>
        ` : `
          <div class="text-[10px] text-slate-400 text-center shrink-0">「次へ ▶」で選択中レースの着順・理論振り返りを表示</div>
        `}
      </div>
    `;

    container.querySelectorAll("[data-pick-fin]").forEach(card => {
      card.onclick = () => {
        appState.selectedFinishedId = card.getAttribute("data-pick-fin");
        renderApp();
      };
    });
    container.querySelectorAll("[data-fin-detail]").forEach(btn => {
      btn.onclick = (e) => {
        e.stopPropagation();
        appState.selectedFinishedId = btn.getAttribute("data-fin-detail");
        appState.pages.finished = 1;
        renderApp();
      };
    });
    container.querySelectorAll("[data-restore-race]").forEach(btn => {
      btn.onclick = (e) => {
        e.stopPropagation();
        restoreRaceToActive(btn.getAttribute("data-restore-race"));
      };
    });
    const allBtn = document.getElementById("btn-all-finished-modal");
    if (allBtn) allBtn.onclick = openQuickRacePickerModal;
    return;
  }

  // Page 1：終了レースの結果詳細＆理論振り返り
  const horseMap = new Map(sel.horses.map(h => [h.no, h]));
  const hasResult = sel.result && Array.isArray(sel.result.top3) && sel.result.top3.length === 3;
  const resKey = hasResult ? [...sel.result.top3].sort((a, b) => a - b).join("-") : null;
  const isHit = hasResult && !tk.locked && !tk.error && !tk.needsOdds && !tk.isSkip && tk.combos.some(c => c.label === resKey);

  container.innerHTML = `
    <div class="flex flex-col h-full justify-between gap-2">
      <div class="bg-white rounded-2xl p-3 border border-slate-200 flex-1 min-h-0 flex flex-col justify-between">
        <div>
          <div class="flex items-center justify-between border-b border-slate-100 pb-2">
            <div>
              <div class="text-[10px] text-slate-500">${sel.raceDateShort} ${sel.course}${sel.raceNo}</div>
              <div class="text-sm font-black text-slate-900">${escapeHtml(sel.name)} 結果</div>
            </div>
            <button id="btn-edit-result" type="button" class="px-2.5 py-1 rounded-lg bg-slate-100 text-slate-700 text-[10px] font-bold">結果編集</button>
          </div>

          ${hasResult ? `
            <div class="grid grid-cols-3 gap-1.5 mt-2.5">
              ${sel.result.top3.map((no, idx) => {
                const h = horseMap.get(no);
                return `
                  <div class="bg-slate-50 rounded-xl p-2 border border-slate-100 text-center">
                    <div class="text-[9px] font-extrabold text-slate-400">${idx + 1}着</div>
                    <div class="mt-1 flex justify-center">${h ? wakuBadgeHtml(h, "w-7 h-7 text-xs") : no}</div>
                    <div class="text-[10px] font-bold text-slate-900 truncate mt-1">${h ? escapeHtml(h.name) : `${no}番`}</div>
                    <div class="text-[9px] text-slate-500">${sel.isFinalized && h?.popularity != null ? `${h.popularity}人気` : ""}</div>
                  </div>
                `;
              }).join("")}
            </div>
            <div class="mt-2.5 rounded-xl p-2.5 border ${tk.isSkip ? "bg-amber-50 border-amber-200" : isHit ? "bg-emerald-50 border-emerald-200" : "bg-rose-50 border-rose-200"} flex items-center justify-between">
              <span class="text-xs font-black ${tk.isSkip ? "text-amber-900" : isHit ? "text-emerald-900" : "text-rose-800"}">
                ${(tk.locked || tk.needsOdds || tk.error) ? "買い目未確定（判定なし）" : tk.isSkip ? "⛔ 見送り（取りガミ回避）" : isHit ? "🎯 三連複15点的中！" : "不的中"}
              </span>
              <span class="text-sm font-black text-slate-900 tabular-nums">三連複 ${Number(sel.result.trioPayout || 0).toLocaleString()}円</span>
            </div>
          ` : `
            <div class="mt-3 bg-slate-50 rounded-xl p-3 text-center text-xs text-slate-500">
              まだ着順・払戻が未入力です。「結果編集」から記録できます。
            </div>
          `}
        </div>

        <div class="bg-slate-50 rounded-xl p-2.5 border border-slate-100">
          <div class="text-[10px] font-extrabold text-slate-700 mb-1">
            当時の予想：${!tk.locked && !tk.error && !tk.needsOdds ? `◎${tk.axisEntry.horse.no} ${tk.axisEntry.horse.name}（${tk.isSkip ? "見送り" : "1-3-7・15点"}）` : "採点未確定"}
          </div>
          <p class="text-[11px] text-slate-600 leading-snug">${escapeHtml(sel.result ? sel.result.reviewNote : sel.qualitativeTheory)}</p>
        </div>
      </div>

      <button id="btn-restore-from-detail" type="button" class="w-full py-2.5 rounded-xl bg-white border border-slate-300 text-slate-700 text-xs font-extrabold shrink-0">
        このレースを未終了一覧へ戻す
      </button>
    </div>
  `;

  document.getElementById("btn-edit-result").onclick = () => openEditResultModal(sel);
  document.getElementById("btn-restore-from-detail").onclick = () => restoreRaceToActive(sel.id);
}

// ========================================================================
// 13. 各種アクション＆モーダル（alert/confirm一切不使用）
// ========================================================================
function toggleRaceFinalized(race) {
  if (!race.isFinalized) {
    openModal("評価を確定して人気・オッズを開示", `
      <p class="text-xs text-slate-700 leading-relaxed">
        全頭の独立100点評価を確定し、<strong>人気・単勝オッズを開示</strong>して「三連複1-3-7フォーメーション（15点）」および15倍以下の見送り判定を算出しますか？
      </p>
      <div class="grid grid-cols-2 gap-2 mt-4">
        <button id="btn-cancel-fin" type="button" class="py-2.5 rounded-xl bg-slate-100 text-slate-700 font-bold text-xs">まだ採点する</button>
        <button id="btn-ok-fin" type="button" class="py-2.5 rounded-xl bg-emerald-600 text-white font-extrabold text-xs">確定して開示</button>
      </div>
    `);
    document.getElementById("btn-cancel-fin").onclick = closeModal;
    document.getElementById("btn-ok-fin").onclick = () => {
      race.isFinalized = true;
      saveState();
      closeModal();
      showToast("評価確定！買い目を開示しました");
      appState.pages.ticket = 0;
      switchTab("ticket");
    };
  } else {
    openModal("再採点（人気を再び非表示にする）", `
      <p class="text-xs text-slate-700 leading-relaxed">
        このレースを「採点中」へ戻し、人気・オッズを非表示にして点数を調整し直しますか？
      </p>
      <div class="grid grid-cols-2 gap-2 mt-4">
        <button id="btn-cancel-unfin" type="button" class="py-2.5 rounded-xl bg-slate-100 text-slate-700 font-bold text-xs">キャンセル</button>
        <button id="btn-ok-unfin" type="button" class="py-2.5 rounded-xl bg-amber-600 text-white font-extrabold text-xs">採点中へ戻す</button>
      </div>
    `);
    document.getElementById("btn-cancel-unfin").onclick = closeModal;
    document.getElementById("btn-ok-unfin").onclick = () => {
      race.isFinalized = false;
      saveState();
      closeModal();
      showToast("人気・オッズを非表示に戻しました");
      renderApp();
    };
  }
}

function markRaceFinished(raceId) {
  const race = appState.races.find(r => r.id === raceId);
  if (!race) return;
  race.isFinished = true;
  const actives = getActiveRaces();
  appState.selectedRaceId = actives.length > 0 ? actives[0].id : null;
  appState.selectedFinishedId = race.id;
  appState.pages.races = 0;
  saveState();
  showToast(`${race.course}${race.raceNo} を「終わった分」へ移動しました`);
  renderApp();
}

function restoreRaceToActive(raceId) {
  const race = appState.races.find(r => r.id === raceId);
  if (!race) return;
  race.isFinished = false;
  appState.selectedRaceId = race.id;
  const fins = getFinishedRaces();
  appState.selectedFinishedId = fins.length > 0 ? fins[0].id : null;
  appState.pages.finished = 0;
  saveState();
  showToast(`${race.course}${race.raceNo} を未終了へ戻しました`);
  switchTab("races");
}

function deleteRace(raceId) {
  const race = appState.races.find(r => r.id === raceId);
  if (!race) return;
  appState.races = appState.races.filter(r => r.id !== raceId);
  const actives = getActiveRaces();
  const fins = getFinishedRaces();
  if (appState.selectedRaceId === raceId) {
    appState.selectedRaceId = actives.length > 0 ? actives[0].id : null;
  }
  if (appState.selectedFinishedId === raceId) {
    appState.selectedFinishedId = fins.length > 0 ? fins[0].id : null;
  }
  appState.pages.races = 0;
  appState.pages.predict = 0;
  appState.pages.ticket = 0;
  appState.pages.finished = 0;
  saveState();
  showToast(`${race.course}${race.raceNo} を削除しました`);
  renderApp();
}

/** 人気・単勝オッズを一括入力・更新するモーダル */
function openBulkOddsModal(race) {
  openModal(`${race.course}${race.raceNo} 人気・オッズ入力`, `
    <div class="space-y-2.5">
      <div class="flex items-center justify-between gap-2 bg-slate-50 rounded-xl p-2 border border-slate-200">
        <span class="text-[10px] text-slate-600">オッズ入力後に人気順位を自動採番できます</span>
        <button id="btn-auto-rank-pop" type="button" class="px-2.5 py-1 rounded-lg bg-slate-900 text-white text-[10px] font-bold shrink-0">オッズから人気自動計算</button>
      </div>
      <div class="space-y-1.5 max-h-64 overflow-y-auto pr-1">
        ${race.horses.map(h => `
          <div class="flex items-center justify-between gap-1.5 bg-white border border-slate-200 rounded-xl px-2 py-1.5">
            <div class="flex items-center gap-1.5 min-w-0 flex-1">
              ${wakuBadgeHtml(h, "w-5 h-5 text-[10px]")}
              <span class="text-[11px] font-bold text-slate-900 truncate">${escapeHtml(h.name)}</span>
            </div>
            <div class="flex items-center gap-1 shrink-0">
              <input data-pop-no="${h.no}" type="number" min="1" max="18" placeholder="人気" value="${h.popularity != null ? h.popularity : ""}" class="w-12 rounded-lg border border-slate-300 px-1.5 py-1 text-[11px] font-bold text-center" />
              <input data-odds-no="${h.no}" type="number" min="1" step="0.1" placeholder="倍" value="${h.winOdds != null ? h.winOdds : ""}" class="w-16 rounded-lg border border-slate-300 px-1.5 py-1 text-[11px] font-bold text-right" />
            </div>
          </div>
        `).join("")}
      </div>
      <button id="btn-save-bulk-odds" type="button" class="w-full py-2.5 rounded-xl bg-emerald-600 text-white text-xs font-extrabold">人気・オッズを反映する</button>
    </div>
  `);

  document.getElementById("btn-auto-rank-pop").onclick = () => {
    const rows = race.horses.map(h => {
      const oRaw = document.querySelector(`[data-odds-no="${h.no}"]`).value;
      const oNum = oRaw ? Number(oRaw) : null;
      return { no: h.no, odds: (oNum && !Number.isNaN(oNum) && oNum >= 1) ? oNum : null };
    }).filter(r => r.odds !== null).sort((a, b) => a.odds - b.odds);

    rows.forEach((r, idx) => {
      const popInput = document.querySelector(`[data-pop-no="${r.no}"]`);
      if (popInput) popInput.value = String(idx + 1);
    });
    showToast(rows.length > 0 ? "オッズ順に人気順位を採番しました" : "先に単勝オッズを入力してください");
  };

  document.getElementById("btn-save-bulk-odds").onclick = () => {
    race.horses.forEach(h => {
      const pVal = document.querySelector(`[data-pop-no="${h.no}"]`).value;
      const oVal = document.querySelector(`[data-odds-no="${h.no}"]`).value;
      h.popularity = pVal ? Math.max(1, Math.round(Number(pVal))) : null;
      h.winOdds = oVal ? Math.max(1.0, Number(Number(oVal).toFixed(1))) : null;
    });
    saveState();
    closeModal();
    showToast("人気・オッズを反映しました");
    renderApp();
  };
}

function copyTicketText(race, tk) {
  const text = [
    `【${race.raceDateShort} ${race.course}${race.raceNo} ${race.name}】`,
    tk.isSkip ? "判定：見送り（想定配当15倍以下）" : "判定：買い（三連複1-3-7 15点）",
    `1列目(◎)：${tk.axisEntry.horse.no} ${tk.axisEntry.horse.name}(${tk.axisEntry.horse.popularity}人気/${tk.axisEntry.totalScore.toFixed(1)}点)`,
    `2列目：${tk.col2Entries.map(e => `${e.horse.no}`).join(",")}`,
    `3列目：${tk.col3AllEntries.map(e => `${e.horse.no}`).join(",")}`,
    `想定配当：${tk.minOdds.toFixed(1)}〜${tk.maxOdds.toFixed(0)}倍`
  ].join("\n");

  if (navigator.clipboard && window.isSecureContext) {
    navigator.clipboard.writeText(text)
      .then(() => showToast("買い目テキストをコピーしました"))
      .catch(() => legacyCopy(text));
    return;
  }
  legacyCopy(text);
}

function legacyCopy(text) {
  const ta = document.createElement("textarea");
  ta.value = text;
  ta.style.position = "fixed";
  ta.style.opacity = "0";
  document.body.appendChild(ta);
  ta.select();
  try {
    document.execCommand("copy");
    showToast("買い目テキストをコピーしました");
  } catch (e) {
    showToast("コピーに失敗しました");
  } finally {
    document.body.removeChild(ta);
  }
}

function openEditRaceTheoryModal(race) {
  openModal("定性理論メモの編集", `
    <textarea id="input-race-theory" rows="5" class="w-full rounded-xl border border-slate-300 p-2.5 text-xs text-slate-800 focus:outline-none focus:border-emerald-600">${escapeHtml(race.qualitativeTheory)}</textarea>
    <button id="btn-save-race-theory" type="button" class="w-full mt-3 py-2.5 rounded-xl bg-emerald-600 text-white font-extrabold text-xs">保存する</button>
  `);
  document.getElementById("btn-save-race-theory").onclick = () => {
    race.qualitativeTheory = document.getElementById("input-race-theory").value.trim() || "メモ未入力";
    saveState();
    closeModal();
    showToast("定性理論メモを更新しました");
    renderApp();
  };
}

function openEditHorseMemoModal(horse) {
  const curReview = (horse.shortReview || "").trim() || (horse.horseTheory || "");
  openModal(`${horse.no}番 ${horse.name} の短評・コメント編集`, `
    <label class="block text-[10px] font-bold text-slate-500 mb-1">短評・買い目選定理由（順位表に表示）</label>
    <textarea id="input-h-review" rows="3" class="w-full rounded-xl border border-slate-300 p-2 text-xs mb-2.5">${escapeHtml(curReview)}</textarea>
    <label class="block text-[10px] font-bold text-slate-500 mb-1">調教師・騎手コメント（採点外）</label>
    <textarea id="input-h-comment" rows="2" class="w-full rounded-xl border border-slate-300 p-2 text-xs">${escapeHtml(horse.comment)}</textarea>
    <button id="btn-save-h-memo" type="button" class="w-full mt-3 py-2.5 rounded-xl bg-emerald-600 text-white font-extrabold text-xs">保存する</button>
  `);
  document.getElementById("btn-save-h-memo").onclick = () => {
    const rev = document.getElementById("input-h-review").value.trim();
    horse.shortReview = rev;
    horse.horseTheory = rev || "メモ未入力";
    horse.comment = document.getElementById("input-h-comment").value.trim() || "確認できない";
    saveState();
    closeModal();
    showToast("短評・コメントを保存しました");
    renderApp();
  };
}

function openCustomizeTicketModal(race, tk) {
  const axisOptions = tk.ranked.filter(e => e.horse.popularity != null && e.horse.popularity >= 4);
  let selAxis = tk.axisEntry.horse.no;
  let selCol2 = tk.col2Entries.map(e => e.horse.no);
  let selCol3 = tk.col3ExtraEntries.map(e => e.horse.no);

  function drawCustomForm() {
    const others = tk.ranked.filter(e => e.horse.no !== selAxis);
    openModal("1-3-7 買い目微調整", `
      <div class="space-y-3">
        <div>
          <div class="text-[10px] font-extrabold text-emerald-800 mb-1">1列目 ◎軸（4番人気以下から1頭）</div>
          <select id="sel-axis" class="w-full rounded-xl border border-slate-300 p-2 text-xs font-bold">
            ${axisOptions.map(e => `<option value="${e.horse.no}" ${e.horse.no === selAxis ? "selected" : ""}>${e.horse.no}番 ${escapeHtml(e.horse.name)}（${e.horse.popularity}人気 / ${e.totalScore.toFixed(1)}点）</option>`).join("")}
          </select>
        </div>
        <div>
          <div class="text-[10px] font-extrabold text-slate-700 mb-1">2列目（3頭選択中：${selCol2.length}/3）</div>
          <div class="grid grid-cols-3 gap-1">
            ${others.map(e => {
              const on = selCol2.includes(e.horse.no);
              return `<button data-c2="${e.horse.no}" type="button" class="py-1.5 px-1 rounded-lg text-[10px] font-bold border truncate ${on ? "bg-slate-900 text-white border-slate-900" : "bg-white text-slate-700 border-slate-200"}">${e.horse.no}番(${e.horse.popularity ?? "-"}人)</button>`;
            }).join("")}
          </div>
        </div>
        <div>
          <div class="text-[10px] font-extrabold text-slate-700 mb-1">3列目追加（4頭選択中：${selCol3.length}/4）</div>
          <div class="grid grid-cols-3 gap-1">
            ${others.filter(e => !selCol2.includes(e.horse.no)).map(e => {
              const on = selCol3.includes(e.horse.no);
              return `<button data-c3="${e.horse.no}" type="button" class="py-1.5 px-1 rounded-lg text-[10px] font-bold border truncate ${on ? "bg-emerald-600 text-white border-emerald-600" : "bg-white text-slate-700 border-slate-200"}">${e.horse.no}番(${e.horse.popularity ?? "-"}人)</button>`;
            }).join("")}
          </div>
        </div>
        <div class="grid grid-cols-2 gap-2 pt-1">
          <button id="btn-reset-auto-tk" type="button" class="py-2 rounded-xl bg-slate-100 text-slate-700 text-xs font-bold">自動選定に戻す</button>
          <button id="btn-apply-custom-tk" type="button" class="py-2 rounded-xl bg-emerald-600 text-white text-xs font-extrabold">反映する</button>
        </div>
      </div>
    `);

    document.getElementById("sel-axis").onchange = (e) => {
      selAxis = Number(e.target.value);
      selCol2 = selCol2.filter(n => n !== selAxis);
      selCol3 = selCol3.filter(n => n !== selAxis);
      drawCustomForm();
    };
    document.querySelectorAll("[data-c2]").forEach(btn => {
      btn.onclick = () => {
        const no = Number(btn.getAttribute("data-c2"));
        if (selCol2.includes(no)) selCol2 = selCol2.filter(x => x !== no);
        else if (selCol2.length < 3) {
          selCol2.push(no);
          selCol3 = selCol3.filter(x => x !== no);
        }
        drawCustomForm();
      };
    });
    document.querySelectorAll("[data-c3]").forEach(btn => {
      btn.onclick = () => {
        const no = Number(btn.getAttribute("data-c3"));
        if (selCol3.includes(no)) selCol3 = selCol3.filter(x => x !== no);
        else if (selCol3.length < 4) selCol3.push(no);
        drawCustomForm();
      };
    });
    document.getElementById("btn-reset-auto-tk").onclick = () => {
      race.customTicket = null;
      saveState();
      closeModal();
      showToast("理論の自動選定に戻しました");
      renderApp();
    };
    document.getElementById("btn-apply-custom-tk").onclick = () => {
      if (selCol2.length !== 3 || selCol3.length !== 4) {
        showToast("2列目は3頭、3列目追加は4頭選んでください");
        return;
      }
      race.customTicket = { axisNo: selAxis, col2Nos: selCol2, col3ExtraNos: selCol3 };
      saveState();
      closeModal();
      showToast("買い目を更新しました");
      renderApp();
    };
  }

  drawCustomForm();
}

function openEditResultModal(race) {
  const res = race.result || { top3: [1, 2, 3], trioPayout: 3000, reviewNote: "" };
  openModal(`${race.course}${race.raceNo} 結果の記録`, `
    <div class="space-y-2.5">
      <div class="grid grid-cols-3 gap-2">
        ${[0, 1, 2].map(i => `
          <div>
            <label class="block text-[10px] font-bold text-slate-500 mb-1">${i + 1}着馬番</label>
            <select id="res-pos-${i}" class="w-full rounded-lg border border-slate-300 p-1.5 text-xs font-bold">
              ${race.horses.map(h => `<option value="${h.no}" ${res.top3[i] === h.no ? "selected" : ""}>${h.no} ${escapeHtml(h.name)}</option>`).join("")}
            </select>
          </div>
        `).join("")}
      </div>
      <div>
        <label class="block text-[10px] font-bold text-slate-500 mb-1">三連複払戻（100円あたり・円）</label>
        <input id="res-payout" type="number" min="100" step="10" value="${res.trioPayout}" class="w-full rounded-lg border border-slate-300 p-2 text-xs font-bold" />
      </div>
      <div>
        <label class="block text-[10px] font-bold text-slate-500 mb-1">振り返りメモ</label>
        <textarea id="res-note" rows="3" class="w-full rounded-lg border border-slate-300 p-2 text-xs">${escapeHtml(res.reviewNote)}</textarea>
      </div>
      <button id="btn-save-result" type="button" class="w-full py-2.5 rounded-xl bg-slate-900 text-white font-extrabold text-xs">結果を保存</button>
    </div>
  `);
  document.getElementById("btn-save-result").onclick = () => {
    const t0 = Number(document.getElementById("res-pos-0").value);
    const t1 = Number(document.getElementById("res-pos-1").value);
    const t2 = Number(document.getElementById("res-pos-2").value);
    if (new Set([t0, t1, t2]).size < 3) {
      showToast("1〜3着は別の馬番を選んでください");
      return;
    }
    race.result = {
      top3: [t0, t1, t2],
      trioPayout: Math.max(100, Number(document.getElementById("res-payout").value) || 1000),
      reviewNote: document.getElementById("res-note").value.trim() || "結果記録済み"
    };
    saveState();
    closeModal();
    showToast("レース結果を保存しました");
    renderApp();
  };
}

function openQuickRacePickerModal() {
  const isFinishedMode = appState.activeTab === "finished";
  const pool = isFinishedMode ? getFinishedRaces() : getActiveRaces();
  const cur = getCurrentRace();
  if (pool.length === 0) {
    showToast(isFinishedMode ? "終わったレースがありません" : "予想済みレースがありません");
    return;
  }
  openModal(isFinishedMode ? "終了済みレース切替" : "予想済みレース切替", `
    <div class="space-y-1.5">
      ${pool.map(r => {
        const active = cur && r.id === cur.id;
        return `
          <div class="rounded-xl p-2 border flex items-center justify-between gap-2 ${active ? "bg-emerald-50 border-emerald-600" : "bg-white border-slate-200"}">
            <button data-jump-race="${r.id}" type="button" class="flex-1 min-w-0 text-left">
              <div class="flex items-center gap-1.5">
                <span class="text-[10px] font-black px-1.5 py-0.5 rounded bg-slate-900 text-white shrink-0">${r.raceDateShort} ${r.course}${r.raceNo}</span>
                <span class="text-xs font-extrabold text-slate-900 truncate">${escapeHtml(r.name)}</span>
              </div>
              <div class="text-[10px] text-slate-500 mt-0.5">
                ${r.surface}${r.distance}m・${r.horses.length}頭・${r.isFinished ? "終了" : r.isFinalized ? "確定済" : "🔒採点中"}
              </div>
            </button>
            <button data-del-race="${r.id}" type="button" class="px-2 py-1.5 rounded-lg bg-rose-50 text-rose-700 text-[10px] font-bold shrink-0 active:bg-rose-100">削除</button>
          </div>
        `;
      }).join("")}
    </div>
  `);
  document.querySelectorAll("[data-jump-race]").forEach(btn => {
    btn.onclick = () => {
      const id = btn.getAttribute("data-jump-race");
      const r = appState.races.find(x => x.id === id);
      if (!r) return;
      if (isFinishedMode) {
        appState.selectedFinishedId = r.id;
      } else {
        appState.selectedRaceId = r.id;
        appState.picker = { date: r.raceDate, course: r.course, raceNum: r.raceNum };
        appState.predictTarget = "summary";
        appState.pages.predict = 0;
        appState.pages.ticket = 0;
      }
      closeModal();
      renderApp();
      showToast(`${r.raceDateShort} ${r.course}${r.raceNo} を表示しました`);
    };
  });
  document.querySelectorAll("[data-del-race]").forEach(btn => {
    btn.onclick = () => {
      const id = btn.getAttribute("data-del-race");
      closeModal();
      deleteRace(id);
    };
  });
}

function openSettingsModal(notice) {
  openModal("設定（APIキー・バックアップ）", `
    <div class="space-y-3">
      ${notice ? `<div class="bg-amber-50 border border-amber-200 rounded-xl p-2 text-[11px] font-bold text-amber-900">${escapeHtml(notice)}</div>` : ""}
      <div>
        <label class="block text-[10px] font-bold text-slate-500 mb-1">Gemini APIキー（Google AI Studioで発行）</label>
        <input id="set-api-key" type="password" autocomplete="off" value="${escapeHtml(settings.apiKey)}" placeholder="AIza..." class="w-full rounded-lg border border-slate-300 p-2 text-xs font-bold" />
        <p class="text-[9px] text-slate-500 mt-1">この端末のブラウザ内にのみ保存。共有端末では使わないでください。</p>
      </div>
      <div>
        <label class="block text-[10px] font-bold text-slate-500 mb-1">モデル名</label>
        <input id="set-model" type="text" autocomplete="off" value="${escapeHtml(settings.model)}" class="w-full rounded-lg border border-slate-300 p-2 text-xs font-bold" />
        <p class="text-[9px] text-slate-500 mt-1">既定：${DEFAULT_MODEL}（Google検索グラウンディング対応モデルを指定）</p>
      </div>
      <button id="btn-save-settings" type="button" class="w-full py-2.5 rounded-xl bg-emerald-600 text-white text-xs font-extrabold">設定を保存</button>
      <div class="border-t border-slate-100 pt-3">
        <div class="text-[10px] font-bold text-slate-500 mb-1.5">予想データのバックアップ（機種変更・データ消失対策）</div>
        <div class="grid grid-cols-2 gap-2">
          <button id="btn-export-data" type="button" class="py-2 rounded-xl bg-slate-900 text-white text-[11px] font-bold">書き出し（JSON）</button>
          <label class="py-2 rounded-xl bg-slate-100 text-slate-800 text-[11px] font-bold text-center cursor-pointer">
            読み込み
            <input id="input-import-data" type="file" accept="application/json,.json" class="hidden" />
          </label>
        </div>
      </div>
    </div>
  `);
  document.getElementById("btn-save-settings").onclick = () => {
    settings.apiKey = document.getElementById("set-api-key").value.trim();
    settings.model = document.getElementById("set-model").value.trim() || DEFAULT_MODEL;
    saveSettings();
    closeModal();
    showToast(settings.apiKey ? "設定を保存しました" : "APIキーが空です");
  };
  document.getElementById("btn-export-data").onclick = exportData;
  document.getElementById("input-import-data").onchange = (e) => {
    const file = e.target.files && e.target.files[0];
    if (file) importData(file);
  };
}

function exportData() {
  const json = JSON.stringify({ app: "jra-theory-100pt", version: 1, exportedAt: new Date().toISOString(), races: appState.races }, null, 2);
  const blob = new Blob([json], { type: "application/json" });
  const fileName = `jra100_backup_${formatIsoDate(new Date())}.json`;
  const file = typeof File === "function" ? new File([blob], fileName, { type: "application/json" }) : null;
  // iPhoneのホーム画面アプリでは共有シート経由が確実
  if (file && navigator.canShare && navigator.canShare({ files: [file] })) {
    navigator.share({ files: [file], title: fileName }).catch(() => {});
    return;
  }
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url; a.download = fileName;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1500);
  showToast("バックアップを書き出しました");
}

function importData(file) {
  const reader = new FileReader();
  reader.onload = () => {
    try {
      const parsed = JSON.parse(String(reader.result || ""));
      const list = Array.isArray(parsed) ? parsed : parsed && parsed.races;
      if (!Array.isArray(list)) throw new Error("races配列がありません");
      const valid = list.filter(r => r && typeof r.id === "string" && Array.isArray(r.horses));
      let added = 0;
      valid.forEach(r => {
        const idx = appState.races.findIndex(x => x.id === r.id);
        if (idx >= 0) appState.races[idx] = r; else { appState.races.push(r); added++; }
      });
      const actives = getActiveRaces();
      if (!appState.selectedRaceId && actives.length) appState.selectedRaceId = actives[0].id;
      const fins = getFinishedRaces();
      if (!appState.selectedFinishedId && fins.length) appState.selectedFinishedId = fins[0].id;
      saveState();
      closeModal();
      renderApp();
      showToast(`${valid.length}件読み込み（新規${added}件）`);
    } catch (err) {
      showToast("読み込み失敗：" + err.message);
    }
  };
  reader.readAsText(file);
}

function openTheoryModal() {
  openModal("実装している競馬理論ルール", `
    <div class="space-y-2.5 text-[11px] leading-relaxed">
      <div class="bg-slate-50 rounded-xl p-2.5 border border-slate-200">
        <div class="font-extrabold text-slate-900 mb-1">1. 指定レースの検索・予想生成</div>
        <p>「レース」タブで<strong>日付・開催地（JRA全10場）・レース番号（1R〜12R）</strong>を指定して「予想を出す」を押すと、そのレースの出馬表を検索し、下記ルールで独立100点評価を作成します。</p>
      </div>
      <div class="bg-slate-50 rounded-xl p-2.5 border border-slate-200">
        <div class="font-extrabold text-slate-900 mb-1">2. 独立100点評価と比例配分</div>
        <p>A近走能力(30) / Bコース距離(15) / C馬場傾向(20) / D展開脚質(15) / E状態・枠・斤量(9) の計89点を、除外3要素（騎手・調教師成績統計／馬体重／調教評価＝計11点相当）の分だけ全19項目へ<strong>×100/89で比例配分</strong>し100点満点にします。</p>
      </div>
      <div class="bg-slate-50 rounded-xl p-2.5 border border-slate-200">
        <div class="font-extrabold text-slate-900 mb-1">3. ブラインド採点＆欠損扱い</div>
        <p>人気・オッズを見る前に採点を確定します。データが無い項目は推測で埋めず「確認できない」と明示します。調教師・騎手コメントと展開・条件替わりの定性理論は採点外で考慮します。</p>
      </div>
      <div class="bg-slate-50 rounded-xl p-2.5 border border-slate-200">
        <div class="font-extrabold text-slate-900 mb-1">4. 三連複1-3-7（15点）と見送り</div>
        <p>◎軸は4番人気以下の評価上位。2列目は1〜3番人気から2頭＋もう1頭、3列目は追加4頭（計7頭＝15点）。想定配当が<strong>15倍以下</strong>で取りガミになりそうなら「見送り」を表示します。</p>
      </div>
      <button id="btn-clear-all-races" type="button" class="w-full py-2.5 rounded-xl bg-rose-50 text-rose-700 border border-rose-200 font-extrabold text-xs">
        保存した予想データをすべて消去
      </button>
    </div>
  `);
  document.getElementById("btn-clear-all-races").onclick = () => {
    openModal("すべて消去しますか？", `
      <p class="text-xs text-slate-700 leading-relaxed">保存した予想・結果（${appState.races.length}件）をすべて消去します。<strong>元に戻せません。</strong>必要なら先に⚙️設定からバックアップを書き出してください。</p>
      <div class="grid grid-cols-2 gap-2 mt-4">
        <button id="btn-cancel-clear" type="button" class="py-2.5 rounded-xl bg-slate-100 text-slate-700 font-bold text-xs">やめる</button>
        <button id="btn-ok-clear" type="button" class="py-2.5 rounded-xl bg-rose-600 text-white font-extrabold text-xs">消去する</button>
      </div>
    `);
    document.getElementById("btn-cancel-clear").onclick = closeModal;
    document.getElementById("btn-ok-clear").onclick = clearAllRaces;
  };
}

function clearAllRaces() {
  {
    appState.races = [];
    appState.selectedRaceId = null;
    appState.selectedFinishedId = null;
    appState.pages = { races: 0, predict: 0, ticket: 0, finished: 0 };
    appState.predictTarget = "summary";
    saveState();
    closeModal();
    showToast("保存データをすべて消去しました");
    renderApp();
  };
}

// ========================================================================
// 14. メイン描画＆イベント初期化（左右スワイプページ送り対応）
// ========================================================================
function renderApp() {
  try {
    renderChrome();
    const stage = document.getElementById("stage-container");
    if (appState.activeTab === "races") renderRacesTab(stage);
    else if (appState.activeTab === "predict") renderPredictTab(stage);
    else if (appState.activeTab === "ticket") renderTicketTab(stage);
    else if (appState.activeTab === "finished") renderFinishedTab(stage);
  } catch (err) {
    console.error("描画エラー:", err);
    const stage = document.getElementById("stage-container");
    if (stage) {
      stage.innerHTML = `<div class="bg-rose-50 text-rose-800 p-4 rounded-xl text-xs">画面の描画中にエラーが発生しました：${escapeHtml(err.message)}</div>`;
    }
  }
}

function initEvents() {
  document.getElementById("btn-prev-page").onclick = () => stepPage(-1);
  document.getElementById("btn-next-page").onclick = () => stepPage(1);
  document.getElementById("btn-open-theory").onclick = openTheoryModal;
  document.getElementById("btn-open-settings").onclick = () => openSettingsModal();
  document.getElementById("btn-quick-race-picker").onclick = openQuickRacePickerModal;
  document.getElementById("btn-close-modal").onclick = closeModal;
  document.getElementById("app-modal").onclick = (e) => {
    if (e.target.id === "app-modal") closeModal();
  };
  document.getElementById("btn-cancel-loading").onclick = () => {
    if (activeAbortController) activeAbortController.abort();
  };

  document.querySelectorAll(".tab-btn").forEach(btn => {
    btn.onclick = () => switchTab(btn.getAttribute("data-tab"));
  });

  // 左右スワイプによるページ送り（スライダー・日付入力操作中は除外）
  let touchStartX = 0;
  let touchStartY = 0;
  let ignoreSwipe = false;
  const stage = document.getElementById("stage-container");

  stage.addEventListener("touchstart", (e) => {
    if (e.target && (e.target.tagName === "INPUT" || e.target.tagName === "SELECT")) {
      ignoreSwipe = true;
      return;
    }
    ignoreSwipe = false;
    touchStartX = e.changedTouches[0].clientX;
    touchStartY = e.changedTouches[0].clientY;
  }, { passive: true });

  stage.addEventListener("touchend", (e) => {
    if (ignoreSwipe) return;
    const dx = e.changedTouches[0].clientX - touchStartX;
    const dy = e.changedTouches[0].clientY - touchStartY;
    if (Math.abs(dx) > 55 && Math.abs(dx) > Math.abs(dy) * 1.4) {
      stepPage(dx < 0 ? 1 : -1);
    }
  }, { passive: true });
}

function bootApp() {
  loadSettings();
  loadState();
  initEvents();
  renderApp();
  if (!settings.apiKey && (navigator.standalone || matchMedia("(display-mode: standalone)").matches)) {
    openSettingsModal("新しいレースの予想を取得するには、このアプリで Gemini APIキーを設定してください。");
  }
  registerPwaUpdates();
}

if (document.readyState === "loading") {
  window.addEventListener("DOMContentLoaded", bootApp);
} else {
  bootApp();
}
