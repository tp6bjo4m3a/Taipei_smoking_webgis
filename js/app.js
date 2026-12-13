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

const smokingLayerGroup = L.layerGroup().addTo(map);
const noSmokePolyLayerGroup = L.layerGroup().addTo(map);
const noSmokeLineLayerGroup = L.layerGroup().addTo(map);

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
// 7. GPS 定位、禁菸檢測與真實步行路線導航
// ==========================================
async function fetchWalkingRoute(startLng, startLat, endLng, endLat) {
  const url = `https://router.project-osrm.org/route/v1/foot/${startLng},${startLat};${endLng},${endLat}?overview=full&geometries=geojson`;
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 6000); // 6 秒逾時保護

  try {
    const res = await fetch(url, { signal: controller.signal });
    clearTimeout(timeoutId);
    if (!res.ok) throw new Error("OSRM 服務暫時無法回應");
    const data = await res.json();
    if (data.code === "Ok" && data.routes && data.routes.length > 0) {
      return data.routes[0]; // 包含 geometry, distance (公尺), duration (秒)
    }
    return null;
  } catch (err) {
    clearTimeout(timeoutId);
    console.warn("步行路線 API 失敗，改以直線導引：", err);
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
      const userLng = pos.coords.longitude;
      const userLat = pos.coords.latitude;
      const accuracy = pos.coords.accuracy || 20;
      const userPt = turf.point([userLng, userLat]);

      // 清除舊定位標記與路線
      if (userMarker) map.removeLayer(userMarker);
      if (userAccuracyCircle) map.removeLayer(userAccuracyCircle);
      if (routeLayer) map.removeLayer(routeLayer);
      if (targetHighlightMarker) map.removeLayer(targetHighlightMarker);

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

      // 2. 檢查是否緊鄰禁菸路段（相容 LineString 與 MultiLineString）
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

      // 3. 尋找最近的指定吸菸區並規劃步行路線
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

      statusBox.innerHTML = "🗺️ 已找到最近吸菸區，正在規劃步行路線...";

      // 呼叫 OSRM 取得真實步行路線（若距離過遠超過 20 公里則直接畫直線）
      let routeInfoText = `直線距離約 <strong>${formatDistance(straightMeters)}</strong>`;
      let walkingRoute = null;

      if (straightMeters <= 20000) {
        walkingRoute = await fetchWalkingRoute(userLng, userLat, nLng, nLat);
      }

      if (walkingRoute && walkingRoute.geometry) {
        // 繪製真實街道步行路線
        routeLayer = L.geoJSON(walkingRoute.geometry, {
          style: {
            color: "#198754",
            weight: 5,
            opacity: 0.9
          }
        }).addTo(map);

        const walkDist = formatDistance(walkingRoute.distance);
        const walkMins = Math.max(1, Math.round(walkingRoute.duration / 60));
        routeInfoText = `步行約 <strong>${walkDist}</strong>（約 <strong>${walkMins} 分鐘</strong>）`;
      } else {
        // 備援：繪製導引虛線
        routeLayer = L.polyline(
          [
            [userLat, userLng],
            [nLat, nLng]
          ],
          { color: "#198754", weight: 4, dashArray: "6, 8" }
        ).addTo(map);
      }

      // 自動縮放畫面以同時容納起點、終點與整條路線
      const bounds = routeLayer.getBounds().extend([userLat, userLng]).extend([nLat, nLng]);
      map.fitBounds(bounds, { padding: [60, 60], maxZoom: 17 });
      targetHighlightMarker.openPopup();

      // Google Maps 步行導航連結
      const navUrl = `https://www.google.com/maps/dir/?api=1&origin=${userLat},${userLng}&destination=${nLat},${nLng}&travelmode=walking`;

      let infoHtml = `最近吸菸區：<strong>${nName}</strong><br/>${routeInfoText}`;
      if (nRelPos) infoHtml += `<br/>相對位置：${nRelPos}`;
      if (nOpenTime) infoHtml += `<br/>開放時間：${nOpenTime}`;
      infoHtml += `
        <div style="margin-top:8px;">
          <a href="${navUrl}" target="_blank" rel="noopener noreferrer"
             style="display:block;text-align:center;padding:8px;background:#0d6efd;color:#fff;border-radius:6px;text-decoration:none;font-weight:bold;">
             🧭 開啟 Google Maps 步行導航
          </a>
        </div>
      `;

      if (warningMsg) {
        statusBox.classList.add("warning");
        statusBox.innerHTML = `${warningMsg}<br/>${infoHtml}`;
      } else {
        statusBox.innerHTML = `✅ 目前未在公園／校園面狀或路段禁菸區內。<br/>${infoHtml}`;
      }
    },
    (err) => {
      statusBox.classList.add("warning");
      statusBox.innerHTML = `無法取得位置（請確認瀏覽器已允許定位權限）：${err.message}`;
    },
    { enableHighAccuracy: true, timeout: 10000, maximumAge: 0 }
  );
});

// ==========================================
// 8. 右側選單側邊收合功能（支援手機自動收合）
// ==========================================
function initCollapsiblePanel() {
  const panel = document.getElementById("control-panel");
  if (!panel) return;

  // 注入收合動畫、側邊拉把與防水平捲軸樣式
  const style = document.createElement("style");
  style.textContent = `
    html, body {
      overflow: hidden;
    }
    #control-panel {
      padding: 0 !important;
      overflow: visible !important;
      transition: transform 0.3s cubic-bezier(0.4, 0, 0.2, 1);
    }
    #control-panel.collapsed {
      transform: translateX(calc(100% + 16px));
    }
    .panel-inner {
      padding: 16px;
      max-height: calc(100vh - 32px);
      overflow-y: auto;
      -webkit-overflow-scrolling: touch;
    }
    .panel-toggle-btn {
      position: absolute;
      top: 12px;
      left: -42px;
      width: 42px;
      height: 46px;
      background: rgba(255, 255, 255, 0.96);
      border: none;
      border-radius: 10px 0 0 10px;
      box-shadow: -3px 2px 10px rgba(0, 0, 0, 0.16);
      cursor: pointer;
      display: flex;
      align-items: center;
      justify-content: center;
      font-size: 18px;
      color: #198754;
      font-weight: bold;
      transition: background-color 0.2s, color 0.2s;
      -webkit-tap-highlight-color: transparent;
    }
    .panel-toggle-btn:hover {
      background: #f1f8f5;
    }
    .panel-toggle-btn:active {
      background: #e2f0e9;
    }
  `;
  document.head.appendChild(style);

  // 將原本選單內容包進可捲動容器，避免小螢幕內容過長時被裁切
  const inner = document.createElement("div");
  inner.className = "panel-inner";
  while (panel.firstChild) {
    inner.appendChild(panel.firstChild);
  }
  panel.appendChild(inner);

  // 建立側邊收合拉把按鈕
  const toggleBtn = document.createElement("button");
  toggleBtn.id = "btn-toggle-panel";
  toggleBtn.className = "panel-toggle-btn";
  toggleBtn.type = "button";
  panel.appendChild(toggleBtn);

  function setCollapsed(isCollapsed) {
    panel.classList.toggle("collapsed", isCollapsed);
    toggleBtn.innerHTML = isCollapsed ? "☰" : "❯";
    toggleBtn.title = isCollapsed ? "展開選單" : "收合選單";
    toggleBtn.setAttribute("aria-label", isCollapsed ? "展開選單" : "收合選單");
  }

  toggleBtn.addEventListener("click", () => {
    const currentlyCollapsed = panel.classList.contains("collapsed");
    setCollapsed(!currentlyCollapsed);
  });

  // 防止點擊或捲動選單時誤觸底層 Leaflet 地圖的拖曳與縮放
  L.DomEvent.disableClickPropagation(panel);
  L.DomEvent.disableScrollPropagation(panel);

  // 手機版（寬度 <= 768px）預設收合，電腦版預設展開
  setCollapsed(window.innerWidth <= 768);
}

initCollapsiblePanel();
