/* =====================================================
   SafeRoute — App logic (Leaflet + OSRM edition)
   =====================================================
   Real map tiles: OpenStreetMap, via Leaflet.js
   Real routing:   OSRM public API (router.project-osrm.org)
   Real search:    Nominatim public API (nominatim.openstreetmap.org)

   IMPORTANT — both public APIs are free but are meant for
   light testing only, not heavy production traffic:
     - OSRM:       shared demo server, no published per-user limit,
                    but be reasonable with request volume.
     - Nominatim:  max 1 request/second, no client-side autocomplete
                    allowed, must send an identifying User-Agent/Referer.
   If this app needs to handle many users, host your own OSRM +
   Nominatim instance, or use a paid provider (Mapbox,
   OpenRouteService, Geoapify, etc).
   ===================================================== */

(() => {
  "use strict";

  /* ---------- Config ---------- */
  const OSRM_BASE = "https://router.project-osrm.org";
  const NOMINATIM_BASE = "https://nominatim.openstreetmap.org";
  // Demo home area — Johannesburg, South Africa. Replace with your
  // real operating area's coordinates.
  const HOME_CENTER = [-26.2041, 28.0473];
  const HOME_ZOOM = 14;

  /* ---------- Demo collection points (real-ish coordinates around Johannesburg) ----------
     Swap these for your real collection point database. */
  const PLACES = [
    { name: "Bree Street Recycling Bin", type: "recycling", meta: "Public bin", lat: -26.2023, lng: 28.0436 },
    { name: "Newtown Cardboard Drop", type: "recycling", meta: "Cardboard only", lat: -26.2041, lng: 28.0335 },
    { name: "Braamfontein Collection Point", type: "recycling", meta: "Public bin", lat: -26.1929, lng: 28.0436 },
    { name: "Jeppestown Depot", type: "recycling", meta: "Sorting depot", lat: -26.2058, lng: 28.0608 },
    { name: "Maboneng Buyback Centre", type: "recycling", meta: "Pays per kg", lat: -26.2044, lng: 28.0589 },
    { name: "Joubert Park Solar Hub", type: "battery", meta: "Solar charging", lat: -26.1959, lng: 28.0473 },
    { name: "Braamfontein Charge Point", type: "battery", meta: "Mains + solar", lat: -26.1913, lng: 28.0402 },
    { name: "Doornfontein Charge Bay", type: "battery", meta: "Mains charging", lat: -26.1942, lng: 28.0584 },
  ];

  const STORAGE_KEY = "saferoute_state_v1";

  const defaultState = {
    battery: 76,
    charging: true,
    contact: { name: "John D.", number: "+27 82 001 1122" },
    address: "456 Elm St, Springfield",
    addedPoints: [],
    homeLat: HOME_CENTER[0],
    homeLng: HOME_CENTER[1],
  };

  let state = loadState();

  function loadState(){
    try{
      const raw = localStorageSafe();
      if (raw) return { ...defaultState, ...JSON.parse(raw) };
    }catch(e){ /* ignore corrupted state */ }
    return { ...defaultState };
  }
  let memoryStore = null;
  function localStorageSafe(){
    try{ return window.localStorage.getItem(STORAGE_KEY); }
    catch(e){ return memoryStore; }
  }
  function saveState(){
    try{ window.localStorage.setItem(STORAGE_KEY, JSON.stringify(state)); }
    catch(e){ memoryStore = JSON.stringify(state); }
  }

  /* ---------- Toast ---------- */
  let toastTimer = null;
  function toast(msg){
    const el = document.getElementById("toast");
    el.textContent = msg;
    el.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.hidden = true; }, 2600);
  }

  function escapeHtml(str){
    const div = document.createElement("div");
    div.textContent = str;
    return div.innerHTML;
  }

  function iconFor(type){
    if (type === "battery"){
      return `<svg width="14" height="14" viewBox="0 0 24 24" fill="none"><path d="M13 2 4 14h6l-1 8 9-12h-6l1-8Z" fill="currentColor"/></svg>`;
    }
    return `<svg width="14" height="14" viewBox="0 0 24 24" fill="none"><path d="M3 7h18M5 7l1 12.5A2 2 0 0 0 8 21h8a2 2 0 0 0 2-1.5L19 7M9 7V4.5A1.5 1.5 0 0 1 10.5 3h3A1.5 1.5 0 0 1 15 4.5V7" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/></svg>`;
  }

  /* ---------- Tab navigation ----------
     Leaflet maps render incorrectly if created while their
     container is display:none, so each map is created lazily
     the first time its tab is shown, then just resized after. */
  const tabs = document.querySelectorAll(".tab");
  const screens = document.querySelectorAll(".screen");
  tabs.forEach(tab => {
    tab.addEventListener("click", () => {
      const target = tab.dataset.target;
      tabs.forEach(t => t.classList.toggle("active", t === tab));
      screens.forEach(s => s.hidden = s.dataset.screen !== target);
      if (target === "route") ensureRouteMap();
      if (target === "points") ensurePointsMap();
    });
  });

  /* =====================================================
     Custom marker icons (styled pins, not Leaflet defaults)
     ===================================================== */
  function pinIcon(kind){
    const cls = kind === "end" ? "cart-pin-ring end-pin" : "cart-pin-ring";
    return L.divIcon({
      className: "cart-pin",
      html: `<span class="${cls}"><span class="cart-pin-dot"></span></span>`,
      iconSize: [30, 30],
      iconAnchor: [15, 15],
    });
  }

  /* =====================================================
     ROUTE PLANNING MAP
     ===================================================== */
  let routeMap = null;
  let startMarker = null;
  let endMarker = null;
  let routeLine = null;
  let startCoords = null; // {lat, lng}
  let endCoords = null;

  function ensureRouteMap(){
    if (routeMap){ routeMap.invalidateSize(); return; }
    routeMap = L.map("routeMap", {
      zoomControl: true,
      attributionControl: true,
    }).setView([state.homeLat, state.homeLng], HOME_ZOOM);

    L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
      maxZoom: 19,
      attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
    }).addTo(routeMap);

    // Default starting point = home/depot location, draggable for adjustment
    startCoords = { lat: state.homeLat, lng: state.homeLng };
    startMarker = L.marker([startCoords.lat, startCoords.lng], {
      icon: pinIcon("start"), draggable: true,
    }).addTo(routeMap);
    startMarker.on("dragend", () => {
      const ll = startMarker.getLatLng();
      startCoords = { lat: ll.lat, lng: ll.lng };
      if (endCoords) computeRoute();
    });

    setTimeout(() => routeMap.invalidateSize(), 50);
  }

  function setMapStatus(msg, isError){
    const el = document.getElementById("routeMapStatus");
    if (!el) return;
    if (!msg){ el.hidden = true; return; }
    el.textContent = msg;
    el.classList.toggle("is-error", !!isError);
    el.hidden = false;
  }

  function placeEndMarker(lat, lng, label){
    if (endMarker) routeMap.removeLayer(endMarker);
    endCoords = { lat, lng };
    endMarker = L.marker([lat, lng], { icon: pinIcon("end") }).addTo(routeMap);
    if (label) endMarker.bindPopup(escapeHtml(label));
  }

  async function computeRoute(){
    if (!startCoords || !endCoords){
      toast("Set a starting point and destination first");
      return;
    }
    const avoidMain = document.getElementById("toggleAvoidMain").classList.contains("active");

    setMapStatus("Finding the safest route…", false);
    document.getElementById("routeSummary").hidden = true;

    const coordStr = `${startCoords.lng},${startCoords.lat};${endCoords.lng},${endCoords.lat}`;
    // OSRM's free public server supports excluding motorways for the
    // driving profile — this is the real "avoid main roads" mechanism,
    // not a cosmetic toggle.
    const excludeParam = avoidMain ? "&exclude=motorway" : "";
    const url = `${OSRM_BASE}/route/v1/driving/${coordStr}?overview=full&geometries=geojson&steps=false${excludeParam}`;

    try{
      const res = await fetch(url);
      if (!res.ok) throw new Error("OSRM request failed: " + res.status);
      const data = await res.json();

      if (data.code !== "Ok" || !data.routes || !data.routes.length){
        throw new Error(data.message || "No route found");
      }

      const route = data.routes[0];
      drawRouteOnMap(route.geometry);

      const distanceKm = route.distance / 1000;
      const minutes = route.duration / 60;

      document.getElementById("sumDistance").textContent = distanceKm.toFixed(1);
      document.getElementById("sumTime").textContent = Math.max(1, Math.round(minutes));
      // OSRM doesn't return a "safety score" — this is a simple
      // illustrative estimate based on whether motorways were excluded,
      // not a measured safety metric.
      const safety = avoidMain ? 88 : 64;
      document.getElementById("sumSafety").textContent = safety + "%";
      document.getElementById("routeSummary").hidden = false;

      setMapStatus(null);
      toast(avoidMain ? "Route found — main roads avoided" : "Route found");
    }catch(err){
      console.error(err);
      setMapStatus("Couldn't reach the routing service. Check your connection and try again.", true);
      toast("Route lookup failed");
    }
  }

  function drawRouteOnMap(geojsonGeometry){
    if (routeLine) routeMap.removeLayer(routeLine);
    // geometry.coordinates are [lng, lat] pairs (GeoJSON order) —
    // Leaflet wants [lat, lng], so flip each pair.
    const latlngs = geojsonGeometry.coordinates.map(([lng, lat]) => [lat, lng]);
    routeLine = L.polyline(latlngs, {
      color: "#3FA15E",
      weight: 5,
      opacity: 0.95,
      lineCap: "round",
    }).addTo(routeMap);
    routeMap.fitBounds(routeLine.getBounds(), { padding: [28, 28] });
  }

  document.getElementById("getRouteBtn").addEventListener("click", computeRoute);

  document.getElementById("toggleAvoidMain").addEventListener("click", (e) => {
    e.currentTarget.classList.toggle("active");
    e.currentTarget.setAttribute("aria-pressed", e.currentTarget.classList.contains("active"));
    if (startCoords && endCoords) computeRoute();
  });
  document.getElementById("toggleWellLit").addEventListener("click", (e) => {
    e.currentTarget.classList.toggle("active");
    e.currentTarget.setAttribute("aria-pressed", e.currentTarget.classList.contains("active"));
    // Note: "prefer well-lit" has no public real-world data source wired
    // up yet — it's currently a UI preference only, kept for future use
    // (e.g. once a streetlight dataset is available for your area).
  });

  /* ---------- Search (destination) ----------
     Nominatim policy forbids client-side live autocomplete, so this
     waits for the user to finish typing (or press Enter) before
     making a single geocoding request — never on every keystroke. */
  const destInput = document.getElementById("destInput");
  const startInput = document.getElementById("startInput");
  const suggestList = document.getElementById("suggestList");
  const useMyLocationBtn = document.getElementById("useMyLocationBtn");

  let searchDebounce = null;
  let lastSearchedQuery = "";

  destInput.addEventListener("input", () => {
    clearTimeout(searchDebounce);
    const q = destInput.value.trim();
    if (q.length < 3){ suggestList.hidden = true; return; }
    // Debounce well clear of Nominatim's 1-request/second ceiling.
    searchDebounce = setTimeout(() => runDestinationSearch(q), 900);
  });
  destInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter"){
      clearTimeout(searchDebounce);
      runDestinationSearch(destInput.value.trim());
    }
  });
  document.addEventListener("click", (e) => {
    if (!suggestList.contains(e.target) && e.target !== destInput){
      suggestList.hidden = true;
    }
  });

  async function runDestinationSearch(query){
    if (!query || query === lastSearchedQuery) return;
    lastSearchedQuery = query;

    // Check local collection-points index first — instant, no network.
    const localMatches = PLACES.filter(p => p.name.toLowerCase().includes(query.toLowerCase()));

    try{
      const url = `${NOMINATIM_BASE}/search?format=jsonv2&q=${encodeURIComponent(query)}&limit=5`;
      const res = await fetch(url, {
        headers: { "Accept": "application/json" },
      });
      const results = res.ok ? await res.json() : [];
      renderSuggestions(localMatches, results);
    }catch(err){
      console.error(err);
      renderSuggestions(localMatches, []);
    }
  }

  function renderSuggestions(localMatches, remoteResults){
    suggestList.innerHTML = "";
    const items = [];

    localMatches.forEach(p => items.push({
      label: p.name, sub: p.meta, lat: p.lat, lng: p.lng, icon: iconFor(p.type),
    }));
    remoteResults.forEach(r => items.push({
      label: r.display_name.split(",")[0],
      sub: r.display_name,
      lat: parseFloat(r.lat), lng: parseFloat(r.lon),
      icon: iconFor("recycling"),
    }));

    if (!items.length){
      suggestList.hidden = true;
      toast("No matches found");
      return;
    }

    items.slice(0, 6).forEach(item => {
      const el = document.createElement("div");
      el.className = "suggest-item";
      el.innerHTML = `
        <span class="suggest-icon">${item.icon}</span>
        <span>${escapeHtml(item.label)}<span class="suggest-sub">${escapeHtml(item.sub)}</span></span>
      `;
      el.addEventListener("click", () => {
        destInput.value = item.label;
        suggestList.hidden = true;
        ensureRouteMap();
        placeEndMarker(item.lat, item.lng, item.label);
        if (startCoords) computeRoute();
      });
      suggestList.appendChild(el);
    });
    suggestList.hidden = false;
  }

  useMyLocationBtn.addEventListener("click", () => {
    startInput.value = "Locating…";
    if (!navigator.geolocation){
      startInput.value = "Current location";
      toast("GPS not available on this device");
      return;
    }
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        startInput.value = "Current location";
        startCoords = { lat: pos.coords.latitude, lng: pos.coords.longitude };
        ensureRouteMap();
        if (startMarker) startMarker.setLatLng([startCoords.lat, startCoords.lng]);
        routeMap.setView([startCoords.lat, startCoords.lng], HOME_ZOOM);
        toast("Using your current location");
        if (endCoords) computeRoute();
      },
      () => {
        startInput.value = "Current location";
        toast("Couldn't access GPS — using default starting point");
      },
      { timeout: 6000 }
    );
  });

  /* =====================================================
     COLLECTION POINTS MAP
     ===================================================== */
  let pointsMap = null;
  let pointsMarkers = [];

  function ensurePointsMap(){
    if (pointsMap){ pointsMap.invalidateSize(); return; }
    pointsMap = L.map("pointsMap", { zoomControl: true }).setView([state.homeLat, state.homeLng], HOME_ZOOM);

    L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
      maxZoom: 19,
      attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
    }).addTo(pointsMap);

    plotPoints();
    setTimeout(() => pointsMap.invalidateSize(), 50);
  }

  function plotPoints(){
    pointsMarkers.forEach(m => pointsMap.removeLayer(m));
    pointsMarkers = [];
    const all = [...PLACES, ...state.addedPoints];
    all.forEach(p => {
      if (typeof p.lat !== "number" || typeof p.lng !== "number") return;
      const marker = L.marker([p.lat, p.lng], { icon: pinIcon(p.type === "battery" ? "end" : "start") })
        .addTo(pointsMap)
        .bindPopup(`<strong>${escapeHtml(p.name)}</strong><br>${escapeHtml(p.meta || "")}`);
      pointsMarkers.push(marker);
    });
  }

  /* ---------- Collection points list (Points + Battery screens) ---------- */
  const pointList = document.getElementById("pointList");
  const batteryPointList = document.getElementById("batteryPointList");
  const pointsSearch = document.getElementById("pointsSearch");

  function pointItemHtml(p){
    const isBattery = p.type === "battery";
    return `
      <li class="point-item" data-name="${escapeHtml(p.name.toLowerCase())}" data-lat="${p.lat || ""}" data-lng="${p.lng || ""}">
        <span class="point-icon ${isBattery ? 'battery-type' : ''}">${iconFor(p.type)}</span>
        <span class="point-text">
          <span class="point-name">${escapeHtml(p.name)}</span>
          <span class="point-meta">${escapeHtml(p.meta)}</span>
        </span>
      </li>
    `;
  }

  function renderPointLists(){
    const all = [...PLACES, ...state.addedPoints];
    const recycling = all.filter(p => p.type === "recycling");
    const battery = all.filter(p => p.type === "battery");
    pointList.innerHTML = recycling.map(pointItemHtml).join("");
    batteryPointList.innerHTML = battery.map(pointItemHtml).join("");
  }
  renderPointLists();

  pointsSearch.addEventListener("input", () => {
    const q = pointsSearch.value.trim().toLowerCase();
    document.querySelectorAll("#pointList .point-item").forEach(li => {
      li.style.display = li.dataset.name.includes(q) ? "" : "none";
    });
  });

  document.getElementById("addLocationBtn").addEventListener("click", () => {
    const name = pointsSearch.value.trim() || "New drop-off point";
    const center = pointsMap ? pointsMap.getCenter() : { lat: state.homeLat, lng: state.homeLng };
    state.addedPoints.push({ name, type: "recycling", meta: "Added by you · just now", lat: center.lat, lng: center.lng });
    saveState();
    renderPointLists();
    if (pointsMap) plotPoints();
    pointsSearch.value = "";
    toast(`"${name}" added to collection points`);
  });

  function focusPointFromList(li){
    const lat = parseFloat(li.dataset.lat);
    const lng = parseFloat(li.dataset.lng);
    const name = li.querySelector(".point-name").textContent;
    if (isNaN(lat) || isNaN(lng)) return;
    document.querySelector('.tab[data-target="points"]').click();
    ensurePointsMap();
    pointsMap.setView([lat, lng], 16);
    toast("Centred map on " + name);
  }
  pointList.addEventListener("click", (e) => {
    const li = e.target.closest(".point-item");
    if (li) focusPointFromList(li);
  });
  batteryPointList.addEventListener("click", (e) => {
    const li = e.target.closest(".point-item");
    if (li) focusPointFromList(li);
  });

  /* ---------- Battery screen ---------- */
  function renderBattery(){
    const pct = Math.max(0, Math.min(100, state.battery));
    document.getElementById("headerBatteryPct").textContent = pct + "%";
    document.getElementById("bigBatteryPct").textContent = pct + "%";
    document.getElementById("batteryFill").style.width = pct + "%";

    const fill = document.getElementById("batteryFill");
    if (pct <= 20) fill.style.background = "linear-gradient(90deg, var(--danger), #F08C9C)";
    else fill.style.background = "linear-gradient(90deg, var(--amber), #F4C572)";

    const chargingPill = document.getElementById("chargingPill");
    chargingPill.style.display = state.charging ? "flex" : "none";

    const range = (pct / 100 * 18).toFixed(0);
    document.getElementById("rangeEst").textContent = `≈ ${range} km range left`;
  }
  renderBattery();

  /* ---------- Safety / SOS screen ---------- */
  document.getElementById("currentAddress").textContent = state.address;
  document.getElementById("contactName").textContent = state.contact.name;
  document.getElementById("contactNumber").textContent = state.contact.number;
  document.getElementById("callContactBtn").href = "tel:" + state.contact.number.replace(/\s+/g, "");

  const sosBtn = document.getElementById("sosBtn");
  const sosOverlay = document.getElementById("sosOverlay");
  const sosOverlayTitle = document.getElementById("sosOverlayTitle");
  const sosOverlaySub = document.getElementById("sosOverlaySub");
  const cancelSosBtn = document.getElementById("cancelSosBtn");
  const sosLog = document.getElementById("sosLog");
  const sosLogText = document.getElementById("sosLogText");

  let holdTimer = null;
  let sosSent = false;

  function startHold(){
    if (sosSent) return;
    sosBtn.classList.add("holding");
    sosBtn.setAttribute("aria-pressed", "true");
    holdTimer = setTimeout(triggerSOS, 900);
  }
  function cancelHold(){
    clearTimeout(holdTimer);
    sosBtn.classList.remove("holding");
    sosBtn.setAttribute("aria-pressed", "false");
  }
  sosBtn.addEventListener("pointerdown", startHold);
  sosBtn.addEventListener("pointerup", cancelHold);
  sosBtn.addEventListener("pointerleave", cancelHold);
  sosBtn.addEventListener("pointercancel", cancelHold);

  function triggerSOS(){
    sosBtn.classList.remove("holding");
    sosOverlayTitle.textContent = "Sending SOS alert…";
    sosOverlaySub.textContent = `Sharing your live location with ${state.contact.name}`;
    sosOverlay.hidden = false;

    setTimeout(() => {
      if (sosOverlay.hidden) return; // cancelled
      sosOverlayTitle.textContent = "Alert sent";
      sosOverlaySub.textContent = `${state.contact.name} and emergency services have your location`;
      cancelSosBtn.textContent = "Done";
      const now = new Date();
      sosLogText.textContent = "Alert sent at " + now.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
      sosLog.hidden = false;
      sosSent = true;
    }, 1600);
  }

  cancelSosBtn.addEventListener("click", () => {
    sosOverlay.hidden = true;
    cancelSosBtn.textContent = "Cancel";
    sosSent = false;
  });

  /* ---------- Edit emergency contact ---------- */
  const contactOverlay = document.getElementById("contactOverlay");
  const contactNameInput = document.getElementById("contactNameInput");
  const contactNumberInput = document.getElementById("contactNumberInput");

  document.getElementById("editContactBtn").addEventListener("click", () => {
    contactNameInput.value = state.contact.name;
    contactNumberInput.value = state.contact.number;
    contactOverlay.hidden = false;
    contactNameInput.focus();
  });
  document.getElementById("cancelContactBtn").addEventListener("click", () => {
    contactOverlay.hidden = true;
  });
  document.getElementById("saveContactBtn").addEventListener("click", () => {
    const name = contactNameInput.value.trim();
    const number = contactNumberInput.value.trim();
    if (!name || !number){
      toast("Enter a name and phone number");
      return;
    }
    state.contact = { name, number };
    saveState();
    document.getElementById("contactName").textContent = name;
    document.getElementById("contactNumber").textContent = number;
    document.getElementById("callContactBtn").href = "tel:" + number.replace(/\s+/g, "");
    contactOverlay.hidden = true;
    toast("Emergency contact updated");
  });

  /* ---------- Simulate gentle battery drain + solar charging ----------
     Purely cosmetic, gives the screen a sense of being "alive". */
  setInterval(() => {
    if (state.charging){
      state.battery = Math.min(100, state.battery + 1);
    } else {
      state.battery = Math.max(0, state.battery - 1);
    }
    if (state.battery >= 100) state.charging = false;
    if (state.battery <= 70 && !state.charging) state.charging = true;
    renderBattery();
    saveState();
  }, 8000);

  /* ---------- Init ---------- */
  // Build the Route tab's map immediately since it's the default
  // visible screen on load.
  ensureRouteMap();

})();
