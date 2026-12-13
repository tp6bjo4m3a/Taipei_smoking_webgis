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

// 交通模式（"walking" 或 "youbike"）與最近一次定位座標
let currentTravelMode = "walking";
let lastUserLocation = null;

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

  const gmapUrl = `https://www.google.com/maps/dir/?api=1&destination=${lat},${lng}&travelmode=walking`;

  let html = `<div style="font-size:13px;line-height:1.5;max-width:250px;">`;
  html += `<strong style="color:#198754;font-size:14px;">[指定吸菸區] ${place}</strong><br/>`;
  if (district || address) html += `<b>地址：</b>${district}${address}<br/>`;
  if (relPos) html += `<b>相對位置：</b>${relPos}<br/>`;
  if (styleType) html += `<b>樣態：</b>${styleType}<br/>`;
  if (openTime) html += `<b>開放時間：</b>${openTime}<br/>`;
  if (org) html += `<b>管理單位：</b>${org}${phone ? ` (${phone})` : ""}<br/>`;
  if (photoUrl) {
    html += `<div style="margin-top:6px;"><a href="${photoUrl}" target="_blank" rel="noopener noreferrer" style="color:#0d6efd;text-decoration:underline;">📷 查看現場位置照片</a></div>`;
  }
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

  // 1. 指定吸菸區（改用 Canvas circleMarker，極致流暢）
  if (smokingRawData) {
    L.geoJSON(smokingRawData, {
      filter: filterByDistrict,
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
});

document.getElementById("toggle-nosmoke-pt").addEventListener("change", (e) => {
  e.target.checked ? map.addLayer(noSmokeClusterGroup) : map.removeLayer(noSmokeClusterGroup);
});

// ==========================================
// 7. GPS 定位、禁菸檢測與真實步行／YouBike 路線導航
// ==========================================
async function fetchOsrmRoute(mode, startLng, startLat, endLng, endLat) {
  // mode: "foot" 使用行人路網；"bike" 使用單車路網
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
  const validFeatures = smokingRawData.features.filter(
    (f) => f.geometry && f.geometry.type === "Point" && Array.isArray(f.geometry.coordinates)
  );
  return validFeatures.length > 0 ? turf.featureCollection(validFeatures) : null;
}

// 核心導航計算函式（支援步行與 YouBike 轉乘模式，切換模式時可直接重算）
async function runNavigation(userLat, userLng, accuracy = 20) {
  const statusBox = document.getElementById("status-box");
  statusBox.classList.remove("hidden", "warning");

  const userPt = turf.point([userLng, userLat]);

  // 清除舊定位標記與路線
  if (userMarker) map.removeLayer(userMarker);
  if (userAccuracyCircle) map.removeLayer(userAccuracyCircle);
  if (routeLayer) map.removeLayer(routeLayer);
  if (targetHighlightMarker) map.removeLayer(targetHighlightMarker);
  navOverlayGroup.clearLayers();

  // 繪製目前位置與誤差圓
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

  // 1. 檢查是否位於面狀禁菸區內
  let warningMsg = "";
  if (noSmokePolyRawData && noSmokePolyRawData.features) {
    for (const poly of noSmokePolyRawData.features) {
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

  // 2. 檢查是否緊鄰禁菸路段
  if (!warningMsg && noSmokeLineRawData && noSmokeLineRawData.features) {
    for (const line of noSmokeLineRawData.features) {
      if (!line.geometry) continue;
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
    statusBox.innerHTML = `${warningMsg ? warningMsg + "<br/>" : ""}尚未載入指定吸菸區資料，無法計算最近點位。`;
    return;
  }

  const nearest = turf.nearestPoint(userPt, validSmokingFC);
  const straightMeters = turf.distance(userPt, nearest, { units: "meters" });
  const [nLng, nLat] = nearest.geometry.coordinates;
  const np = nearest.properties || {};
  const nName = cleanValue(np["地點"]) || "指定吸菸區";
  const nRelPos = cleanValue(np["相對位置"]);
  const nOpenTime = cleanValue(np["開放時間"]);

  // 高亮顯示目標吸菸區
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

  // ========== 模式 A：YouBike 2.0 轉乘規劃 ==========
  if (currentTravelMode === "youbike") {
    statusBox.innerHTML = "🚲 正在抓取 YouBike 即時車位並規劃騎乘路線...";
    await fetchYouBikeData();

    const rentSt = findNearestYouBikeStation(userLng, userLat, "rent");
    const returnSt = findNearestYouBikeStation(nLng, nLat, "return");

    if (!rentSt || !returnSt) {
      routeInfoHtml = `<span style="color:#dc3545;">目前無法取得附近可用 YouBike 站點資訊，請改用步行模式。</span>`;
    } else if (rentSt.sno === returnSt.sno) {
      // 起迄共用同一站，直接步行即可
      const walkRoute = await fetchOsrmRoute("foot", userLng, userLat, nLng, nLat);
      const walkDist = walkRoute ? walkRoute.distance : straightMeters;
      const walkMins = Math.max(1, Math.round(walkDist / 80));
      if (walkRoute && walkRoute.geometry) {
        const l = L.geoJSON(walkRoute.geometry, { style: { color: "#198754", weight: 5, opacity: 0.9 } }).addTo(navOverlayGroup);
        bounds.extend(l.getBounds());
      }
      routeInfoHtml = `💡 距離很近（最近借還為同一站），建議直接步行約 <strong>${formatDistance(walkDist)}</strong>（約 <strong>${walkMins} 分鐘</strong>）。`;
    } else {
      // 平行查詢三段路線：步行去借車 + 騎車至還車站 + 步行到吸菸區
      const [leg1, leg2, leg3] = await Promise.all([
        fetchOsrmRoute("foot", userLng, userLat, rentSt.lng, rentSt.lat),
        fetchOsrmRoute("bike", rentSt.lng, rentSt.lat, returnSt.lng, returnSt.lat),
        fetchOsrmRoute("foot", returnSt.lng, returnSt.lat, nLng, nLat)
      ]);

      // 繪製三段路線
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

      // 標示借車站與還車站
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

      // 步行 80m/分、市區 YouBike 騎乘 200m/分（時速約 12 公里含紅綠燈）＋ 借還車操作約 1 分鐘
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

      // Google Maps 單車導航（帶入借車站與還車站作為中途點）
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

  map.fitBounds(bounds, { padding: [55, 55], maxZoom: 17 });
  targetHighlightMarker.openPopup();

  let infoHtml = `最近吸菸區：<strong>${nName}</strong><br/>${routeInfoHtml}`;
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
// 8. 右側選單側邊收合與 YouBike 控制項注入
// ==========================================
function initCollapsiblePanel() {
  const panel = document.getElementById("control-panel");
  if (!panel || document.getElementById("btn-open-panel")) return;

  // 注入收合與懸浮按鈕樣式（改用 display 切換，避免手機版 transform 撐開版面導致按鈕跑出螢幕外）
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
  `;
  document.head.appendChild(style);

  // 在定位按鈕下方注入「步行／YouBike」模式切換列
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
        // 如果已經定位過，切換模式立刻重新規劃路線
        if (lastUserLocation) {
          runNavigation(lastUserLocation.lat, lastUserLocation.lng, lastUserLocation.accuracy);
        }
      });
    });
  }

  // 在圖層開關區塊加入「YouBike 2.0 即時站點」開關與手動更新鈕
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
          await fetchYouBikeData();
          map.addLayer(youbikeClusterGroup);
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

  // 在選單標題右側加上「收合 ❯」按鈕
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

  // 建立收合時顯示於右上角的懸浮「☰ 選單」按鈕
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

  // 防止點擊或捲動選單時誤觸底層地圖
  L.DomEvent.disableClickPropagation(panel);
  L.DomEvent.disableScrollPropagation(panel);
  L.DomEvent.disableClickPropagation(openBtn);

  // 手機版與電腦版皆預設展開面板（需要時可手動點擊「收合 ❯」）
  setCollapsed(false);
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", initCollapsiblePanel);
} else {
  initCollapsiblePanel();
}
