// ==========================================
// 1. 地圖初始化（Canvas 渲染＋底圖連線限流＋視窗動態載入）
// ==========================================
const map = L.map("map", {
  preferCanvas: true,
  zoomSnap: 0.5
}).setView([25.0375, 121.555], 14);

const canvasRenderer = L.canvas({ padding: 0.5 });

// 建立專屬高層級圖層，確保吸菸區永遠在禁菸面與線段之上
map.createPane("smokingPane");
map.getPane("smokingPane").style.zIndex = 650;

// 視窗緩衝區比例：每次渲染比目前螢幕範圍多出 30%
const VIEWPORT_PAD_RATIO = 0.3;
let loadedViewportBounds = null;
let lastRenderedZoom = map.getZoom();
let viewportUpdateTimer = null;

// 自訂「限流排隊圖磚圖層」：限制同時間最多只發送 4 條底圖請求，大幅降低網路衝擊
const ThrottledTileLayer = L.TileLayer.extend({
  initialize: function (url, options) {
    L.TileLayer.prototype.initialize.call(this, url, options);
    this._tileQueue = [];
    this._activeTiles = 0;
    this._maxConcurrent = (options && options.maxConcurrent) || 4;
  },

  createTile: function (coords, done) {
    const tile = document.createElement("img");

    L.DomEvent.on(tile, "load", L.Util.bind(this._tileOnLoad, this, done, tile));
    L.DomEvent.on(tile, "error", L.Util.bind(this._tileOnError, this, done, tile));

    if (this.options.crossOrigin || this.options.crossOrigin === "") {
      tile.crossOrigin = this.options.crossOrigin === true ? "" : this.options.crossOrigin;
    }

    tile.alt = "";
    tile.setAttribute("role", "presentation");

    const url = this.getTileUrl(coords);
    this._tileQueue.push({ tile, url });
    this._processQueue();
    return tile;
  },

  _processQueue: function () {
    while (this._activeTiles < this._maxConcurrent && this._tileQueue.length > 0) {
      const item = this._tileQueue.shift();
      // 若使用者已縮放或拖離該區域，直接跳過尚未下載的圖磚以節省流量
      if (!item.tile || item.tile._aborted) continue;

      this._activeTiles++;
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        this._activeTiles = Math.max(0, this._activeTiles - 1);
        this._processQueue();
      };

      item.tile._release = release;
      item.tile.addEventListener("load", release, { once: true });
      item.tile.addEventListener("error", release, { once: true });
      setTimeout(release, 8000); // 安全逾時保護，避免單張圖磚異常卡住佇列

      item.tile.src = item.url;
    }
  },

  _removeTile: function (key) {
    const tileObj = this._tiles[key];
    if (tileObj && tileObj.el) {
      tileObj.el._aborted = true;
      if (typeof tileObj.el._release === "function") {
        tileObj.el._release();
      }
    }
    L.TileLayer.prototype._removeTile.call(this, key);
  }
});

// 載入內政部國土測繪中心（NLSC）臺灣通用電子地圖（限流 + 不預載畫面外圖磚）
new ThrottledTileLayer(
  "https://wmts.nlsc.gov.tw/wmts/EMAP/default/GoogleMapsCompatible/{z}/{y}/{x}",
  {
    attribution: "&copy; 內政部國土測繪中心",
    maxZoom: 19,
    maxConcurrent: 4, // 同時最多載入 4 張圖磚，防止衝爆路由器或網卡
    keepBuffer: 0, // 不額外預載視窗外圈圖磚，連線數減少超過一半
    updateWhenIdle: true, // 拖曳結束後再載入新圖磚
    updateWhenZooming: false // 縮放過程中不發送中途圖磚請求
  }
).addTo(map);

// ==========================================
// 2. 資料與圖層容器
// ==========================================
let smokingRawData = null;
let noSmokePointRawData = null;
let noSmokePolyRawData = null;
let noSmokeLineRawData = null;
let youbikeRawData = null;
let youbikeLastFetchTime = 0;
let isFetchingNoSmokePoints = false;

// 追蹤目前已掛載於畫面上的吸菸區標記（實現差異更新，避免閃爍或關閉彈窗）
const mountedSmokingMarkers = new Map();

// 交通模式（"walking" 或 "youbike"）、樣態篩選與最近一次定位座標
let currentTravelMode = "walking";
let currentStyleFilter = "ALL"; // "ALL" | "open" | "negative" | "other"
let lastUserLocation = null;

// ==========================================
// 擁擠度即時回報設定（方案 C：時段預估 + 群眾回報）
// 若要開啟跨裝置多人同步，請將 Firebase Realtime Database 網址貼於下方雙引號內
// 例如："https://你的專案-default-rtdb.asia-southeast1.firebasedatabase.app"
// ==========================================
const CROWD_CLOUD_DB_URL = "https://taipei-smoking-map-default-rtdb.asia-southeast1.firebasedatabase.app/";
const CROWD_REPORT_TTL_MS = 60 * 60 * 1000; // 即時回報有效時間：60 分鐘
let crowdReportsMap = {}; // { [areaId]: { level: "low"|"medium"|"high", timestamp: number } }

const smokingLayerGroup = L.layerGroup().addTo(map);
const noSmokePolyLayerGroup = L.layerGroup().addTo(map);
const noSmokeLineLayerGroup = L.layerGroup().addTo(map);
const navOverlayGroup = L.layerGroup().addTo(map);

// YouBike 2.0 站點聚合圖層（預設不顯示也不預先下載，需要時才抓取）
const youbikeClusterGroup = L.markerClusterGroup({
  chunkedLoading: true,
  chunkInterval: 100,
  chunkDelay: 25,
  removeOutsideVisibleBounds: true,
  animate: false,
  maxClusterRadius: 60,
  disableClusteringAtZoom: 17
});

// 禁菸點位聚合設定
const noSmokeClusterGroup = L.markerClusterGroup({
  chunkedLoading: true,
  chunkInterval: 100,
  chunkDelay: 25,
  removeOutsideVisibleBounds: true,
  animate: false,
  maxClusterRadius: 65,
  disableClusteringAtZoom: 18
});

// 依頁面勾選框預設狀態決定是否加入地圖
const initialPtCheckbox = document.getElementById("toggle-nosmoke-pt");
if (!initialPtCheckbox || initialPtCheckbox.checked) {
  noSmokeClusterGroup.addTo(map);
}

let userMarker = null;
let userAccuracyCircle = null;
let routeLayer = null;
let targetHighlightMarker = null;

// 共用輕量圖標（避免迴圈重複建立物件）
const smokingHitIcon = L.divIcon({
  className: "smoking-marker-hitarea",
  html: `<div style="
    width: 24px;
    height: 24px;
    display: flex;
    align-items: center;
    justify-content: center;
    cursor: pointer;
  ">
    <div style="
      background: #198754;
      width: 14px;
      height: 14px;
      border-radius: 50%;
      border: 2px solid #fff;
      box-shadow: 0 1px 4px rgba(0,0,0,0.45);
    "></div>
  </div>`,
  iconSize: [24, 24],
  iconAnchor: [12, 12]
});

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
// 3. 空間邊界框索引與輔助函式（加速視窗範圍比對）
// ==========================================
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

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

function getSelectedDistrict() {
  return document.getElementById("district-filter")?.value || "ALL";
}

// 取得比目前螢幕範圍大 VIEWPORT_PAD_RATIO (30%) 的經緯度邊界
function getPaddedViewportBounds() {
  return map.getBounds().pad(VIEWPORT_PAD_RATIO);
}

// 遞迴計算任意幾何坐標的 [minLng, minLat, maxLng, maxLat]
function extendBboxFromCoords(coords, bbox) {
  if (!Array.isArray(coords) || coords.length === 0) return;
  if (typeof coords[0] === "number" && typeof coords[1] === "number") {
    const lng = coords[0];
    const lat = coords[1];
    if (lng < bbox[0]) bbox[0] = lng;
    if (lat < bbox[1]) bbox[1] = lat;
    if (lng > bbox[2]) bbox[2] = lng;
    if (lat > bbox[3]) bbox[3] = lat;
    return;
  }
  for (let i = 0; i < coords.length; i++) {
    extendBboxFromCoords(coords[i], bbox);
  }
}

function computeGeometryBbox(geometry) {
  if (!geometry) return null;
  const bbox = [Infinity, Infinity, -Infinity, -Infinity];
  if (geometry.type === "GeometryCollection" && Array.isArray(geometry.geometries)) {
    for (const g of geometry.geometries) {
      if (g && g.coordinates) extendBboxFromCoords(g.coordinates, bbox);
    }
  } else if (geometry.coordinates) {
    extendBboxFromCoords(geometry.coordinates, bbox);
  }
  return Number.isFinite(bbox[0]) ? bbox : null;
}

// 載入 GeoJSON 時預先建立每個圖徵的 _bbox 與 _uid，拖曳地圖時僅需做 4 次數字比較
function prepareGeoJsonIndex(geojson, prefix) {
  if (!geojson || !Array.isArray(geojson.features)) return geojson;
  for (let i = 0; i < geojson.features.length; i++) {
    const f = geojson.features[i];
    f._uid = `${prefix}_${i}`;
    f._bbox = computeGeometryBbox(f.geometry);
  }
  return geojson;
}

// 判斷圖徵外框是否與目標視窗邊界重疊
function isFeatureInBounds(feature, bounds) {
  if (!bounds) return true;
  const b = feature._bbox;
  if (!b) return false;
  return (
    b[2] >= bounds.getWest() &&
    b[0] <= bounds.getEast() &&
    b[3] >= bounds.getSouth() &&
    b[1] <= bounds.getNorth()
  );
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

// 為每個指定吸菸區產生唯一鍵值（過濾 Firebase 禁止字元）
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
  const day = now.getDay();
  const hour = now.getHours() + now.getMinutes() / 60;
  const isWeekend = day === 0 || day === 6;

  const text = `${cleanValue(p["地點"])} ${cleanValue(p["地址"])} ${cleanValue(p["管理單位"])}`;
  const isHub = /(車站|轉運站|捷運|101|世貿|百貨|大巨蛋|信義|西門|市政|大樓|園區|中心|醫院)/.test(text);
  const isPark = /(公園|綠地|河濱|步道|體育)/.test(text);

  let level = "low";
  if (hour >= 22 || hour < 7) {
    level = "low";
  } else if (!isWeekend) {
    if ((hour >= 11.75 && hour <= 13.5) || (hour >= 17.5 && hour <= 19.25)) {
      level = isHub ? "high" : "medium";
    } else if ((hour >= 8 && hour <= 9.5) || (hour >= 14 && hour <= 17)) {
      level = isHub ? "medium" : "low";
    } else {
      level = "low";
    }
  } else {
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

// 雲端擁擠度讀取（會在主要圖層載完後才低優先度執行）
async function fetchCloudCrowdReports() {
  if (!CROWD_CLOUD_DB_URL) return;
  try {
    const baseUrl = CROWD_CLOUD_DB_URL.replace(/\/+$/, "");
    const res = await fetch(`${baseUrl}/crowd_reports.json`);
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

// 延遲生成彈出視窗內容（點擊時才組合 HTML）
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

// 抓取臺北市政府 YouBike 2.0 即時資料（按需載入，內建 60 秒快取）
const YOUBIKE_API_URL = "https://tcgbusfs.blob.core.windows.net/dotapp/youbike/v2/youbike_immediate.json";

async function fetchYouBikeData(forceRefresh = false) {
  const now = Date.now();
  if (!forceRefresh && youbikeRawData && now - youbikeLastFetchTime < 60000) {
    return youbikeRawData;
  }
  try {
    const res = await fetch(YOUBIKE_API_URL);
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
      renderYouBikeLayer(getSelectedDistrict(), getPaddedViewportBounds());
      return youbikeRawData;
    }
  } catch (err) {
    console.warn("YouBike 2.0 即時資料載入失敗：", err);
  }
  return youbikeRawData;
}

function renderYouBikeLayer(selectedDistrict, bounds) {
  youbikeClusterGroup.clearLayers();
  if (!youbikeRawData || !map.hasLayer(youbikeClusterGroup)) return;

  const targetBounds = bounds || getPaddedViewportBounds();
  const west = targetBounds.getWest();
  const east = targetBounds.getEast();
  const south = targetBounds.getSouth();
  const north = targetBounds.getNorth();

  const markers = [];
  for (const st of youbikeRawData) {
    if (selectedDistrict !== "ALL" && !cleanValue(st.sarea).includes(selectedDistrict)) {
      continue;
    }
    const lat = Number(st.latitude);
    const lng = Number(st.longitude);
    // 僅渲染視窗緩衝範圍內的 YouBike 站點
    if (lng < west || lng > east || lat < south || lat > north) continue;

    const m = L.marker([lat, lng], { icon: youbikeIcon });
    m.bindPopup(() => buildYouBikePopup(st));
    markers.push(m);
  }
  youbikeClusterGroup.addLayers(markers);
}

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
// 4. 視窗動態渲染函式（僅繪製螢幕外擴 30% 範圍內圖徵）
// ==========================================
function matchesDistrict(feature, selectedDistrict) {
  if (!feature || !feature.geometry) return false;
  if (selectedDistrict === "ALL") return true;
  const props = feature.properties || {};
  return cleanValue(props["行政區"]).includes(selectedDistrict);
}

// 指定吸菸區採「差異增刪」渲染：已在畫面上的點保留不重繪，不閃爍也不關彈窗
function renderSmokingLayer(selectedDistrict, bounds) {
  if (!smokingRawData || !smokingRawData.features) return;
  if (!map.hasLayer(smokingLayerGroup)) return;

  const targetBounds = bounds || getPaddedViewportBounds();
  const nextIds = new Set();

  for (const feature of smokingRawData.features) {
    if (!matchesDistrict(feature, selectedDistrict)) continue;
    if (currentStyleFilter !== "ALL") {
      const styleType = (feature.properties || {})["樣態"];
      if (classifySmokingStyle(styleType) !== currentStyleFilter) continue;
    }
    if (!isFeatureInBounds(feature, targetBounds)) continue;

    const geom = feature.geometry;
    if (!geom || geom.type !== "Point" || !Array.isArray(geom.coordinates)) continue;
    const [lng, lat] = geom.coordinates;
    if (typeof lat !== "number" || typeof lng !== "number") continue;

    const uid = feature._uid;
    nextIds.add(uid);

    if (!mountedSmokingMarkers.has(uid)) {
      const marker = L.marker([lat, lng], {
        icon: smokingHitIcon,
        pane: "smokingPane",
        interactive: true
      });
      marker.bindPopup(() => buildSmokingPopup(feature.properties || {}, lat, lng));
      smokingLayerGroup.addLayer(marker);
      mountedSmokingMarkers.set(uid, marker);
    }
  }

  // 移除已移出視窗緩衝區或不符篩選條件的吸菸區標記
  for (const [uid, marker] of mountedSmokingMarkers.entries()) {
    if (!nextIds.has(uid)) {
      smokingLayerGroup.removeLayer(marker);
      mountedSmokingMarkers.delete(uid);
    }
  }
}

function renderNoSmokePolyLayer(selectedDistrict, bounds) {
  noSmokePolyLayerGroup.clearLayers();
  if (!noSmokePolyRawData || !map.hasLayer(noSmokePolyLayerGroup)) return;

  const targetBounds = bounds || getPaddedViewportBounds();

  L.geoJSON(noSmokePolyRawData, {
    filter: (feature) =>
      matchesDistrict(feature, selectedDistrict) && isFeatureInBounds(feature, targetBounds),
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

function renderNoSmokeLineLayer(selectedDistrict, bounds) {
  noSmokeLineLayerGroup.clearLayers();
  if (!noSmokeLineRawData || !map.hasLayer(noSmokeLineLayerGroup)) return;

  const targetBounds = bounds || getPaddedViewportBounds();

  L.geoJSON(noSmokeLineRawData, {
    filter: (feature) =>
      matchesDistrict(feature, selectedDistrict) && isFeatureInBounds(feature, targetBounds),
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

function renderNoSmokePointLayer(selectedDistrict, bounds) {
  noSmokeClusterGroup.clearLayers();
  if (!noSmokePointRawData || !noSmokePointRawData.features || !map.hasLayer(noSmokeClusterGroup)) {
    return;
  }

  const targetBounds = bounds || getPaddedViewportBounds();
  const markers = [];

  for (const feature of noSmokePointRawData.features) {
    if (!matchesDistrict(feature, selectedDistrict)) continue;
    if (!isFeatureInBounds(feature, targetBounds)) continue;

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
  noSmokeClusterGroup.addLayers(markers);
}

// 統一依目前視窗緩衝區更新所有開啟中的圖層
function renderLayers(selectedDistrict, force = true) {
  const currentView = map.getBounds();
  const currentZoom = map.getZoom();

  // 非強制更新時：若目前螢幕仍完全落在上次已渲染的 30% 緩衝區內且縮放幅度不大，略過重繪
  if (
    !force &&
    loadedViewportBounds &&
    loadedViewportBounds.contains(currentView) &&
    Math.abs(currentZoom - lastRenderedZoom) < 2
  ) {
    return;
  }

  const paddedBounds = getPaddedViewportBounds();
  loadedViewportBounds = paddedBounds;
  lastRenderedZoom = currentZoom;

  renderSmokingLayer(selectedDistrict, paddedBounds);
  renderNoSmokePolyLayer(selectedDistrict, paddedBounds);
  renderNoSmokeLineLayer(selectedDistrict, paddedBounds);
  renderNoSmokePointLayer(selectedDistrict, paddedBounds);
  renderYouBikeLayer(selectedDistrict, paddedBounds);
}

// 監聽任何會改變螢幕範圍的行為（拖曳、縮放、GPS 定位、fitBounds 路線縮放）
map.on("moveend", () => {
  clearTimeout(viewportUpdateTimer);
  viewportUpdateTimer = setTimeout(() => {
    renderLayers(getSelectedDistrict(), false);
  }, 120);
});

// ==========================================
// 5. 低網路衝擊「循序載入」GeoJSON（載完即只繪製目前螢幕＋30%範圍）
// ==========================================
async function loadGeoJson(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url} (HTTP ${res.status})`);
  return res.json();
}

async function ensureNoSmokePointsLoaded() {
  if (noSmokePointRawData || isFetchingNoSmokePoints) return;
  isFetchingNoSmokePoints = true;
  try {
    const raw = await loadGeoJson("data/no_smoking_points.geojson");
    noSmokePointRawData = prepareGeoJsonIndex(raw, "ns_pt");
    renderNoSmokePointLayer(getSelectedDistrict(), getPaddedViewportBounds());
  } catch (err) {
    console.warn("禁菸點位載入失敗：", err);
  } finally {
    isFetchingNoSmokePoints = false;
  }
}

async function initDataSequentially() {
  const errors = [];
  const district = getSelectedDistrict();
  loadedViewportBounds = getPaddedViewportBounds();
  lastRenderedZoom = map.getZoom();

  // 1. 先載入最核心且輕量的指定吸菸區
  try {
    const raw = await loadGeoJson("data/smoking_areas.geojson");
    smokingRawData = prepareGeoJsonIndex(raw, "smk");
    renderSmokingLayer(district, getPaddedViewportBounds());
  } catch (err) {
    errors.push(err.message);
  }
  await sleep(150);

  // 2. 載入面狀禁菸範圍（公園／校園）
  try {
    const raw = await loadGeoJson("data/no_smoking_polygons.geojson");
    noSmokePolyRawData = prepareGeoJsonIndex(raw, "ns_poly");
    renderNoSmokePolyLayer(district, getPaddedViewportBounds());
  } catch (err) {
    errors.push(err.message);
  }
  await sleep(150);

  // 3. 載入線狀禁菸路段（人行道／街廓）
  try {
    const raw = await loadGeoJson("data/no_smoking_lines.geojson");
    noSmokeLineRawData = prepareGeoJsonIndex(raw, "ns_line");
    renderNoSmokeLineLayer(district, getPaddedViewportBounds());
  } catch (err) {
    errors.push(err.message);
  }
  await sleep(150);

  // 4. 僅當「禁菸場所（點位）」處於勾選狀態時才載入
  const ptToggle = document.getElementById("toggle-nosmoke-pt");
  if (!ptToggle || ptToggle.checked) {
    try {
      const raw = await loadGeoJson("data/no_smoking_points.geojson");
      noSmokePointRawData = prepareGeoJsonIndex(raw, "ns_pt");
      renderNoSmokePointLayer(district, getPaddedViewportBounds());
    } catch (err) {
      errors.push(err.message);
    }
    await sleep(150);
  }

  // 5. 最後才低優先度讀取 Firebase 擁擠度（YouBike 完全不預載，等到需要時再抓）
  if (CROWD_CLOUD_DB_URL) {
    fetchCloudCrowdReports();
  }

  if (errors.length > 0) {
    const statusBox = document.getElementById("status-box");
    statusBox.classList.remove("hidden");
    statusBox.classList.add("warning");
    statusBox.innerHTML = `⚠️ 以下資料載入失敗，請檢查 GitHub 路徑與檔名：<br/>${errors.join("<br/>")}`;
  }
}

initDataSequentially();

// ==========================================
// 6. 圖層開關與篩選事件
// ==========================================
document.getElementById("district-filter").addEventListener("change", (e) => {
  renderLayers(e.target.value, true);
});

document.getElementById("toggle-smoking").addEventListener("change", (e) => {
  if (e.target.checked) {
    map.addLayer(smokingLayerGroup);
    renderSmokingLayer(getSelectedDistrict(), getPaddedViewportBounds());
  } else {
    map.removeLayer(smokingLayerGroup);
  }
});

document.getElementById("toggle-nosmoke-poly").addEventListener("change", (e) => {
  if (e.target.checked) {
    map.addLayer(noSmokePolyLayerGroup);
    renderNoSmokePolyLayer(getSelectedDistrict(), getPaddedViewportBounds());
  } else {
    map.removeLayer(noSmokePolyLayerGroup);
  }
});

document.getElementById("toggle-nosmoke-line").addEventListener("change", (e) => {
  if (e.target.checked) {
    map.addLayer(noSmokeLineLayerGroup);
    renderNoSmokeLineLayer(getSelectedDistrict(), getPaddedViewportBounds());
  } else {
    map.removeLayer(noSmokeLineLayerGroup);
  }
});

document.getElementById("toggle-nosmoke-pt").addEventListener("change", async (e) => {
  if (e.target.checked) {
    map.addLayer(noSmokeClusterGroup);
    if (!noSmokePointRawData) {
      await ensureNoSmokePointsLoaded();
    } else {
      renderNoSmokePointLayer(getSelectedDistrict(), getPaddedViewportBounds());
    }
  } else {
    map.removeLayer(noSmokeClusterGroup);
  }
});

// ==========================================
// 7. GPS 定位、禁菸檢測與真實步行／YouBike 路線導航
// ==========================================
async function fetchOsrmRoute(mode, startLng, startLat, endLng, endLat) {
  const endpoint =
    mode === "bike"
      ? `https://routing.openstreetmap.de/routed-bike/route/v1/bike/${startLng},${startLat};${endLng},${endLat}?overview=full&geometries=geojson`
      : `https://routing.openstreetmap.de/routed-foot/route/v1/foot/${startLng},${startLat};${endLng},${endLat}?overview=full&geometries=geojson`;

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 6500);

  try {
    const res = await fetch(endpoint, { signal: controller.signal });
    clearTimeout(timeoutId);
    if (!res.ok) throw new Error(`OSRM ${mode} 服務暫時無法回應`);
    const data = await res.json();
    if (data.code === "Ok" && data.routes && data.routes.length > 0) {
      return data.routes[0];
    }
    return null;
  } catch (err) {
    clearTimeout(timeoutId);
    console.warn(`${mode} 路線 API 失敗，改以直線導引：`, err);
    return null;
  }
}

function getValidSmokingPoints() {
  if (!smokingRawData || !smokingRawData.features) return null;
  const validFeatures = smokingRawData.features.filter((f) => {
    if (!f.geometry || f.geometry.type !== "Point" || !Array.isArray(f.geometry.coordinates)) {
      return false;
    }
    if (currentStyleFilter === "ALL") return true;
    const styleType = (f.properties || {})["樣態"];
    return classifySmokingStyle(styleType) === currentStyleFilter;
  });
  return validFeatures.length > 0 ? turf.featureCollection(validFeatures) : null;
}

async function runNavigation(userLat, userLng, accuracy = 20) {
  const statusBox = document.getElementById("status-box");
  statusBox.classList.remove("hidden", "warning");

  const userPt = turf.point([userLng, userLat]);

  if (userMarker) map.removeLayer(userMarker);
  if (userAccuracyCircle) map.removeLayer(userAccuracyCircle);
  if (routeLayer) map.removeLayer(routeLayer);
  if (targetHighlightMarker) map.removeLayer(targetHighlightMarker);
  navOverlayGroup.clearLayers();

  userAccuracyCircle = L.circle([userLat, userLng], {
    radius: Math.min(accuracy, 150),
    color: "#0d6efd",
    fillColor: "#0d6efd",
    fillOpacity: 0.12,
    weight: 1
  }).addTo(map);

  userMarker = L.circleMarker([userLat, userLng], {
    radius: 8,
    fillColor: "#0d6efd",
    color: "#ffffff",
    weight: 3,
    fillOpacity: 1
  })
    .addTo(map)
    .bindPopup("<b>您的目前位置</b>");

  // 1. 檢查是否位於面狀禁菸區內（先用 _bbox 快速篩掉無關多邊形）
  let warningMsg = "";
  if (noSmokePolyRawData && noSmokePolyRawData.features) {
    for (const poly of noSmokePolyRawData.features) {
      if (poly._bbox) {
        const b = poly._bbox;
        if (userLng < b[0] || userLng > b[2] || userLat < b[1] || userLat > b[3]) continue;
      }
      if (poly.geometry && (poly.geometry.type === "Polygon" || poly.geometry.type === "MultiPolygon")) {
        try {
          if (turf.booleanPointInPolygon(userPt, poly)) {
            const zoneName = cleanValue(poly.properties["禁菸區範圍"]) || cleanValue(poly.properties["Name"]) || "禁菸範圍";
            warningMsg = `⚠️ 警告：您目前位於「${zoneName}」禁菸範圍內！`;
            break;
          }
        } catch (e) {}
      }
    }
  }

  // 2. 檢查是否緊鄰禁菸路段（先用 _bbox 擴大 ~0.0005 度快速過濾）
  if (!warningMsg && noSmokeLineRawData && noSmokeLineRawData.features) {
    for (const line of noSmokeLineRawData.features) {
      if (!line.geometry) continue;
      if (line._bbox) {
        const b = line._bbox;
        if (
          userLng < b[0] - 0.0005 ||
          userLng > b[2] + 0.0005 ||
          userLat < b[1] - 0.0005 ||
          userLat > b[3] + 0.0005
        ) {
          continue;
        }
      }
      try {
        let minDist = Infinity;
        if (line.geometry.type === "LineString") {
          minDist = turf.pointToLineDistance(userPt, line, { units: "meters" });
        } else if (line.geometry.type === "MultiLineString") {
          for (const coords of line.geometry.coordinates) {
            const d = turf.pointToLineDistance(userPt, turf.lineString(coords), { units: "meters" });
            if (d < minDist) minDist = d;
          }
        }
        if (minDist <= 10) {
          const lineName = cleanValue(line.properties["禁菸區範圍"]) || cleanValue(line.properties["Name"]) || "禁菸路段";
          warningMsg = `⚠️ 警告：您緊鄰禁菸路段「${lineName}」（距離約 ${Math.round(minDist)} 公尺）！`;
          break;
        }
      } catch (e) {}
    }
  }

  // 3. 尋找最近的指定吸菸區
  const validSmokingFC = getValidSmokingPoints();
  if (!validSmokingFC) {
    map.setView([userLat, userLng], 16);
    statusBox.classList.add("warning");
    const filterName = getStyleFilterLabel(currentStyleFilter);
    statusBox.innerHTML = `${warningMsg ? warningMsg + "<br/>" : ""}找不到符合「${filterName || "指定"}」條件的吸菸區，請切換樣態篩選後再試。`;
    return;
  }

  const nearest = turf.nearestPoint(userPt, validSmokingFC);
  const straightMeters = turf.distance(userPt, nearest, { units: "meters" });
  const [nLng, nLat] = nearest.geometry.coordinates;
  const np = nearest.properties || {};
  const nName = cleanValue(np["地點"]) || "指定吸菸區";
  const nStyle = cleanValue(np["樣態"]);
  const nRelPos = cleanValue(np["相對位置"]);
  const nOpenTime = cleanValue(np["開放時間"]);
  const nCrowd = getCrowdStatus(np, nLat, nLng);

  targetHighlightMarker = L.circleMarker([nLat, nLng], {
    radius: 11,
    fillColor: "#198754",
    color: "#ffc107",
    weight: 3,
    fillOpacity: 1
  })
    .addTo(map)
    .bindPopup(buildSmokingPopup(np, nLat, nLng));

  let routeInfoHtml = "";
  let navUrl = `https://www.google.com/maps/dir/?api=1&origin=${userLat},${userLng}&destination=${nLat},${nLng}&travelmode=walking`;
  let navBtnText = "🧭 開啟 Google Maps 步行導航";
  const bounds = L.latLngBounds([
    [userLat, userLng],
    [nLat, nLng]
  ]);

  // ========== 模式 A：YouBike 2.0 轉乘規劃（循序查詢避免連線尖峰） ==========
  if (currentTravelMode === "youbike") {
    statusBox.innerHTML = "🚲 正在抓取 YouBike 即時車位並規劃騎乘路線...";
    await fetchYouBikeData();

    const rentSt = findNearestYouBikeStation(userLng, userLat, "rent");
    const returnSt = findNearestYouBikeStation(nLng, nLat, "return");

    if (!rentSt || !returnSt) {
      routeInfoHtml = `<span style="color:#dc3545;">目前無法取得附近可用 YouBike 站點資訊，請改用步行模式。</span>`;
    } else if (rentSt.sno === returnSt.sno) {
      const walkRoute = await fetchOsrmRoute("foot", userLng, userLat, nLng, nLat);
      const walkDist = walkRoute ? walkRoute.distance : straightMeters;
      const walkMins = Math.max(1, Math.round(walkDist / 80));
      if (walkRoute && walkRoute.geometry) {
        const l = L.geoJSON(walkRoute.geometry, { style: { color: "#198754", weight: 5, opacity: 0.9 } }).addTo(navOverlayGroup);
        bounds.extend(l.getBounds());
      }
      routeInfoHtml = `💡 距離很近（最近借還為同一站），建議直接步行約 <strong>${formatDistance(walkDist)}</strong>（約 <strong>${walkMins} 分鐘</strong>）。`;
    } else {
      const leg1 = await fetchOsrmRoute("foot", userLng, userLat, rentSt.lng, rentSt.lat);
      const leg2 = await fetchOsrmRoute("bike", rentSt.lng, rentSt.lat, returnSt.lng, returnSt.lat);
      const leg3 = await fetchOsrmRoute("foot", returnSt.lng, returnSt.lat, nLng, nLat);

      const drawLeg = (routeObj, fallbackCoords, style) => {
        const layer =
          routeObj && routeObj.geometry
            ? L.geoJSON(routeObj.geometry, { style }).addTo(navOverlayGroup)
            : L.polyline(fallbackCoords, style).addTo(navOverlayGroup);
        bounds.extend(layer.getBounds());
      };

      drawLeg(leg1, [[userLat, userLng], [rentSt.lat, rentSt.lng]], { color: "#0d6efd", weight: 4, dashArray: "5, 7" });
      drawLeg(leg2, [[rentSt.lat, rentSt.lng], [returnSt.lat, returnSt.lng]], { color: "#f59f00", weight: 5, opacity: 0.95 });
      drawLeg(leg3, [[returnSt.lat, returnSt.lng], [nLat, nLng]], { color: "#198754", weight: 4, dashArray: "5, 7" });

      L.circleMarker([rentSt.lat, rentSt.lng], {
        radius: 9,
        fillColor: "#0d6efd",
        color: "#ffffff",
        weight: 2.5,
        fillOpacity: 1
      })
        .addTo(navOverlayGroup)
        .bindPopup(buildYouBikePopup(rentSt, "建議借車站"));

      L.circleMarker([returnSt.lat, returnSt.lng], {
        radius: 9,
        fillColor: "#f59f00",
        color: "#ffffff",
        weight: 2.5,
        fillOpacity: 1
      })
        .addTo(navOverlayGroup)
        .bindPopup(buildYouBikePopup(returnSt, "建議還車站"));

      const d1 = leg1 ? leg1.distance : rentSt.straightDist;
      const d2 = leg2 ? leg2.distance : turf.distance(turf.point([rentSt.lng, rentSt.lat]), turf.point([returnSt.lng, returnSt.lat]), { units: "meters" });
      const d3 = leg3 ? leg3.distance : returnSt.straightDist;

      const m1 = Math.max(1, Math.round(d1 / 80));
      const m2 = Math.max(1, Math.round(d2 / 200));
      const m3 = Math.max(1, Math.round(d3 / 80));
      const totalMins = m1 + m2 + m3 + 1;

      const rentName = cleanValue(rentSt.sna).replace(/^YouBike2\.0_/, "");
      const returnName = cleanValue(returnSt.sna).replace(/^YouBike2\.0_/, "");
      const rentAvail = Number(rentSt.available_rent_bikes ?? rentSt.sbi ?? 0);
      const returnAvail = Number(returnSt.available_return_bikes ?? returnSt.bemp ?? 0);

      routeInfoHtml = `
        <div style="margin-top:4px;padding:6px 8px;background:#fff8e6;border-radius:6px;border:1px solid #ffe08a;">
          🚲 <strong>YouBike 轉乘約 ${totalMins} 分鐘</strong><br/>
          <span style="color:#0d6efd;">① 步行 ${formatDistance(d1)}（${m1}分）</span>至 <b>${rentName}</b>（可借 ${rentAvail} 台）<br/>
          <span style="color:#d97706;">② 騎乘 ${formatDistance(d2)}（${m2}分）</span>至 <b>${returnName}</b>（空位 ${returnAvail} 格）<br/>
          <span style="color:#198754;">③ 步行 ${formatDistance(d3)}（${m3}分）</span>抵達吸菸區
        </div>
      `;

      navUrl = `https://www.google.com/maps/dir/?api=1&origin=${userLat},${userLng}&destination=${nLat},${nLng}&waypoints=${rentSt.lat},${rentSt.lng}|${returnSt.lat},${returnSt.lng}&travelmode=bicycling`;
      navBtnText = "🚲 開啟 Google Maps 單車導航";
    }
  } else {
    // ========== 模式 B：純步行規劃 ==========
    statusBox.innerHTML = "🗺️ 已找到最近吸菸區，正在規劃步行路線...";
    let walkingRoute = null;
    if (straightMeters <= 20000) {
      walkingRoute = await fetchOsrmRoute("foot", userLng, userLat, nLng, nLat);
    }

    if (walkingRoute && walkingRoute.geometry) {
      routeLayer = L.geoJSON(walkingRoute.geometry, {
        style: { color: "#198754", weight: 5, opacity: 0.9 }
      }).addTo(map);
      bounds.extend(routeLayer.getBounds());

      const walkDist = formatDistance(walkingRoute.distance);
      const walkMins = Math.max(1, Math.round(walkingRoute.distance / 80));
      routeInfoHtml = `步行約 <strong>${walkDist}</strong>（約 <strong>${walkMins} 分鐘</strong>）`;
    } else {
      routeLayer = L.polyline(
        [
          [userLat, userLng],
          [nLat, nLng]
        ],
        { color: "#198754", weight: 4, dashArray: "6, 8" }
      ).addTo(map);
      routeInfoHtml = `直線距離約 <strong>${formatDistance(straightMeters)}</strong>`;
    }
  }

  // fitBounds 會自動觸發 moveend，動態載入新螢幕範圍＋30% 內的圖徵
  map.fitBounds(bounds, { padding: [55, 55], maxZoom: 17 });
  targetHighlightMarker.openPopup();

  const filterTag = getStyleFilterLabel(currentStyleFilter);
  let infoHtml = `最近${filterTag}吸菸區：<strong>${nName}</strong>`;
  if (nStyle) infoHtml += ` <span style="font-size:12px;color:#555;">(${nStyle})</span>`;
  infoHtml += `<br/>目前人潮：<span style="display:inline-block;padding:1px 6px;border-radius:4px;font-size:12px;color:${nCrowd.color};background:${nCrowd.bg};border:1px solid ${nCrowd.border};"><b>${nCrowd.label}</b>（${nCrowd.sourceText}）</span>`;
  infoHtml += `<br/>${routeInfoHtml}`;
  if (nRelPos) infoHtml += `<br/>相對位置：${nRelPos}`;
  if (nOpenTime) infoHtml += `<br/>開放時間：${nOpenTime}`;
  infoHtml += `
    <div style="margin-top:8px;">
      <a href="${navUrl}" target="_blank" rel="noopener noreferrer"
         style="display:block;text-align:center;padding:8px;background:#0d6efd;color:#fff;border-radius:6px;text-decoration:none;font-weight:bold;">
         ${navBtnText}
      </a>
    </div>
  `;

  if (warningMsg) {
    statusBox.classList.add("warning");
    statusBox.innerHTML = `${warningMsg}<br/>${infoHtml}`;
  } else {
    statusBox.innerHTML = `✅ 目前未在公園／校園面狀或路段禁菸區內。<br/>${infoHtml}`;
  }
}

document.getElementById("btn-locate").addEventListener("click", () => {
  const statusBox = document.getElementById("status-box");
  statusBox.classList.remove("hidden", "warning");
  statusBox.innerHTML = "📡 正在取得您的 GPS 位置...";

  if (!navigator.geolocation) {
    statusBox.classList.add("warning");
    statusBox.innerHTML = "您的瀏覽器不支援 GPS 定位功能。";
    return;
  }

  navigator.geolocation.getCurrentPosition(
    async (pos) => {
      lastUserLocation = {
        lat: pos.coords.latitude,
        lng: pos.coords.longitude,
        accuracy: pos.coords.accuracy || 20
      };
      await runNavigation(lastUserLocation.lat, lastUserLocation.lng, lastUserLocation.accuracy);
    },
    (err) => {
      statusBox.classList.add("warning");
      statusBox.innerHTML = `無法取得位置（請確認瀏覽器已允許定位權限）：${err.message}`;
    },
    { enableHighAccuracy: true, timeout: 10000, maximumAge: 0 }
  );
});

// ==========================================
// 8. 右側選單側邊收合與 YouBike／樣態控制項注入
// ==========================================
function initCollapsiblePanel() {
  const panel = document.getElementById("control-panel");
  if (!panel || document.getElementById("btn-open-panel")) return;

  const style = document.createElement("style");
  style.textContent = `
    html, body {
      overflow: hidden;
      overflow-x: clip;
    }
    #control-panel {
      z-index: 2000 !important;
      max-height: calc(100vh - 32px);
      overflow-y: auto;
      -webkit-overflow-scrolling: touch;
    }
    #control-panel.collapsed {
      display: none !important;
    }
    .panel-header-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      border-bottom: 1px solid #eee;
      padding-bottom: 8px;
      margin-bottom: 12px;
    }
    .panel-header-row h2 {
      margin-bottom: 0 !important;
      padding-bottom: 0 !important;
      border-bottom: none !important;
    }
    .panel-close-btn {
      background: #f1f3f5;
      color: #495057;
      border: none;
      border-radius: 6px;
      padding: 4px 10px;
      font-size: 13px;
      font-weight: bold;
      cursor: pointer;
      flex-shrink: 0;
      -webkit-tap-highlight-color: transparent;
    }
    .panel-close-btn:active {
      background: #dee2e6;
    }
    .floating-open-btn {
      position: fixed;
      top: 16px;
      right: 16px;
      z-index: 9999 !important;
      background: #198754;
      color: #ffffff;
      border: 2px solid #ffffff;
      border-radius: 999px;
      padding: 10px 16px;
      font-size: 14px;
      font-weight: bold;
      box-shadow: 0 4px 14px rgba(0, 0, 0, 0.28);
      cursor: pointer;
      display: none;
      align-items: center;
      gap: 6px;
      -webkit-tap-highlight-color: transparent;
    }
    .floating-open-btn.visible {
      display: inline-flex !important;
    }
    .floating-open-btn:active {
      background: #146c43;
    }
    .travel-mode-switch {
      display: flex;
      gap: 6px;
      margin-top: 8px;
    }
    .mode-btn {
      flex: 1;
      padding: 6px 8px;
      border: 1px solid #ced4da;
      background: #f8f9fa;
      color: #495057;
      border-radius: 6px;
      font-size: 13px;
      font-weight: bold;
      cursor: pointer;
      transition: all 0.15s;
    }
    .mode-btn.active {
      background: #e7f5ff;
      border-color: #0d6efd;
      color: #0d6efd;
    }
    .legend-dot.yellow {
      background-color: #f59f00;
    }
    .yb-refresh-btn {
      margin-left: auto;
      padding: 2px 6px;
      font-size: 11px;
      background: #fff3cd;
      border: 1px solid #ffc107;
      color: #664d03;
      border-radius: 4px;
      cursor: pointer;
    }
    .style-filter-row {
      display: grid;
      grid-template-columns: repeat(4, 1fr);
      gap: 4px;
      margin-top: 4px;
    }
    .style-btn {
      padding: 5px 4px;
      border: 1px solid #ced4da;
      background: #f8f9fa;
      color: #495057;
      border-radius: 6px;
      font-size: 12px;
      font-weight: bold;
      cursor: pointer;
      transition: all 0.15s;
      text-align: center;
    }
    .style-btn.active {
      background: #d1e7dd;
      border-color: #198754;
      color: #146c43;
    }
    .crowd-report-row {
      display: flex;
      gap: 4px;
    }
    .crowd-report-btn {
      flex: 1;
      padding: 4px 2px;
      font-size: 11px;
      background: #f8f9fa;
      border: 1px solid #ced4da;
      border-radius: 5px;
      cursor: pointer;
      font-weight: bold;
    }
    .crowd-report-btn:hover {
      background: #e9ecef;
    }
  `;
  document.head.appendChild(style);

  // 注入「步行／YouBike」模式切換列
  const locateBtn = document.getElementById("btn-locate");
  if (locateBtn && !document.getElementById("travel-mode-switch")) {
    const modeRow = document.createElement("div");
    modeRow.id = "travel-mode-switch";
    modeRow.className = "travel-mode-switch";
    modeRow.innerHTML = `
      <button type="button" class="mode-btn active" data-mode="walking">🚶 步行</button>
      <button type="button" class="mode-btn" data-mode="youbike">🚲 YouBike</button>
    `;
    locateBtn.insertAdjacentElement("afterend", modeRow);

    modeRow.querySelectorAll(".mode-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        modeRow.querySelectorAll(".mode-btn").forEach((b) => b.classList.remove("active"));
        btn.classList.add("active");
        currentTravelMode = btn.dataset.mode;
        if (lastUserLocation) {
          runNavigation(lastUserLocation.lat, lastUserLocation.lng, lastUserLocation.accuracy);
        }
      });
    });
  }

  // 注入「吸菸區樣態篩選」按鈕組
  const districtSelect = document.getElementById("district-filter");
  if (districtSelect && !document.getElementById("style-filter-group")) {
    const districtGroup = districtSelect.closest(".control-group");
    if (districtGroup) {
      const styleGroup = document.createElement("div");
      styleGroup.id = "style-filter-group";
      styleGroup.className = "control-group";
      styleGroup.innerHTML = `
        <label>吸菸區樣態篩選：</label>
        <div class="style-filter-row">
          <button type="button" class="style-btn active" data-style="ALL">全部</button>
          <button type="button" class="style-btn" data-style="open">開放式</button>
          <button type="button" class="style-btn" data-style="negative">負壓式</button>
          <button type="button" class="style-btn" data-style="other">其他</button>
        </div>
      `;
      districtGroup.insertAdjacentElement("afterend", styleGroup);

      styleGroup.querySelectorAll(".style-btn").forEach((btn) => {
        btn.addEventListener("click", () => {
          styleGroup.querySelectorAll(".style-btn").forEach((b) => b.classList.remove("active"));
          btn.classList.add("active");
          currentStyleFilter = btn.dataset.style;
          renderSmokingLayer(districtSelect.value || "ALL", getPaddedViewportBounds());

          if (lastUserLocation) {
            runNavigation(lastUserLocation.lat, lastUserLocation.lng, lastUserLocation.accuracy);
          }
        });
      });
    }
  }

  // 注入「YouBike 2.0 即時站點」開關與手動更新鈕
  const togglePtEl = document.getElementById("toggle-nosmoke-pt");
  if (togglePtEl && !document.getElementById("toggle-youbike")) {
    const controlGroup = togglePtEl.closest(".control-group");
    if (controlGroup) {
      const ybLabel = document.createElement("label");
      ybLabel.className = "checkbox-label";
      ybLabel.innerHTML = `
        <input type="checkbox" id="toggle-youbike" />
        <span class="legend-dot yellow"></span> YouBike 2.0 即時站點
        <button type="button" id="btn-refresh-yb" class="yb-refresh-btn" title="更新即時車位">🔄 更新</button>
      `;
      controlGroup.appendChild(ybLabel);

      document.getElementById("toggle-youbike").addEventListener("change", async (e) => {
        if (e.target.checked) {
          map.addLayer(youbikeClusterGroup);
          await fetchYouBikeData();
          renderYouBikeLayer(getSelectedDistrict(), getPaddedViewportBounds());
        } else {
          map.removeLayer(youbikeClusterGroup);
        }
      });

      document.getElementById("btn-refresh-yb").addEventListener("click", async (e) => {
        e.preventDefault();
        e.stopPropagation();
        const btn = e.currentTarget;
        btn.textContent = "更新中...";
        await fetchYouBikeData(true);
        btn.textContent = "🔄 更新";
      });
    }
  }

  // 標題右側加上「收合 ❯」按鈕
  const titleEl = panel.querySelector("h2");
  const closeBtn = document.createElement("button");
  closeBtn.id = "btn-close-panel";
  closeBtn.className = "panel-close-btn";
  closeBtn.type = "button";
  closeBtn.textContent = "收合 ❯";

  if (titleEl) {
    const headerRow = document.createElement("div");
    headerRow.className = "panel-header-row";
    titleEl.parentNode.insertBefore(headerRow, titleEl);
    headerRow.appendChild(titleEl);
    headerRow.appendChild(closeBtn);
  } else {
    panel.insertBefore(closeBtn, panel.firstChild);
  }

  // 收合時顯示於右上角的懸浮「☰ 選單」按鈕
  const openBtn = document.createElement("button");
  openBtn.id = "btn-open-panel";
  openBtn.className = "floating-open-btn";
  openBtn.type = "button";
  openBtn.textContent = "☰ 選單";
  document.body.appendChild(openBtn);

  function setCollapsed(isCollapsed) {
    panel.classList.toggle("collapsed", isCollapsed);
    panel.style.display = isCollapsed ? "none" : "block";
    openBtn.classList.toggle("visible", isCollapsed);
    openBtn.style.display = isCollapsed ? "inline-flex" : "none";
  }

  closeBtn.addEventListener("click", () => setCollapsed(true));
  openBtn.addEventListener("click", () => setCollapsed(false));

  L.DomEvent.disableClickPropagation(panel);
  L.DomEvent.disableScrollPropagation(panel);
  L.DomEvent.disableClickPropagation(openBtn);

  setCollapsed(false);
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", initCollapsiblePanel);
} else {
  initCollapsiblePanel();
}
