// ==========================================
// 1. 地圖初始化（啟用 Canvas 渲染大幅提升流暢度）
// ==========================================
const map = L.map("map", {
  preferCanvas: true, // 關鍵效能優化：所有多邊形、線段、圓點改由 HTML5 Canvas 繪製
  zoomSnap: 0.5
}).setView([25.0375, 121.555], 14);

const canvasRenderer = L.canvas({ padding: 0.5 });

// 載入內政部國土測繪中心（NLSC）臺灣通用電子地圖
L.tileLayer("https://wmts.nlsc.gov.tw/wmts/EMAP/default/GoogleMapsCompatible/{z}/{y}/{x}", {
  attribution: "&copy; 內政部國土測繪中心",
  maxZoom: 19,
  updateWhenIdle: true, // 拖曳結束後再載入新圖磚，減少卡頓
  keepBuffer: 2
}).addTo(map);

// ==========================================
// 2. 資料與圖層容器
// ==========================================
let smokingRawData = null;
let noSmokePointRawData = null;
let noSmokePolyRawData = null;
let noSmokeLineRawData = null;
let youbikeRawData = null;
let youbikeLastFetchTime = 0;

// 交通模式（"walking" 或 "youbike"）、樣態篩選與最近一次定位座標
let currentTravelMode = "walking";
let currentStyleFilter = "ALL"; // "ALL" | "open" | "negative" | "other"
let lastUserLocation = null;

// ==========================================
// 擁擠度即時回報設定（方案 C：時段預估 + 群眾回報）
// 若要開啟跨裝置多人同步，可於 Firebase 建立免費 Realtime Database，
// 並將網址貼於下方（例如 "https://你的專案-default-rtdb.asia-southeast1.firebasedatabase.app"）
// 留空則預設使用「時段預估 + 本次瀏覽即時回報」
// ==========================================
const CROWD_CLOUD_DB_URL = "";
const CROWD_REPORT_TTL_MS = 60 * 60 * 1000; // 即時回報有效時間：60 分鐘
let crowdReportsMap = {}; // { [areaId]: { level: "low"|"medium"|"high", timestamp: number } }

const smokingLayerGroup = L.layerGroup().addTo(map);
const noSmokePolyLayerGroup = L.layerGroup().addTo(map);
const noSmokeLineLayerGroup = L.layerGroup().addTo(map);
const navOverlayGroup = L.layerGroup().addTo(map); // 存放導航路線與借還車高亮標記

// YouBike 2.0 站點聚合圖層（預設先不勾選顯示，需要時可於側邊欄開啟，保持畫面清爽流暢）
const youbikeClusterGroup = L.markerClusterGroup({
  chunkedLoading: true,
  chunkInterval: 100,
  chunkDelay: 25,
  removeOutsideVisibleBounds: true,
  animate: false,
  maxClusterRadius: 60,
  disableClusteringAtZoom: 17
});

// 禁菸點位聚合設定（關閉耗效能動畫、自動移除畫面外節點）
const noSmokeClusterGroup = L.markerClusterGroup({
  chunkedLoading: true,
  chunkInterval: 100,
  chunkDelay: 25,
  removeOutsideVisibleBounds: true,
  animate: false, // 關閉展開動畫，大幅提升手機與電腦流暢度
  maxClusterRadius: 65,
  disableClusteringAtZoom: 18
}).addTo(map);

let userMarker = null;
let userAccuracyCircle = null;
let routeLayer = null;
let targetHighlightMarker = null;

// 共用輕量圖標（避免迴圈重複建立）
const redPointIcon = L.divIcon({
  className: "custom-red-dot",
  html: `<div style="background:#dc3545;width:10px;height:10px;border-radius:50%;border:1.5px solid #fff;"></div>`,
  iconSize: [10, 10],
  iconAnchor: [5, 5]
});

const youbikeIcon = L.divIcon({
  className: "custom-yb-dot",
  html: `<div style="background:#f59f00;width:12px;height:12px;border-radius:50%;border:2px solid #fff;box-shadow:0 0 3px rgba(0,0,0,0.4);"></div>`,
  iconSize: [12, 12],
  iconAnchor: [6, 6]
});

// ==========================================
// 3. 輔助函式
// ==========================================
function cleanValue(val) {
  if (val === null || val === undefined) return "";
  const str = String(val).trim();
  return str.toUpperCase() === "NULL" ? "" : str;
}

function formatDistance(meters) {
  if (meters >= 1000) {
    return `${(meters / 1000).toFixed(2)} 公里`;
  }
  return `${Math.round(meters)} 公尺`;
}

// 依據「樣態」欄位分類（開放式 / 負壓式 / 其他）
function classifySmokingStyle(styleText) {
  const s = cleanValue(styleText);
  if (s.includes("負壓")) return "negative";
  if (s.includes("開放")) return "open";
  return "other";
}

function getStyleFilterLabel(filterKey) {
  const labels = {
    ALL: "",
    open: "開放式",
    negative: "負壓式",
    other: "其他樣態"
  };
  return labels[filterKey] || "";
}

// 為每個指定吸菸區產生唯一鍵值（用於綁定即時回報）
function getSmokingAreaId(p, lat, lng) {
  const place = cleanValue(p["地點"]) || "spot";
  const safeKey = `${place}_${Number(lat).toFixed(5)}_${Number(lng).toFixed(5)}`;
  return safeKey.replace(/[.#$\[\]\/\s]/g, "_");
}

const CROWD_LEVEL_META = {
  low: { label: "🟢 空曠", color: "#146c43", bg: "#d1e7dd", border: "#a3cfbb" },
  medium: { label: "🟡 適中", color: "#997404", bg: "#fff3cd", border: "#ffe69c" },
  high: { label: "🔴 擁擠", color: "#b02a37", bg: "#f8d7da", border: "#f1aeb5" }
};

// 方案 C（底層）：依目前時段與地點特性推估擁擠度
function estimateCrowdLevel(p) {
  const now = new Date();
  const day = now.getDay(); // 0 = 週日, 6 = 週六
  const hour = now.getHours() + now.getMinutes() / 60;
  const isWeekend = day === 0 || day === 6;

  const text = `${cleanValue(p["地點"])} ${cleanValue(p["地址"])} ${cleanValue(p["管理單位"])}`;
  const isHub = /(車站|轉運站|捷運|101|世貿|百貨|大巨蛋|信義|西門|市政|大樓|園區|中心|醫院)/.test(text);
  const isPark = /(公園|綠地|河濱|步道|體育)/.test(text);

  let level = "low";
  if (hour >= 22 || hour < 7) {
    level = "low";
  } else if (!isWeekend) {
    // 平日：午休與下班為商辦／交通樞紐尖峰
    if ((hour >= 11.75 && hour <= 13.5) || (hour >= 17.5 && hour <= 19.25)) {
      level = isHub ? "high" : "medium";
    } else if ((hour >= 8 && hour <= 9.5) || (hour >= 14 && hour <= 17)) {
      level = isHub ? "medium" : "low";
    } else {
      level = "low";
    }
  } else {
    // 假日：午後至傍晚為商圈、車站與公園人潮較多時段
    if (hour >= 13 && hour <= 20) {
      level = isHub || isPark ? "high" : "medium";
    } else if (hour >= 10 && hour < 13) {
      level = isHub ? "medium" : "low";
    } else {
      level = "low";
    }
  }

  return {
    level,
    ...CROWD_LEVEL_META[level],
    sourceText: "時段預估"
  };
}

// 方案 C（整合）：優先採用 60 分鐘內的即時回報，否則回退為時段預估
function getCrowdStatus(p, lat, lng) {
  const areaId = getSmokingAreaId(p, lat, lng);
  const report = crowdReportsMap[areaId];
  const now = Date.now();

  if (report && CROWD_LEVEL_META[report.level] && now - report.timestamp <= CROWD_REPORT_TTL_MS) {
    const minsAgo = Math.max(0, Math.floor((now - report.timestamp) / 60000));
    const timeLabel = minsAgo === 0 ? "剛剛" : `${minsAgo} 分鐘前`;
    return {
      level: report.level,
      ...CROWD_LEVEL_META[report.level],
      sourceText: `即時回報・${timeLabel}`
    };
  }

  return estimateCrowdLevel(p);
}

// 若有設定雲端資料庫網址，啟動時同步最新即時回報
async function fetchCloudCrowdReports() {
  if (!CROWD_CLOUD_DB_URL) return;
  try {
    const baseUrl = CROWD_CLOUD_DB_URL.replace(/\/+$/, "");
    const res = await fetch(`${baseUrl}/crowd_reports.json`, { cache: "no-store" });
    if (!res.ok) return;
    const data = await res.json();
    if (data && typeof data === "object") {
      crowdReportsMap = { ...crowdReportsMap, ...data };
    }
  } catch (err) {
    console.warn("雲端擁擠度資料載入失敗，改以時段預估顯示：", err);
  }
}

// 處理使用者於彈出視窗點擊即時回報按鈕
window.submitSmokingCrowdReport = async function (areaId, level) {
  if (!CROWD_LEVEL_META[level]) return;
  const record = { level, timestamp: Date.now() };
  crowdReportsMap[areaId] = record;

  // 即時更新目前開啟的 Popup 狀態顯示
  const badgeEl = document.getElementById(`crowd-badge-${areaId}`);
  const feedbackEl = document.getElementById(`crowd-feedback-${areaId}`);
  const meta = CROWD_LEVEL_META[level];
  if (badgeEl) {
    badgeEl.style.color = meta.color;
    badgeEl.style.backgroundColor = meta.bg;
    badgeEl.style.borderColor = meta.border;
    badgeEl.innerHTML = `<strong>${meta.label}</strong>（即時回報・剛剛）`;
  }
  if (feedbackEl) {
    feedbackEl.textContent = "✅ 已更新最新人潮狀態，感謝回報！";
  }

  // 若有設定雲端資料庫網址，同步寫入雲端
  if (CROWD_CLOUD_DB_URL) {
    try {
      const baseUrl = CROWD_CLOUD_DB_URL.replace(/\/+$/, "");
      await fetch(`${baseUrl}/crowd_reports/${encodeURIComponent(areaId)}.json`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(record)
      });
    } catch (err) {
      console.warn("雲端寫入回報失敗（已保留於本次瀏覽）：", err);
    }
  }
};

// 延遲生成彈出視窗內容（點擊時才組合 HTML，避免載入時卡頓）
function buildSmokingPopup(p, lat, lng) {
  const district = cleanValue(p["行政區"]);
  const place = cleanValue(p["地點"]) || "指定吸菸區";
  const address = cleanValue(p["地址"]);
  const relPos = cleanValue(p["相對位置"]);
  const styleType = cleanValue(p["樣態"]);
  const openTime = cleanValue(p["開放時間"]);
  const photoUrl = cleanValue(p["照片連結"]);
  const org = cleanValue(p["管理單位"]);
  const phone = cleanValue(p["管理單位電話"]);
  const note = cleanValue(p["備註"]);

  const areaId = getSmokingAreaId(p, lat, lng);
  const crowd = getCrowdStatus(p, lat, lng);
  const gmapUrl = `https://www.google.com/maps/dir/?api=1&destination=${lat},${lng}&travelmode=walking`;

  let html = `<div style="font-size:13px;line-height:1.5;max-width:260px;">`;
  html += `<strong style="color:#198754;font-size:14px;">[指定吸菸區] ${place}</strong><br/>`;
  html += `
    <div id="crowd-badge-${areaId}" style="margin:5px 0;padding:4px 8px;border-radius:6px;font-size:12px;color:${crowd.color};background:${crowd.bg};border:1px solid ${crowd.border};">
      <strong>${crowd.label}</strong>（${crowd.sourceText}）
    </div>
  `;
  if (district || address) html += `<b>地址：</b>${district}${address}<br/>`;
  if (relPos) html += `<b>相對位置：</b>${relPos}<br/>`;
  if (styleType) html += `<b>樣態：</b>${styleType}<br/>`;
  if (openTime) html += `<b>開放時間：</b>${openTime}<br/>`;
  if (org) html += `<b>管理單位：</b>${org}${phone ? ` (${phone})` : ""}<br/>`;
  if (photoUrl) {
    html += `<div style="margin-top:6px;"><a href="${photoUrl}" target="_blank" rel="noopener noreferrer" style="color:#0d6efd;text-decoration:underline;">📷 查看現場位置照片</a></div>`;
  }
  html += `
    <div style="margin-top:8px;padding-top:6px;border-top:1px dashed #dee2e6;">
      <div style="font-size:11px;color:#555;margin-bottom:4px;">📢 我在現場，回報目前人潮：</div>
      <div class="crowd-report-row">
        <button type="button" class="crowd-report-btn" onclick="window.submitSmokingCrowdReport('${areaId}', 'low')">🟢 空曠</button>
        <button type="button" class="crowd-report-btn" onclick="window.submitSmokingCrowdReport('${areaId}', 'medium')">🟡 適中</button>
        <button type="button" class="crowd-report-btn" onclick="window.submitSmokingCrowdReport('${areaId}', 'high')">🔴 擁擠</button>
      </div>
      <div id="crowd-feedback-${areaId}" style="font-size:11px;color:#198754;margin-top:3px;"></div>
    </div>
  `;
  html += `<div style="margin-top:8px;"><a href="${gmapUrl}" target="_blank" rel="noopener noreferrer" style="display:inline-block;padding:5px 10px;background:#0d6efd;color:#fff;border-radius:4px;text-decoration:none;font-weight:bold;font-size:12px;">🧭 導航至此吸菸區</a></div>`;
  if (note) {
    html += `<div style="margin-top:6px;color:#666;font-size:12px;">備註：${note}</div>`;
  }
  html += `</div>`;
  return html;
}

function buildNoSmokePopup(p, tagLabel) {
  const title = cleanValue(p["禁菸區範圍"]) || cleanValue(p["Name"]) || tagLabel;
  const category = cleanValue(p["類別"]) || "-";
  const desc = cleanValue(p["禁菸場所說明"]) || "-";
  const addr = cleanValue(p["地址"]) || "-";

  return `
    <div style="font-size:13px;line-height:1.5;max-width:250px;">
      <strong style="color:#dc3545;font-size:14px;">[${tagLabel}] ${title}</strong><br/>
      <b>類別：</b>${category}<br/>
      <b>說明：</b>${desc}<br/>
      <b>地址：</b>${addr}
    </div>
  `;
}

// YouBike 2.0 站點彈出視窗
function buildYouBikePopup(st, badgeText = "") {
  const name = cleanValue(st.sna).replace(/^YouBike2\.0_/, "");
  const rent = Number(st.available_rent_bikes ?? st.sbi ?? 0);
  const ret = Number(st.available_return_bikes ?? st.bemp ?? 0);
  const total = Number(st.quantity ?? st.tot ?? rent + ret);
  const rentColor = rent > 0 ? "#198754" : "#dc3545";
  const retColor = ret > 0 ? "#0d6efd" : "#dc3545";

  return `
    <div style="font-size:13px;line-height:1.5;max-width:250px;">
      ${badgeText ? `<div style="display:inline-block;padding:2px 6px;margin-bottom:4px;background:#f59f00;color:#fff;border-radius:4px;font-size:11px;font-weight:bold;">${badgeText}</div><br/>` : ""}
      <strong style="color:#d97706;font-size:14px;">🚲 ${name}</strong><br/>
      <b>可借車輛：</b><span style="color:${rentColor};font-weight:bold;">${rent} 台</span> ／ <b>可還空位：</b><span style="color:${retColor};font-weight:bold;">${ret} 格</span>（總計 ${total}）<br/>
      <b>地址：</b>${cleanValue(st.sarea)}${cleanValue(st.ar)}<br/>
      <span style="color:#666;font-size:11px;">更新時間：${cleanValue(st.mday)}</span>
    </div>
  `;
}

// 抓取臺北市政府 YouBike 2.0 即時資料（內建 60 秒快取避免重複請求）
const YOUBIKE_API_URL = "https://tcgbusfs.blob.core.windows.net/dotapp/youbike/v2/youbike_immediate.json";

async function fetchYouBikeData(forceRefresh = false) {
  const now = Date.now();
  if (!forceRefresh && youbikeRawData && now - youbikeLastFetchTime < 60000) {
    return youbikeRawData;
  }
  try {
    const res = await fetch(YOUBIKE_API_URL, { cache: "no-store" });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    if (Array.isArray(data)) {
      youbikeRawData = data.filter(
        (st) =>
          String(st.act) === "1" &&
          Number.isFinite(Number(st.latitude)) &&
          Number.isFinite(Number(st.longitude))
      );
      youbikeLastFetchTime = Date.now();
      renderYouBikeLayer(document.getElementById("district-filter")?.value || "ALL");
      return youbikeRawData;
    }
  } catch (err) {
    console.warn("YouBike 2.0 即時資料載入失敗：", err);
  }
  return youbikeRawData;
}

function renderYouBikeLayer(selectedDistrict) {
  youbikeClusterGroup.clearLayers();
  if (!youbikeRawData) return;

  const markers = [];
  for (const st of youbikeRawData) {
    if (selectedDistrict !== "ALL" && !cleanValue(st.sarea).includes(selectedDistrict)) {
      continue;
    }
    const lat = Number(st.latitude);
    const lng = Number(st.longitude);
    const m = L.marker([lat, lng], { icon: youbikeIcon });
    m.bindPopup(() => buildYouBikePopup(st));
    markers.push(m);
  }
  youbikeClusterGroup.addLayers(markers);
}

// 依條件尋找最近的可用 YouBike 站點（type: "rent" 有車可借 / "return" 有空位可還）
function findNearestYouBikeStation(lng, lat, type) {
  if (!youbikeRawData || youbikeRawData.length === 0) return null;
  const targetPt = turf.point([lng, lat]);
  let bestStation = null;
  let minDist = Infinity;

  for (const st of youbikeRawData) {
    const rent = Number(st.available_rent_bikes ?? st.sbi ?? 0);
    const ret = Number(st.available_return_bikes ?? st.bemp ?? 0);
    if (type === "rent" && rent <= 0) continue;
    if (type === "return" && ret <= 0) continue;

    const stLat = Number(st.latitude);
    const stLng = Number(st.longitude);
    const d = turf.distance(targetPt, turf.point([stLng, stLat]), { units: "meters" });
    if (d < minDist) {
      minDist = d;
      bestStation = { ...st, lat: stLat, lng: stLng, straightDist: d };
    }
  }
  return bestStation;
}

// ==========================================
// 4. 獨立載入四個 GeoJSON 檔案
// ==========================================
async function loadGeoJson(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url} (HTTP ${res.status})`);
  return res.json();
}

Promise.allSettled([
  loadGeoJson("data/smoking_areas.geojson"),
  loadGeoJson("data/no_smoking_points.geojson"),
  loadGeoJson("data/no_smoking_polygons.geojson"),
  loadGeoJson("data/no_smoking_lines.geojson")
]).then((results) => {
  const errors = [];

  if (results[0].status === "fulfilled") smokingRawData = results[0].value;
  else errors.push(results[0].reason.message);

  if (results[1].status === "fulfilled") noSmokePointRawData = results[1].value;
  else errors.push(results[1].reason.message);

  if (results[2].status === "fulfilled") noSmokePolyRawData = results[2].value;
  else errors.push(results[2].reason.message);

  if (results[3].status === "fulfilled") noSmokeLineRawData = results[3].value;
  else errors.push(results[3].reason.message);

  renderLayers("ALL");
  fetchYouBikeData(); // 背景預載臺北市 YouBike 2.0 即時資料
  fetchCloudCrowdReports(); // 若有設定雲端網址則預載最新即時回報

  if (errors.length > 0) {
    const statusBox = document.getElementById("status-box");
    statusBox.classList.remove("hidden");
    statusBox.classList.add("warning");
    statusBox.innerHTML = `⚠️ 以下資料載入失敗，請檢查 GitHub 路徑與檔名：<br/>${errors.join("<br/>")}`;
  }
});

// ==========================================
// 5. 依行政區渲染圖層（Canvas + 延遲 Popup）
// ==========================================
function renderLayers(selectedDistrict) {
  smokingLayerGroup.clearLayers();
  noSmokePolyLayerGroup.clearLayers();
  noSmokeLineLayerGroup.clearLayers();
  noSmokeClusterGroup.clearLayers();

  const filterByDistrict = (feature) => {
    if (!feature.geometry) return false;
    if (selectedDistrict === "ALL") return true;
    const props = feature.properties || {};
    const district = cleanValue(props["行政區"]);
    return district.includes(selectedDistrict);
  };

  // 1. 指定吸菸區（改用 Canvas circleMarker，極致流暢，並套用樣態篩選）
  if (smokingRawData) {
    L.geoJSON(smokingRawData, {
      filter: (feature) => {
        if (!filterByDistrict(feature)) return false;
        if (currentStyleFilter === "ALL") return true;
        const styleType = (feature.properties || {})["樣態"];
        return classifySmokingStyle(styleType) === currentStyleFilter;
      },
      pointToLayer: (feature, latlng) =>
        L.circleMarker(latlng, {
          renderer: canvasRenderer,
          radius: 7,
          fillColor: "#198754",
          color: "#ffffff",
          weight: 2,
          opacity: 1,
          fillOpacity: 0.95
        }),
      onEachFeature: (feature, layer) => {
        layer.bindPopup(() => {
          const latlng = layer.getLatLng();
          return buildSmokingPopup(feature.properties || {}, latlng.lat, latlng.lng);
        });
      }
    }).addTo(smokingLayerGroup);
  }

  // 2. 禁菸區（面狀範圍，Canvas + 簡化頂點渲染）
  if (noSmokePolyRawData) {
    L.geoJSON(noSmokePolyRawData, {
      filter: filterByDistrict,
      style: {
        renderer: canvasRenderer,
        color: "#dc3545",
        weight: 1.5,
        fillColor: "#dc3545",
        fillOpacity: 0.22,
        smoothFactor: 2.0
      },
      onEachFeature: (feature, layer) => {
        layer.bindPopup(() => buildNoSmokePopup(feature.properties || {}, "禁菸範圍"));
      }
    }).addTo(noSmokePolyLayerGroup);
  }

  // 3. 禁菸區（線段，Canvas + 簡化頂點渲染）
  if (noSmokeLineRawData) {
    L.geoJSON(noSmokeLineRawData, {
      filter: filterByDistrict,
      style: {
        renderer: canvasRenderer,
        color: "#dc3545",
        weight: 3.5,
        opacity: 0.85,
        smoothFactor: 2.0
      },
      onEachFeature: (feature, layer) => {
        layer.bindPopup(() => buildNoSmokePopup(feature.properties || {}, "禁菸路段"));
      }
    }).addTo(noSmokeLineLayerGroup);
  }

  // 4. 禁菸區（點位，批次加入聚合叢集）
  if (noSmokePointRawData && noSmokePointRawData.features) {
    const markers = [];
    for (const feature of noSmokePointRawData.features) {
      if (!filterByDistrict(feature)) continue;
      const geom = feature.geometry;
      if (geom.type === "Point" && Array.isArray(geom.coordinates)) {
        const [lng, lat] = geom.coordinates;
        if (typeof lat === "number" && typeof lng === "number") {
          const m = L.marker([lat, lng], { icon: redPointIcon });
          m.bindPopup(() => buildNoSmokePopup(feature.properties || {}, "禁菸場所"));
          markers.push(m);
        }
      }
    }
    noSmokeClusterGroup.addLayers(markers); // 使用 addLayers 批次載入，速度比逐筆 addLayer 快數倍
  }

  // 5. 同步依行政區篩選 YouBike 2.0 站點
  renderYouBikeLayer(selectedDistrict);
}

// ==========================================
// 6. 圖層開關與篩選事件
// ==========================================
document.getElementById("district-filter").addEventListener("change", (e) => {
  renderLayers(e.target.value);
});

document.getElementById("toggle-smoking").addEventListener("change", (e) => {
  e.target.checked ? map.addLayer(smokingLayerGroup) : map.removeLayer(smokingLayerGroup);
});

document.getElementById("toggle-nosmoke-poly").addEventListener("change", (e) => {
  e.target.checked ? map.addLayer(noSmokePolyLayerGroup) : map.removeLayer(noSmokePolyLayerGroup);
});

document.getElementById("toggle-nosmoke-line").addEventListener("change", (e) => {
  e.target.checked ? map.addLayer(noSmokeLineLayerGroup) : map.removeLayer(noSmokeLineLayerGroup);
