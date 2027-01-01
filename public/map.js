// Minimap on canteen detail page
(function () {
  var el = document.getElementById("minimap");
  if (!el) return;

  var lat = parseFloat(el.dataset.lat);
  var lon = parseFloat(el.dataset.lon);
  if (isNaN(lat) || isNaN(lon)) return;

  var map = new maplibregl.Map({
    container: "minimap",
    style: "https://tiles.openfreemap.org/styles/bright",
    center: [lon, lat],
    zoom: 15,
    interactive: false,
    attributionControl: false,
  });

  new maplibregl.Marker({ color: "#3F5C39" })
    .setLngLat([lon, lat])
    .addTo(map);
})();

// Full map on /kart page
(function () {
  const el = document.getElementById("fullmap");
  if (!el) return;

  const canteens = el.dataset.canteens ? JSON.parse(decodeURIComponent(el.dataset.canteens)) : [];
  const focus = el.dataset.focus ? JSON.parse(decodeURIComponent(el.dataset.focus)) : null;
  const status = document.getElementById("map-status");
  let shown = canteens;

  const map = new maplibregl.Map({
    container: "fullmap",
    style: "https://tiles.openfreemap.org/styles/bright",
    center: focus ? [focus.lon, focus.lat] : [10.4, 63.4],
    zoom: focus ? 15 : 5,
    maxZoom: 17,
    attributionControl: true,
  });
  map.addControl(new maplibregl.NavigationControl(), "top-right");

  function toGeoJson(list) {
    return {
      type: "FeatureCollection",
      features: list.map(function (c) {
        return {
          type: "Feature",
          geometry: { type: "Point", coordinates: [c.lon, c.lat] },
          properties: { index: canteens.indexOf(c) },
        };
      }),
    };
  }

  function element(tag, className, content) {
    const node = document.createElement(tag);
    node.className = className;
    if (content) node.textContent = content;
    return node;
  }

  function reviewCount(c) {
    return c.totalReviews + " anmeldelse" + (c.totalReviews !== 1 ? "r" : "");
  }

  let popup = null;
  function closePopup() {
    if (popup) popup.remove();
    popup = null;
  }

  function openPopup(list) {
    closePopup();
    const content = element("div", "map-popup");
    list.forEach(function (c) {
      const link = element("a", "map-popup-canteen");
      link.href = "/kantine/" + encodeURIComponent(c.addressKey);
      link.append(element("span", "plate plate-" + c.level, c.score));
      const details = element("span", "map-popup-text");
      details.append(
        element("strong", "map-popup-name", c.name),
        element("span", "map-popup-address", c.place),
        element("span", "map-popup-address", reviewCount(c))
      );
      link.append(details);
      content.append(link);
    });
    popup = new maplibregl.Popup({ offset: 24, maxWidth: "300px" })
      .setLngLat([list[0].lon, list[0].lat])
      .setDOMContent(content)
      .addTo(map);
  }

  function fitTo(points) {
    const bounds = new maplibregl.LngLatBounds();
    points.forEach(function (p) { bounds.extend(p); });
    map.fitBounds(bounds, { padding: 60, maxZoom: 14 });
  }

  function pinFor(feature) {
    const props = feature.properties;
    if (!props.cluster) {
      const canteen = canteens[props.index];
      const pin = element("button", "map-pin plate plate-" + canteen.level, canteen.score);
      pin.setAttribute("aria-label", canteen.name + ", " + canteen.score + " av 5");
      pin.addEventListener("click", function (e) {
        e.stopPropagation(); // the map would close the popup again
        openPopup([canteen]);
      });
      return pin;
    }

    // Words and another shape, so the number is not mistaken for a score
    const group = element("button", "map-pin map-group", props.point_count + " kantiner");
    group.setAttribute("aria-label", props.point_count + " kantiner, zoom inn");
    group.addEventListener("click", async function (e) {
      e.stopPropagation();
      const source = map.getSource("canteens");
      const splitZoom = await source.getClusterExpansionZoom(props.cluster_id);
      const leaves = await source.getClusterLeaves(props.cluster_id, props.point_count, 0);
      const members = leaves.map(function (leaf) { return canteens[leaf.properties.index]; });
      // Canteens in the same building never come apart, so list them
      if (splitZoom > map.getMaxZoom()) return openPopup(members);

      closePopup();
      const bounds = new maplibregl.LngLatBounds();
      members.forEach(function (c) { bounds.extend([c.lon, c.lat]); });
      const camera = map.cameraForBounds(bounds, { padding: 60 });
      map.easeTo({ center: bounds.getCenter(), zoom: Math.max(splitZoom, camera ? camera.zoom : 0) });
    });
    return group;
  }

  // Pins are real buttons, so they work with a keyboard. MapLibre only does the grouping.
  let markers = {};
  function updatePins() {
    if (!map.getSource("canteens") || !map.isSourceLoaded("canteens")) return;
    const visible = {};
    map.querySourceFeatures("canteens").forEach(function (feature) {
      const props = feature.properties;
      const id = props.cluster ? "group-" + props.cluster_id : "canteen-" + props.index;
      if (visible[id]) return;
      visible[id] = markers[id] || new maplibregl.Marker({ element: pinFor(feature) })
        .setLngLat(feature.geometry.coordinates)
        .addTo(map);
    });
    Object.keys(markers).forEach(function (id) {
      if (!visible[id]) markers[id].remove();
    });
    markers = visible;
  }

  // "load" also waits for the background map, which can be slow
  map.once("style.load", function () {
    map.addSource("canteens", {
      type: "geojson", data: toGeoJson(shown), cluster: true, clusterRadius: 95, clusterMaxZoom: 17,
    });
    // A source is only loaded when a layer uses it
    map.addLayer({ id: "canteens", type: "circle", source: "canteens", paint: { "circle-opacity": 0 } });
    map.on("render", updatePins);
    if (focus) openPopup([focus]);
  });

  if (!focus && canteens.length > 1) {
    fitTo(canteens.map(function (c) { return [c.lon, c.lat]; }));
  }

  document.querySelectorAll('input[name="minRating"]').forEach(function (input) {
    input.addEventListener("change", function () {
      closePopup(); // its canteen may be filtered out
      const min = Number(input.value);
      shown = canteens.filter(function (c) { return c.rating >= min; });
      status.textContent = shown.length + (shown.length === 1 ? " kantine" : " kantiner");
      const source = map.getSource("canteens");
      if (!source) return;
      // Group numbers are reused for the new data, so old pins cannot be kept
      Object.values(markers).forEach(function (marker) { marker.remove(); });
      markers = {};
      source.setData(toGeoJson(shown));
    });
  });

  let here = null;
  document.getElementById("near-me").addEventListener("click", function () {
    if (!navigator.geolocation) {
      status.textContent = "Nettleseren kan ikke finne posisjonen din.";
      return;
    }
    status.textContent = "Finner posisjonen din…";
    navigator.geolocation.getCurrentPosition(function (position) {
      const me = new maplibregl.LngLat(position.coords.longitude, position.coords.latitude);
      if (here) here.remove();
      here = new maplibregl.Marker({ element: element("span", "map-here") }).setLngLat(me).addTo(map);

      const nearest = shown
        .map(function (c) { return { canteen: c, metres: me.distanceTo(new maplibregl.LngLat(c.lon, c.lat)) }; })
        .sort(function (a, b) { return a.metres - b.metres; })
        .slice(0, 3);
      if (nearest.length === 0) {
        status.textContent = "Ingen kantiner passer filteret.";
        return;
      }
      fitTo([[me.lng, me.lat]].concat(nearest.map(function (n) { return [n.canteen.lon, n.canteen.lat]; })));
      const metres = nearest[0].metres;
      const distance = metres < 1000
        ? Math.max(10, Math.round(metres / 10) * 10) + " m"
        : (metres / 1000).toFixed(1).replace(".", ",") + " km";
      status.textContent = "Nærmest: " + nearest[0].canteen.name + ", " + distance + " unna";
    }, function (err) {
      status.textContent = err.code === err.PERMISSION_DENIED
        ? "Gi nettleseren tilgang til posisjon for å se kantiner nær deg."
        : "Fant ikke posisjonen din. Prøv igjen.";
    }, { maximumAge: 60000, timeout: 10000 });
  });
})();
