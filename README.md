# 臺北市吸菸區與禁菸區空間查詢系統 (Taipei Smoking & No-Smoking WebGIS)

這是一個結合臺北市政府開放資料與即時公共自行車資訊的互動式 WebGIS 網頁地圖，協助使用者快速查詢合法指定吸菸區、避開禁菸範圍，並提供步行與 YouBike 2.0 轉乘導航。

* **網站：https://tp6bjo4m3a.github.io/Taipei_smoking_webgis/**

## ✨ 主要功能

* **空間圖層視覺化：** 整合臺北市指定吸菸區（點位）、禁菸區範圍（公園／校園面狀）、禁菸路段（人行道／街廓線段）與禁菸場所（超商騎樓等聚合點位）。
* **GPS 定位與合規檢測：** 取得目前位置並即時檢測是否位於禁菸面狀範圍或緊鄰禁菸路段。
* **雙模式路線規劃：**
  * **🚶 步行模式：** 尋找最近指定吸菸區並規劃真實行人街道動線。
  * **🚲 YouBike 模式：** 串接即時車位資料，自動媒合最近「有車可借」與「有位可還」站點，規劃三段式轉乘路線。
* **行政區篩選與手機版適配：** 支援依臺北市 12 個行政區篩選，並具備可收合式控制面板。

## 📊 資料來源

本專案使用之空間與即時資料皆來自政府資料開放平臺與公開圖資服務：

* **臺北市指定吸菸區**  
  [https://data.gov.tw/dataset/177504](https://data.gov.tw/dataset/177504)
* **臺北市禁止吸菸地圖**  
  [https://data.gov.tw/dataset/179014](https://data.gov.tw/dataset/179014)
* **YouBike 2.0 臺北市公共自行車即時資訊**  
  [https://data.gov.tw/dataset/137993](https://data.gov.tw/dataset/137993)

### 底圖與路徑規劃服務
* **底圖圖磚：** 內政部國土測繪中心（NLSC）臺灣通用電子地圖
* **路徑規劃：** OpenStreetMap Routing (OSRM Foot / Bike)

## 🛠️ 使用技術

* **地圖引擎：** Leaflet.js (Canvas 渲染) & Leaflet.markercluster
* **空間運算：** Turf.js
* **資料前處理：** QGIS (KML / CSV 轉 GeoJSON、座標系統統一為 EPSG:4326)
* **部署平台：** GitHub Pages
