// 初始化地圖（預設中心點：臺北市政府／大安信義交界）
const map = L.map("map").setView([25.0375, 121.555], 14);

// 載入內政部國土測繪中心（NLSC）臺灣通用電子地圖
L.tileLayer("https://wmts.nlsc.gov.tw/wmts/EMAP/default/GoogleMapsCompatible/{z}/{y}/{x}", {
  attribution: "&copy; 內政部國土測繪中心",
  maxZoom: 19
}).addTo(map);

// 儲存原始資料與圖層容器
let smokingRawData = null;
let noSmokePointRawData = null;
let noSmokePolyRawData = null;
let noSmokeLineRawData = null;

const smokingLayerGroup = L.layerGroup().addTo(map);
const noSmokePolyLayerGroup = L.layerGroup().addTo(map);
const noSmokeLineLayerGroup = L.layerGroup().addTo(map);
const noSmokeClusterGroup = L.markerClusterGroup({
  chunkedLoading: true,
  maxClusterRadius: 50
}).addTo(map);

let userMarker = null;
let routeLine = null;

// 自訂圖標樣式
const greenIcon = L.divIcon({
  className: "custom-div-icon",
  html: `<div style="background:#198754;width:14px;height:14px;border-radius:50%;border:2px solid #fff;box-shadow:0 0 4px rgba(0,0,0,0.5);"></div>`,
  iconSize: [14, 14],
  iconAnchor: [7, 7]
});

const redIcon = L.divIcon({
  className: "custom-div-icon",
  html: `<div style="background:#dc3545;width:10px;height:10px;border-radius:50%;border:1.5px solid #fff;"></div>`,
  iconSize: [10, 10],
  iconAnchor: [5, 5]
});

// 輔助函式：過濾空值或 "NULL" 字串
function cleanValue(val) {
  if (val === null || val === undefined) return "";
  const str = String(val).trim();
  return str.toUpperCase() === "NULL" ? "" : str;
}

// 獨立載入四個 GeoJSON 檔案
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

// 依行政區渲染圖層
function renderLayers(selectedDistrict) {
  smokingLayerGroup.clearLayers();
  noSmokePolyLayerGroup.clearLayers();
  noSmokeLineLayerGroup.clearLayers();
  noSmokeClusterGroup.clearLayers();

  const filterByDistrict = (feature) => {
    if (selectedDistrict === "ALL") return true;
    const props = feature.properties || {};
    const district = cleanValue(props["行政區"]);
    return district.includes(selectedDistrict);
  };

  // 1. 指定吸菸區
  if (smokingRawData) {
    L.geoJSON(smokingRawData, {
      filter: filterByDistrict,
      pointToLayer: (feature, latlng) => L.marker(latlng, { icon: greenIcon }),
      onEachFeature: (feature, layer) => {
        const p = feature.properties || {};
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

        let popupHtml = `<div style="font-size:13px;line-height:1.5;max-width:250px;">`;
        popupHtml += `<strong style="color:#198754;font-size:14px;">[指定吸菸區] ${place}</strong><br/>`;
        if (district || address) popupHtml += `<b>地址：</b>${district}${address}<br/>`;
        if (relPos) popupHtml += `<b>相對位置：</b>${relPos}<br/>`;
        if (styleType) popupHtml += `<b>樣態：</b>${styleType}<br/>`;
        if (openTime) popupHtml += `<b>開放時間：</b>${openTime}<br/>`;
        if (org) popupHtml += `<b>管理單位：</b>${org}${phone ? ` (${phone})` : ""}<br/>`;
        if (photoUrl) {
          popupHtml += `<div style="margin-top:6px;"><a href="${photoUrl}" target="_blank" rel="noopener noreferrer" style="color:#0d6efd;text-decoration:underline;">📷 查看現場位置照片</a></div>`;
        }
        if (note) {
          popupHtml += `<div style="margin-top:4px;color:#666;font-size:12px;">備註：${note}</div>`;
        }
        popupHtml += `</div>`;

        layer.bindPopup(popupHtml);
      }
    }).addTo(smokingLayerGroup);
  }

  // 2. 禁菸區（面狀範圍）
  if (noSmokePolyRawData) {
    L.geoJSON(noSmokePolyRawData, {
      filter: filterByDistrict,
      style: {
        color: "#dc3545",
        weight: 2,
        fillColor: "#dc3545",
        fillOpacity: 0.25
      },
      onEachFeature: (feature, layer) => {
        const p = feature.properties || {};
        const title = cleanValue(p["禁菸區範圍"]) || cleanValue(p["Name"]) || "禁菸區";
        const category = cleanValue(p["類別"]) || "-";
        const desc = cleanValue(p["禁菸場所說明"]) || "-";
        const addr = cleanValue(p["地址"]) || "-";

        layer.bindPopup(`
          <div style="font-size:13px;line-height:1.5;max-width:250px;">
            <strong style="color:#dc3545;font-size:14px;">[禁菸範圍] ${title}</strong><br/>
            <b>類別：</b>${category}<br/>
            <b>說明：</b>${desc}<br/>
            <b>地址：</b>${addr}
          </div>
        `);
      }
    }).addTo(noSmokePolyLayerGroup);
  }

  // 3. 禁菸區（線段：人行道／街廓）
  if (noSmokeLineRawData) {
    L.geoJSON(noSmokeLineRawData, {
      filter: filterByDistrict,
      style: {
        color: "#dc3545",
        weight: 4,
        opacity: 0.85
      },
      onEachFeature: (feature, layer) => {
        const p = feature.properties || {};
        const title = cleanValue(p["禁菸區範圍"]) || cleanValue(p["Name"]) || "禁菸路段";
        const category = cleanValue(p["類別"]) || "-";
        const desc = cleanValue(p["禁菸場所說明"]) || "-";
        const addr = cleanValue(p["地址"]) || "-";

        layer.bindPopup(`
          <div style="font-size:13px;line-height:1.5;max-width:250px;">
            <strong style="color:#dc3545;font-size:14px;">[禁菸路段] ${title}</strong><br/>
            <b>類別：</b>${category}<br/>
            <b>說明：</b>${desc}<br/>
            <b>地址：</b>${addr}
          </div>
        `);
      }
    }).addTo(noSmokeLineLayerGroup);
  }

  // 4. 禁菸區（點位，加入聚合叢集）
  if (noSmokePointRawData) {
    const ptGeoJson = L.geoJSON(noSmokePointRawData, {
      filter: filterByDistrict,
      pointToLayer: (feature, latlng) => L.marker(latlng, { icon: redIcon }),
      onEachFeature: (feature, layer) => {
        const p = feature.properties || {};
        const title = cleanValue(p["禁菸區範圍"]) || cleanValue(p["Name"]) || "禁菸場所";
        const category = cleanValue(p["類別"]) || "-";
        const desc = cleanValue(p["禁菸場所說明"]) || "-";
        const addr = cleanValue(p["地址"]) || "-";

        layer.bindPopup(`
          <div style="font-size:13px;line-height:1.5;max-width:250px;">
            <strong style="color:#dc3545;font-size:14px;">[禁菸場所] ${title}</strong><br/>
            <b>類別：</b>${category}<br/>
            <b>說明：</b>${desc}<br/>
            <b>地址：</b>${addr}
          </div>
        `);
      }
    });
    noSmokeClusterGroup.addLayer(ptGeoJson);
  }
}

// 圖層開關與篩選事件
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

// GPS 定位與空間分析（Turf.js）
document.getElementById("btn-locate").addEventListener("click", () => {
  const statusBox = document.getElementById("status-box");
  statusBox.classList.remove("hidden", "warning");
  statusBox.innerHTML = "正在取得您的 GPS 位置...";

  if (!navigator.geolocation) {
    statusBox.classList.add("warning");
    statusBox.innerHTML = "您的瀏覽器不支援 GPS 定位功能。";
    return;
  }

  navigator.geolocation.getCurrentPosition(
    (pos) => {
      const userLng = pos.coords.longitude;
      const userLat = pos.coords.latitude;
      const userPt = turf.point([userLng, userLat]);

      if (userMarker) map.removeLayer(userMarker);
      if (routeLine) map.removeLayer(routeLine);

      userMarker = L.marker([userLat, userLng]).addTo(map).bindPopup("您的目前位置").openPopup();

      // 1. 檢查是否位於面狀禁菸區內
      let warningMsg = "";
      if (noSmokePolyRawData && noSmokePolyRawData.features) {
        for (const poly of noSmokePolyRawData.features) {
          if (poly.geometry && turf.booleanPointInPolygon(userPt, poly)) {
            const zoneName = cleanValue(poly.properties["禁菸區範圍"]) || cleanValue(poly.properties["Name"]) || "禁菸範圍";
            warningMsg = `⚠️ 警告：您目前位於「${zoneName}」禁菸範圍內！`;
            break;
          }
        }
      }

      // 2. 若未在面狀區內，檢查是否緊鄰禁菸路段（10 公尺內）
      if (!warningMsg && noSmokeLineRawData && noSmokeLineRawData.features) {
        for (const line of noSmokeLineRawData.features) {
          if (line.geometry && (line.geometry.type === "LineString" || line.geometry.type === "MultiLineString")) {
            const distToLine = turf.pointToLineDistance(userPt, line, { units: "meters" });
            if (distToLine <= 10) {
              const lineName = cleanValue(line.properties["禁菸區範圍"]) || cleanValue(line.properties["Name"]) || "禁菸路段";
              warningMsg = `⚠️ 警告：您緊鄰禁菸路段「${lineName}」（距離約 ${Math.round(distToLine)} 公尺）！`;
              break;
            }
          }
        }
      }

      // 3. 尋找最近的指定吸菸區
      let nearestInfo = "";
      if (smokingRawData && smokingRawData.features.length > 0) {
        const nearest = turf.nearestPoint(userPt, smokingRawData);
        const distMeters = Math.round(turf.distance(userPt, nearest, { units: "meters" }));
        const [nLng, nLat] = nearest.geometry.coordinates;
        const np = nearest.properties || {};
        const nName = cleanValue(np["地點"]) || "指定吸菸區";
        const nRelPos = cleanValue(np["相對位置"]);
        const nOpenTime = cleanValue(np["開放時間"]);

        routeLine = L.polyline(
          [
            [userLat, userLng],
            [nLat, nLng]
          ],
          { color: "#198754", weight: 3, dashArray: "6, 8" }
        ).addTo(map);

        map.fitBounds(routeLine.getBounds(), { padding: [60, 60] });

        nearestInfo = `最近吸菸區：<strong>${nName}</strong>（約 ${distMeters} 公尺）`;
        if (nRelPos) nearestInfo += `<br/>相對位置：${nRelPos}`;
        if (nOpenTime) nearestInfo += `<br/>開放時間：${nOpenTime}`;
      }

      if (warningMsg) {
        statusBox.classList.add("warning");
        statusBox.innerHTML = `${warningMsg}<br/>${nearestInfo}`;
      } else {
        statusBox.innerHTML = `✅ 目前未在公園／校園面狀或路段禁菸區內（仍請留意周邊超商騎樓）。<br/>${nearestInfo}`;
      }
    },
    (err) => {
      statusBox.classList.add("warning");
      statusBox.innerHTML = `無法取得位置（請確認已允許瀏覽器定位權限）：${err.message}`;
    },
    { enableHighAccuracy: true }
  );
});
