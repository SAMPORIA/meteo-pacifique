// Chargement des fonds de carte (terres, frontières, lieux) et préparation pour le dessin canvas.
function collect(geom, polygons, lines) {
  if (!geom) return;
  switch (geom.type) {
    case 'Polygon': polygons.push(geom.coordinates); break;
    case 'MultiPolygon': geom.coordinates.forEach((p) => polygons.push(p)); break;
    case 'LineString': lines.push(geom.coordinates); break;
    case 'MultiLineString': geom.coordinates.forEach((l) => lines.push(l)); break;
    case 'GeometryCollection': geom.geometries.forEach((g) => collect(g, polygons, lines)); break;
    default: break;
  }
}

function pack(coords) {
  const pts = new Float32Array(coords.length * 2);
  let minX = 1e9, maxX = -1e9, minY = 1e9, maxY = -1e9;
  coords.forEach(([x, y], i) => {
    pts[i * 2] = x; pts[i * 2 + 1] = y;
    if (x < minX) minX = x; if (x > maxX) maxX = x; if (y < minY) minY = y; if (y > maxY) maxY = y;
  });
  return { pts, minX, maxX, minY, maxY };
}

export async function loadGeo(base) {
  const get = (f) => fetch(`${base}geo/${f}`).then((r) => r.json());
  const [land, places0, lieuxRows, coast, coastLoFc] = await Promise.all([get('land.json'), get('places.json'), get('lieux.json'), get('coast.json'), get('coast_lo.json')]);
  const inNC = (p) => p.x > 163.4 && p.x < 168.3 && p.y > -23.2 && p.y < -19.3;
  const places = places0.filter((p) => !inNC(p));
  const lieux = lieuxRows.map(([n, x, y, r]) => ({ n, x, y, r }));
  const rings = (fc) => {
    const polys = [], lines = [], out = [];
    fc.features.forEach((f) => collect(f.geometry, polys, lines));
    polys.forEach((p) => p.forEach((ring) => { if (ring.length > 2) out.push(pack(ring)); }));
    return out;
  };
  const coastRings = rings(coast), coastLo = rings(coastLoFc);
  return { land, places, lieux, coastRings, coastLo };
}

/** Grille de méridiens/parallèles tous les 10° pour MapLibre. */
export function graticule() {
  const features = [];
  for (let lon = 110; lon <= 250; lon += 10) {
    features.push({ type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: [[lon, -65], [lon, 25]] } });
  }
  for (let lat = -60; lat <= 20; lat += 10) {
    features.push({ type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: [[100, lat], [260, lat]] } });
  }
  return { type: 'FeatureCollection', features };
}
