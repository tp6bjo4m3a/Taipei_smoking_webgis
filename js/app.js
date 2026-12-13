// 初始化地圖（預設中心點：臺北市政府／大安信義交界）
const map = L.map("map").setView([25.0375, 121.555], 14);

// 載入淺色簡約底圖，凸顯紅綠圖層
L.tileLayer("https://{s}.basemaps.cartocdn.com/light_all/{z}/{x}/{y}{r}.png", {
  attribution: "&copy; OpenStreetMap contributors &copy; CARTO",
  maxZoom: 19
}).addTo(map);

// 儲存原始資料與圖層容器
let smokingRawData = null;
let noSmokePointRawData = null;
let noSmokePolyRawData = null;

const smokingLayerGroup = L.layerGroup().addTo(map);
const noSmokePolyLayerGroup = L.layerGroup().addTo(map);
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

// 同時載入三個 GeoJSON 檔案
Promise.all([
  fetch("data/smoking_areas.geojson").then((res) => res.json()),
  fetch("data/no_smoking_points.geojson").then((res) => res.json()),
  fetch("data/no_smoking_polygons.geojson").then((res) => res.json())
])
  .then(([smokingData, noSmokePts, noSmokePolys]) => {
    smokingRawData = smokingData;
    noSmokePointRawData = noSmokePts;
    noSmokePolyRawData = noSmokePolys;
    renderLayers("ALL");
  })
  .catch((err) => {
    console.error("GeoJSON 載入失敗，請確認檔案路徑與檔名：", err);
  });

// 依行政區渲染圖層
function renderLayers(selectedDistrict) {
  smokingLayerGroup.clearLayers();
  noSmokePolyLayerGroup.clearLayers();
  noSmokeClusterGroup.clearLayers();

  const filterByDistrict = (feature) => {
    if (selectedDistrict === "ALL") return true;
    const props = feature.properties || {};
    const district = cleanValue(props["行政區"]);
    return district.includes(selectedDistrict);
  };

  // 1. 指定吸菸區（對應屬性：行政區、地點、地址、樣態、開放時間、相對位置、照片連結、管理單位、管理單位電話、備註）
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

  // 3. 禁菸區（點位，加入聚合叢集）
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

      // 檢查是否位於面狀禁菸區內
      let inNoSmokeZone = false;
      let zoneName = "";
      if (noSmokePolyRawData && noSmokePolyRawData.features) {
        for (const poly of noSmokePolyRawData.features) {
          if (poly.geometry && turf.booleanPointInPolygon(userPt, poly)) {
            inNoSmokeZone = true;
            zoneName = cleanValue(poly.properties["禁菸區範圍"]) || cleanValue(poly.properties["Name"]) || "禁菸範圍";
            break;
          }
        }
      }

      // 尋找最近的指定吸菸區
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

      if (inNoSmokeZone) {
        statusBox.classList.add("warning");
        statusBox.innerHTML = `⚠️ 警告：您目前位於「${zoneName}」禁菸範圍內！<br/>${nearestInfo}`;
      } else {
        statusBox.innerHTML = `✅ 目前未在公園／校園面狀禁菸區內（仍請留意周邊超商騎樓）。<br/>${nearestInfo}`;
      }
    },
    (err) => {
      statusBox.classList.add("warning");
      statusBox.innerHTML = `無法取得位置（請確認已允許瀏覽器定位權限）：${err.message}`;
    },
    { enableHighAccuracy: true }
  );
});