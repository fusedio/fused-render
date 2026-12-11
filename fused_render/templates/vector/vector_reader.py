"""Map preview reader for fused-render: vector files, H3 cell tables and rasters.

OGR formats are read with pyogrio/GDAL; Parquet with pyarrow, its geometry taken from
GeoParquet metadata, a WKB or WKT column, an H3 cell column or lon/lat columns; rasters
with rasterio, drawn as Web Mercator PNG tiles. A file is a local path, an http(s) URL
read with range requests, or a public s3:// or gs:// address. Vector output is EPSG:4326
with schema/CRS/bounds metadata and an attribute-table preview; multi-layer sources get a
`_layer` column.
"""
import base64
import contextlib
import functools
import hashlib
import io
import json
import math
import os
import queue
import re
import shutil
import struct
import tempfile
import threading
import urllib.request
import zlib
from concurrent.futures import ThreadPoolExecutor

import truststore

try:
    # A bounded retry on Windows, where a reader or antivirus holding the
    # target makes os.replace fail; plain os.replace elsewhere. An exported
    # app ships without templates/shared/ and keeps os.replace.
    from platutil import replace as _replace  # noqa: E402
except ModuleNotFoundError as exc:
    if exc.name != "platutil":
        raise
    _replace = os.replace

os.environ.update(GDAL_SKIP="OGR_VRT", GDAL_VRT_ENABLE_RAWRASTERBAND="NO")
truststore.inject_into_ssl()

import geopandas as gpd
import h3.api.numpy_int as h3
import numpy as np
import pyarrow as pa
import pyarrow.csv as pacsv
import pyarrow.parquet as pq
import pyogrio
import rasterio
import shapely
from geopandas.io.arrow import _arrow_to_geopandas
from rasterio.enums import ColorInterp, Resampling
from rasterio.transform import Affine
from rasterio.warp import reproject, transform, transform_bounds
from rasterio.windows import Window

CHUNK_COORDS = 1_000_000
WHOLE = 32 << 20
WHOLE_EXTS = {"parquet", "geoparquet", "gpkg", "fgb", "geojson", "json", "topojson", "csv", "tsv", "kml", "kmz", "gpx", "zip", "shp"}
FIRST_CHUNK = 20_000
BLOCK = 10_000
TILE = 256
MERC = 20037508.342789244
H3_NAMES = ("h3", "hex", "h3_index", "h3index", "h3_cell", "cell", "cell_id", "hex_id", "h3_id", "index")
LON_NAMES = ("lon", "lng", "long", "longitude", "x", "xcoord", "x_coord")
LAT_NAMES = ("lat", "latitude", "y", "ycoord", "y_coord")
WKB_NAMES = ("geometry", "geom", "wkb", "wkb_geometry", "geometry_wkb", "geom_wkb", "the_geom", "shape")
WKT_NAMES = ("wkt", "geometry", "geom", "the_geom", "geometry_wkt")
RASTERS = ("tif", "tiff", "jp2", "vrt", "img", "asc")
OGR_EXTS = ("shp", "geojson", "json", "geojsonl", "geojsons", "gpkg", "kml", "kmz", "fgb", "gml", "gpx", "csv", "tsv",
            "topojson", "dxf", "tab")
CSV_OPTIONS = {"X_POSSIBLE_NAMES": ",".join(LON_NAMES), "Y_POSSIBLE_NAMES": ",".join(LAT_NAMES),
               "GEOM_POSSIBLE_NAMES": ",".join(WKT_NAMES), "AUTODETECT_TYPE": "YES"}
GDAL_HTTP = {"GDAL_DISABLE_READDIR_ON_OPEN": "EMPTY_DIR",
             "CPL_VSIL_CURL_CHUNK_SIZE": str(1 << 20),
             "CPL_VSIL_CURL_CACHE_SIZE": str(256 << 20),
             "GDAL_HTTP_MAX_RETRY": "3", "GDAL_HTTP_RETRY_DELAY": "0.5"}
CMAPS = {"viridis": "440154 482878 3e4989 31688e 26828e 1f9e89 35b779 6ece58 b5de2b fde725",
         "magma": "000004 180f3d 440f76 721f81 9e2f7f cd4071 f1605d fd9668 feca8d fcfdbf",
         "terrain": "333399 0294fa 24d36d bbe57e fefe98 b8a589 8c6c62 bfa9a4 fefefe",
         "spectral": "9e0142 d53e4f f46d43 fdae61 fee08b e6f598 abdda4 66c2a5 3288bd 5e4fa2",
         "gray": "000000 ffffff"}
CATS = "e4572e 2e86ab f3a712 4c956c 8e44ad d7263d 1b998b c5832b 3d5a80 ef476f 6a994e 577590".split()
_CAT_RGB = np.array([[int(c[i:i + 2], 16) for i in (0, 2, 4)] + [255] for c in CATS], np.uint8)
KINDS = {k.upper(): k for k in ("Point", "LineString", "Polygon", "MultiPoint", "MultiLineString", "MultiPolygon")}
NAMES = {*KINDS.values(), "GeometryCollection"}
_lock, _fetching, _remote = threading.Lock(), {}, {}
_POOL = ThreadPoolExecutor(8)


class NoRanges(OSError):
    pass


class NotVector(ValueError):
    def __init__(self, message, options=()):
        super().__init__(message)
        self.options = list(options)


def _url(file):
    scheme, _, rest = file.partition("://")
    bucket, _, key = rest.partition("/")
    return {"s3": f"https://{bucket}.s3.amazonaws.com/{key}",
            "gs": f"https://storage.googleapis.com/{rest}"}.get(scheme.lower(), file)


def _get(url, rng):
    req = urllib.request.Request(url, headers={"Range": "bytes=" + rng})
    with urllib.request.urlopen(req, timeout=60) as r:
        if r.status != 206:
            raise NoRanges(f"the server ignored a byte range (HTTP {r.status})")
        return r.read(), int(r.headers["Content-Range"].rsplit("/", 1)[1])


def _size(path):
    try:
        if "://" in path:
            return _get(path, "0-0")[1]
        return sum(os.path.getsize(os.path.join(d, f)) for d, _, fs in os.walk(path) for f in fs) \
            if os.path.isdir(path) else os.path.getsize(path)
    except Exception:  # noqa: BLE001
        return 0


class _Ranged(io.RawIOBase):
    def __init__(self, url, head=None):
        self.url, self.pos = url, 0
        self.tail, self.size = head or _get(url, "-65536")

    def readable(self):
        return True

    def seek(self, offset, whence=0):
        self.pos = (0, self.pos, self.size)[whence] + offset
        return self.pos

    def readinto(self, b):
        a, z = self.pos, min(self.pos + len(b), self.size)
        t = self.size - len(self.tail)
        data = (b"" if a >= z else self.tail[a - t:z - t] if a >= t
                else _get(self.url, f"{a}-{z - 1}")[0])
        b[:len(data)] = data
        self.pos += len(data)
        return len(data)


def _safe(v, cell=False):
    if isinstance(v, float):
        return v if math.isfinite(v) else None
    if isinstance(v, int) and not isinstance(v, bool) and (cell or abs(v) >= 1 << 53):
        return format(v, "x") if cell else str(v)
    if v is None or isinstance(v, (bool, int, str)):
        return v
    return json.dumps(v, default=str) if isinstance(v, (dict, list)) else str(v)


def _records(table, tag=None, layer=None, cell=None):
    return [{**({tag: layer} if tag else {}), **{k: _safe(v, k == cell) for k, v in r.items()}}
            for r in table.to_pylist()]


def _is_lonlat(crs):
    return not crs or crs.to_epsg() == 4326 or crs.equals("OGC:CRS84")


def _union(boxes):
    boxes = [b for b in boxes if b is not None and np.isfinite(b).all()]
    return [float(f(b[i] for b in boxes)) for i, f in enumerate((min, min, max, max))] if boxes else None


def _b64(values, dtype):
    return base64.b64encode(np.ascontiguousarray(values, dtype=dtype).tobytes()).decode("ascii")


def _encode(geoms, ids):
    kind, size = shapely.get_type_id(geoms), shapely.get_num_coordinates(geoms)
    drawn = (kind >= 0) & ~shapely.is_empty(geoms)
    parts = []
    for family in ((3, 6), (1, 5), (0, 4)):
        sel = drawn & np.isin(kind, family)
        if sel.any():
            gtype, coords, offsets = shapely.to_ragged_array(geoms[sel], include_z=False)
            parts.append({"kind": KINDS[gtype.name], "ids": _b64(ids[sel], "<u4"), "vertices": int(size[sel].sum()),
                          "coords": _b64(coords, "<f8"), "offsets": [_b64(o, "<i4") for o in offsets]})
    rest = drawn & ~np.isin(kind, (0, 1, 3, 4, 5, 6))
    if rest.any():
        parts.append({"kind": "geojson", "ids": _b64(ids[rest], "<u4"), "vertices": int(size[rest].sum()),
                      "geoms": shapely.to_geojson(geoms[rest]).tolist()})
    return parts


def _cell(v):
    try:
        v = int(v, 16) if isinstance(v, (str, bytes)) and 8 <= len(v.strip()) <= 16 else int(v)
    except (TypeError, ValueError):
        return 0
    return v if 0 < v < 1 << 63 and h3.is_valid_cell(v) else 0


def _cells(column):
    if pa.types.is_integer(column.type):
        return np.asarray(column.fill_null(0).cast(pa.int64(), safe=False)).view(np.uint64)
    return np.fromiter(map(_cell, column.to_pylist()), np.uint64, len(column))


def _hexes(cells):
    out, groups = np.full(len(cells), None, dtype=object), {}
    for i, c in enumerate(cells.tolist()):
        if c and h3.is_valid_cell(c):
            ring = h3.cell_to_boundary(c)
            groups.setdefault(len(ring), []).append((i, ring))
    for items in groups.values():
        idx, rings = zip(*items)
        xy = np.asarray(rings, dtype="f8")[:, :, ::-1].copy()
        lon = xy[:, :, 0]
        wrap = (lon.max(1) - lon.min(1) > 180)[:, None] & (lon < 0)
        lon[wrap] += 360
        out[list(idx)] = shapely.polygons(np.concatenate([xy, xy[:, :1]], axis=1))
    return out


def _h3_columns(pf, cands):
    md = pf.metadata
    leaf = {md.schema.column(j).path: j for j in range(md.num_columns)}
    rank = lambda n: H3_NAMES.index(n.lower()) if n.lower() in H3_NAMES else len(H3_NAMES)
    sample, proven = [], set()
    for name in cands:
        chunks = [md.row_group(i).column(leaf[name]) for i in range(md.num_row_groups)]
        stats = [c.statistics for c in chunks]
        if chunks and all(s is not None and s.has_min_max for s in stats):
            ends = [bool(_cell(v)) for s in stats for v in (s.min, s.max)]
            if all(ends):
                proven.add(name)
            if all(ends) or rank(name) < len(H3_NAMES) and any(ends):
                sample.append(name)
        elif chunks and chunks[0].total_uncompressed_size <= 64 * max(chunks[0].num_values, 64):
            sample.append(name)
    batch = next(pf.iter_batches(batch_size=64, columns=sample), None) if sample else None
    if batch is None:
        return []
    cells = {n: np.fromiter(map(_cell, batch.column(n).to_pylist()), np.uint64, len(batch)) for n in sample}
    seen = {n: len(batch) - batch.column(n).null_count for n in sample}
    kept = [n for n in sample if np.count_nonzero(cells[n]) * 10 >= seen[n] * 9 and (seen[n] or n in proven)]
    res = {n: h3.get_resolution(int(cells[n][cells[n] > 0][0])) for n in kept if seen[n]}

    def parent(p):
        if p not in res:
            return False
        for q in res:
            pairs = [(int(f), int(c)) for f, c in zip(cells[q], cells[p]) if f and c]
            if res[q] > res[p] and pairs and all(h3.get_resolution(f) > res[p] and h3.cell_to_parent(f, res[p]) == c
                                                 for f, c in pairs):
                return True
        return False
    return sorted((n for n in kept if not parent(n)), key=rank)


def _geometries(pf, geo):
    schema = pf.schema_arrow
    kind = {f.name: f.type for f in schema}
    binary = lambda n: pa.types.is_binary(kind[n]) or pa.types.is_large_binary(kind[n])
    text = lambda n: pa.types.is_string(kind[n]) or pa.types.is_large_string(kind[n])
    number = lambda n: pa.types.is_floating(kind[n]) or pa.types.is_integer(kind[n]) or pa.types.is_decimal(kind[n])
    named = lambda names, ok: sorted((n for n in kind if n.lower() in names and ok(n)), key=lambda n: names.index(n.lower()))
    cands = [n for n in kind if pa.types.is_integer(kind[n]) or text(n) or binary(n)]
    primary = geo.get("primary_column")
    x, y = (next(iter(named(names, number)), None) for names in (LON_NAMES, LAT_NAMES))
    found = ([f"geo:{primary}"] if primary in kind else []) + \
        [f"wkb:{n}" for n in named(WKB_NAMES, binary) if n != primary] + \
        [f"wkt:{n}" for n in named(WKT_NAMES, text)] + \
        [f"h3:{n}" for n in _h3_columns(pf, cands)] + ([f"xy:{x},{y}"] if x and y else [])
    guesses = [f"h3:{n}" for n in cands if f"h3:{n}" not in found]
    return found, guesses


class _Source:
    kind = "vector"
    cursor = (-1, None, None)

    def take(self, start, n):
        (pos, held, blocks), self.cursor, self.stop = self.cursor, _Source.cursor, start + n
        if pos != start:
            held, blocks = np.empty(0, dtype=object), self.blocks(start)
        parts, rows, coords = [held], len(held), shapely.get_num_coordinates(held).sum()
        while rows < n and coords <= CHUNK_COORDS and (block := next(blocks, None)) is not None:
            parts.append(block)
            rows, coords = rows + len(block), coords + shapely.get_num_coordinates(block).sum()
        geoms = np.concatenate(parts)
        over = np.flatnonzero(np.cumsum(shapely.get_num_coordinates(geoms[:n])) > CHUNK_COORDS)
        k = max(1, int(over[0])) if len(over) else min(n, len(geoms))
        self.cursor = (start + k, geoms[k:], blocks)
        return geoms[:k]


class _Parquet(_Source):
    def __init__(self, file, geom=""):
        handle = _Ranged(file) if "://" in file else file
        self.pf = pq.ParquetFile(handle, pre_buffer=True)
        opener = lambda: _Ranged(file, (handle.tail, handle.size)) if "://" in file else file
        schema, md = self.pf.schema_arrow, self.pf.metadata
        self.geo = json.loads((schema.metadata or {}).get(b"geo") or (md.metadata or {}).get(b"geo") or "{}")
        found, guesses = _geometries(self.pf, self.geo)
        self.geom = geom if geom in found + guesses else next(iter(found), None)
        if not self.geom:
            raise NotVector("No geometry found: no GeoParquet metadata and no WKB, WKT, H3 or "
                            "lon/lat column. Pick a column holding H3 cells:", guesses)
        self.mode, cols = self.geom.split(":", 1)
        self.cols = cols.split(",") if self.mode == "xy" else [cols]
        self.cell = self.cols[0] if self.mode == "h3" else None
        meta = self.geo["columns"][self.cols[0]] if self.mode == "geo" else {}
        skip = {self.cols[0], *(v[0] for v in meta.get("covering", {}).get("bbox", {}).values())} if self.mode == "geo" else set()
        self.attrs = [f.name for f in schema if f.name not in skip
                      and not (pa.types.is_binary(f.type) or pa.types.is_large_binary(f.type))]
        self.ends = np.cumsum([md.row_group(i).num_rows for i in range(md.num_row_groups)])
        self.group = functools.lru_cache(8)(lambda i, cols: _POOL.submit(
            lambda: pq.ParquetFile(opener(), metadata=md, pre_buffer=True).read_row_group(i, columns=list(cols))))
        self.count = md.num_rows
        self.crs = (_arrow_to_geopandas(schema.empty_table().select(self.cols), self.geo).crs
                    if self.mode == "geo" else gpd.GeoSeries([], crs=4326).crs)
        self.lonlat = _is_lonlat(self.crs)
        types = {"geo": [t for t in meta.get("geometry_types") or [] if t.split(" ")[0] in NAMES],
                 "h3": ["Polygon"], "xy": ["Point"]}.get(self.mode, [])
        self.info = {"layers": [], "geometry_types": types, "native_bounds": None,
                     "geometry": self.geom, "geometry_options": found + [g for g in guesses if g == self.geom or not found],
                     "schema": [{"name": f.name, "dtype": str(f.type)} for f in schema if f.name in self.attrs]}
        if self.mode == "h3":
            cells = [c for c in _cells(self._rows(0, min(self.count, 1000), self.cols).column(0).combine_chunks()).tolist()
                     if c and h3.is_valid_cell(c)]
            self.info["h3_resolution"] = h3.get_resolution(cells[0]) if cells else None

    def _rows(self, start, stop, columns):
        if stop <= start:
            return self.pf.schema_arrow.empty_table().select(columns)
        a, b = np.searchsorted(self.ends, [start, stop - 1], side="right")
        base = int(self.ends[a - 1]) if a else 0
        groups = [self.group(i, tuple(columns)) for i in range(a, b + 1)]
        return pa.concat_tables([self._result(g) for g in groups]).slice(start - base, stop - start)

    def _result(self, future):
        try:
            return future.result()
        except Exception:
            self.group.cache_clear()
            raise

    def _geoms(self, table):
        col = table.column(0)
        if self.mode == "geo":
            gs = _arrow_to_geopandas(table, self.geo).geometry
            return (gs if self.lonlat else gs.to_crs(4326)).to_numpy()
        if self.mode == "h3":
            return _hexes(_cells(col.combine_chunks()))
        if self.mode == "xy":
            x, y = (np.asarray(c.cast(pa.float64()).fill_null(np.nan)) for c in table.columns)
            g = shapely.points(x, y)
            g[~((np.abs(x) <= 180) & (np.abs(y) <= 90))] = None
            return g
        values = col.to_numpy(zero_copy_only=False)
        return (shapely.from_wkb if self.mode == "wkb" else shapely.from_wkt)(values, on_invalid="ignore")

    def blocks(self, start):
        for i in range(int(np.searchsorted(self.ends, start, side="right")), len(self.ends)):
            for ahead in range(i, min(i + 4, int(np.searchsorted(self.ends, self.stop - 1, side="right")) + 1)):
                self.group(ahead, tuple(self.cols))
            table = self._result(self.group(i, tuple(self.cols)))
            for k in range(max(0, start - int(self.ends[i]) + table.num_rows), table.num_rows, BLOCK):
                yield self._geoms(table.slice(k, BLOCK))

    def records(self, start, stop):
        return _records(self._rows(start, stop, self.attrs), cell=self.cell)

    def column(self, name, stop):
        if name not in self.attrs:
            return [None] * stop
        return [_safe(v, name == self.cell) for v in self._rows(0, stop, [name]).column(0).to_pylist()]


def _name(path):
    return path.split("?")[0].replace("\\", "/").rsplit("/", 1)[-1]


def _ext(path):
    return _name(path).rpartition(".")[2].lower()


def _datasets(file):
    src = ("/vsicurl/" if "://" in file else "") + file.replace(os.sep, "/")
    if _ext(file) != "zip":
        return [(src, "")]
    root = f"/vsizip/{src}"
    try:
        names = [p[len(root) + 1:] for p in pyogrio.vsi_listtree(root)]
    except NotADirectoryError:
        return [(root, "")]
    return [(f"{root}/{n}", n.rsplit("/", 1)[-1].rpartition(".")[0]) for n in names
            if _ext(n) in OGR_EXTS and "__MACOSX" not in n and not n.rsplit("/", 1)[-1].startswith(".")]


class _Ogr(_Source):
    def __init__(self, file):
        if "://" in file:
            pyogrio.set_gdal_config_options(GDAL_HTTP)
        sets, layers = _datasets(file), []
        for src, stem in sets:
            opts = CSV_OPTIONS if _ext(src) in ("csv", "tsv") else {}
            try:
                names = [str(n) for n, kind in pyogrio.list_layers(src) if (kind or opts)
                         and not (_ext(src) == "gpx" and str(n).endswith("_points"))]
                infos = [(n, pyogrio.read_info(src, layer=n, force_feature_count=True, **opts)) for n in names]
            except Exception:  # noqa: BLE001
                if len(sets) == 1:
                    raise
                continue
            layers += [(n if len(sets) == 1 else stem if len(names) == 1 else f"{stem}/{n}", src, n, opts, i)
                       for n, i in infos if i["geometry_type"]]
        if not layers:
            raise NotVector("no features with geometry in this file")
        crs = [gpd.GeoSeries([], crs=i["crs"]).crs for *_, i in layers]
        counts = [max(0, int(i["features"])) for *_, i in layers]
        self.spans = [(label, src, n, opts, base, c, None if _is_lonlat(r) else r) for (label, src, n, opts, _), base, c, r
                      in zip(layers, np.cumsum([0, *counts[:-1]]).tolist(), counts, crs)]
        self.count, self.crs = sum(counts), crs[0]
        self.block = functools.lru_cache(8)(lambda i, b: self._read(i, skip_features=b * BLOCK, max_features=BLOCK))
        fields = {}
        for *_, info in layers:
            for name, dtype in zip(info["fields"], info["dtypes"]):
                fields.setdefault(str(name), str(dtype))
        self.tag = "_layer" if len(layers) > 1 else None
        while self.tag in fields:
            self.tag = "_" + self.tag
        self.info = {"layers": [s[0] for s in self.spans],
                     "geometry_types": sorted({t for *_, i in layers
                                               if (t := str(i["geometry_type"])).split(" ")[0] in NAMES}),
                     "native_bounds": _union(i["total_bounds"] for *_, i in layers),
                     "schema": [{"name": n, "dtype": t} for n, t in {self.tag: "object", **fields}.items() if n]}

    def _read(self, i, **kw):
        _, src, layer, opts, *_ = self.spans[i]
        return pyogrio.read_arrow(src, layer=layer, read_geometry=False, **opts, **kw)[1]

    def _parts(self, start, stop):
        for i, (*_, base, n, _) in enumerate(self.spans):
            lo, hi = max(start, base), min(stop, base + n)
            if lo < hi:
                yield i, lo - base, hi - lo

    def blocks(self, start):
        for i, skip, _ in self._parts(start, self.count):
            _, src, layer, opts, _, _, crs = self.spans[i]
            with pyogrio.open_arrow(src, layer=layer, skip_features=skip, columns=[], batch_size=BLOCK,
                                    use_pyarrow=True, **opts) as (meta, reader):
                for batch in reader:
                    g = shapely.from_wkb(batch[meta["geometry_name"] or "wkb_geometry"])
                    yield g if crs is None else gpd.GeoSeries(g, crs=crs).to_crs(4326).to_numpy()

    def records(self, start, stop):
        out = []
        for i, skip, n in self._parts(start, stop):
            first, last = skip // BLOCK, (skip + n - 1) // BLOCK
            table = pa.concat_tables([self.block(i, b) for b in range(first, last + 1)])
            out += _records(table.slice(skip - first * BLOCK, n), self.tag, self.spans[i][0])
        return out

    def column(self, name, stop):
        out = []
        for i, _, n in self._parts(0, stop):
            if name == self.tag:
                out += [self.spans[i][0]] * n
                continue
            table = self._read(i, columns=[name], max_features=n)
            out += [_safe(v) for v in table[name].to_pylist()] if name in table.column_names else [None] * n
        return out


def _png(rgba):
    h, w = rgba.shape[1:]
    raw = np.concatenate([np.zeros((h, 1), np.uint8), rgba.transpose(1, 2, 0).reshape(h, w * 4)], axis=1)
    chunk = lambda tag, data: struct.pack(">I", len(data)) + tag + data + struct.pack(">I", zlib.crc32(tag + data))
    return base64.b64encode(b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", w, h, 8, 6, 0, 0, 0))
                            + chunk(b"IDAT", zlib.compress(raw.tobytes(), 3)) + chunk(b"IEND", b"")).decode("ascii")


@functools.cache
def _lut(name):
    stops = np.array([[int(c[i:i + 2], 16) for i in (0, 2, 4)] for c in CMAPS.get(name, CMAPS["viridis"]).split()])
    at = np.linspace(0, 1, len(stops))
    return np.stack([np.interp(np.linspace(0, 1, 256), at, stops[:, k]) for k in range(3)]).astype(np.uint8)


class _Raster:
    kind = "raster"

    def __init__(self, file):
        self.src, self.remote = ("/vsicurl/" + file if "://" in file else file), "://" in file
        self.pool = {}
        with self._dataset(0) as ds:
            if ds.crs is None:
                raise NotVector("This raster has no coordinate reference system, so it cannot be placed on a map.")
            self.crs, self.count, self.dtypes = ds.crs, ds.count, ds.dtypes
            self.info = {"width": ds.width, "height": ds.height,
                         "res": list(ds.res), "driver": ds.driver, "overviews": ds.overviews(1),
                         "compression": ds.compression.value if ds.compression else None, "nodata": _safe(ds.nodata)}
            self.names = [d or f"band {i + 1}" for i, d in enumerate(ds.descriptions)]
            w, s, e, n = transform_bounds(ds.crs, 4326, *ds.bounds, densify_pts=21)
            self.bounds = [max(w, -180.0), max(s, -85.0511), min(e, 180.0), min(n, 85.0511)]
            self.merc = transform_bounds("EPSG:4326", "EPSG:3857", *self.bounds)
            self.res = (self.merc[2] - self.merc[0]) / ds.width
            self.levels = [(1, 0)] + [(f, i + 1) for i, f in enumerate(ds.overviews(1))]
            scale = math.sqrt(ds.width * ds.height * ds.count) / 2048
            if len(self.levels) == 1 and scale > 1:
                if self.remote and _size(file) > 256 << 20:
                    raise NotVector("This remote raster has no overviews, so drawing it means downloading all of it. "
                                    "Download the file and open the local copy.")
                shape = (ds.count, math.ceil(ds.height / scale), math.ceil(ds.width / scale))
                arr = ds.read(out_shape=shape, masked=True, resampling=Resampling.nearest)
                self.levels.append((ds.width / shape[2], (arr.astype("f4").filled(np.nan), ds.transform
                                    * Affine.scale(ds.width / shape[2], ds.height / shape[1]))))
            self.palette = None
            if ds.count == 1 and ds.colorinterp[0] == ColorInterp.palette:
                table = ds.colormap(1)
                self.palette = np.zeros((max(table) + 1, 4), np.uint8)
                for k, v in table.items():
                    self.palette[k] = v
        self.stats = {}
        first = list(range(1, min(self.count, 16) + 1))
        for b, a in zip(first, self._coarse(first)):
            self._stat(b, a)

    @contextlib.contextmanager
    def _dataset(self, level):
        pool = self.pool.setdefault(level, queue.SimpleQueue())
        try:
            ds = pool.get_nowait()
        except queue.Empty:
            with rasterio.Env(**(GDAL_HTTP if self.remote else {})):
                ds = rasterio.open(self.src, **({"overview_level": level - 1} if level else {}))
        try:
            yield ds
        finally:
            pool.put(ds)

    def _coarse(self, bands):
        level = self.levels[-1][1]
        if not isinstance(level, int):
            return level[0][[b - 1 for b in bands]]
        with self._dataset(level) as ds:
            k = max(1, max(ds.width, ds.height) / 512)
            shape = (len(bands), max(1, round(ds.height / k)), max(1, round(ds.width / k)))
            return ds.read(bands, out_shape=shape, masked=True).astype("f4").filled(np.nan)

    def _stat(self, b, a=None):
        if b not in self.stats:
            a = self._coarse([b])[0] if a is None else a
            v = a[np.isfinite(a)].astype("f8")
            lo, hi = np.percentile(v, [2, 98]).tolist() if v.size else [0.0, 1.0]
            d0, d1 = (0, 0) if not v.size else (v.min(), v.max()) if hi == lo else (
                max(v.min(), lo - (hi - lo) / 4), min(v.max(), hi + (hi - lo) / 4))
            if self.dtypes[b - 1] == "uint8" and self.count >= 3:
                lo, hi = 0.0, 255.0
            self.stats[b] = {"min": float(v.min()) if v.size else None, "max": float(v.max()) if v.size else None,
                             "lo": lo, "hi": hi if hi > lo else lo + 1}
            if d1 > d0:
                self.stats[b].update(hist=np.histogram(np.clip(v, d0, d1), 40, (d0, d1))[0].tolist(),
                                     hist_range=[float(d0), float(d1)])
            values = np.unique(v).astype(np.int64) if np.dtype(self.dtypes[b - 1]).kind in "iu" else v[:0]
            if 0 < values.size <= (256 if self.palette is not None else 24):
                rgba = _CAT_RGB[np.arange(values.size) % len(CATS)] if self.palette is None \
                    else self.palette[np.clip(values, 0, len(self.palette) - 1)]
                self.stats[b]["classes"] = [[int(c), "#%02x%02x%02x" % tuple(px[:3])]
                                            for c, px in zip(values, rgba) if px[3]]
        return self.stats[b]

    def _read(self, level, bands, box):
        with self._dataset(level) if isinstance(level, int) else contextlib.nullcontext() as ds:
            at, h, w = (ds.transform, ds.height, ds.width) if ds else (level[1], *level[0].shape[1:])
            cols, rows = zip(*(~at * (x, y) for x in box[::2] for y in box[1::2]))
            c0, c1 = max(0, math.floor(min(cols)) - 1), min(w, math.ceil(max(cols)) + 1)
            r0, r1 = max(0, math.floor(min(rows)) - 1), min(h, math.ceil(max(rows)) + 1)
            if c1 <= c0 or r1 <= r0:
                return None, None
            if ds is None:
                return level[0][[b - 1 for b in bands], r0:r1, c0:c1], at * Affine.translation(c0, r0)
            win, k = Window(c0, r0, c1 - c0, r1 - r0), max(1, (c1 - c0) / (2 * TILE), (r1 - r0) / (2 * TILE))
            shape = (len(bands), max(1, round((r1 - r0) / k)), max(1, round((c1 - c0) / k)))
            arr = ds.read(bands, window=win, out_shape=shape, masked=True, resampling=Resampling.nearest)
            return arr.astype("f4").filled(np.nan), ds.window_transform(win) * Affine.scale(
                (c1 - c0) / shape[2], (r1 - r0) / shape[1])

    def bands(self, band):
        if band == "rgb" and self.count >= 3:
            return [1, 2, 3]
        return [min(max(1, int(band)), self.count)] if band.isdigit() else [1]

    def tile(self, z, x, y, band, cmap, stretch=""):
        size = 2 * MERC / 2 ** z
        west, north = -MERC + x * size, MERC - y * size
        box = (max(west, self.merc[0]), max(north - size, self.merc[1]),
               min(west + size, self.merc[2]), min(north, self.merc[3]))
        bands = self.bands(band)
        out = np.full((len(bands), TILE, TILE), np.nan, np.float32)
        if box[0] < box[2] and box[1] < box[3]:
            level = [lv for f, lv in self.levels if self.res * f <= size / TILE * 1.001][-1:] or [0]
            arr, at = self._read(level[0], bands, transform_bounds("EPSG:3857", self.crs, *box, densify_pts=21))
            if arr is not None:
                reproject(arr, out, src_transform=at, src_crs=self.crs, src_nodata=np.nan,
                          dst_transform=Affine(size / TILE, 0, west, 0, -size / TILE, north), dst_crs="EPSG:3857",
                          dst_nodata=np.nan, resampling=Resampling.nearest)
        alpha = (np.isfinite(out).all(0) * 255).astype(np.uint8)
        if len(bands) == 1 and (cmap == "classes" or cmap == "palette" and self.palette is not None):
            idx = np.nan_to_num(out[0]).astype(np.int64)
            known = np.array([c for c, _ in self._stat(bands[0]).get("classes", [])], np.int64)
            rgba = _CAT_RGB[np.searchsorted(known, idx) % len(CATS)] if cmap == "classes" \
                else self.palette[np.clip(idx, 0, len(self.palette) - 1)]
            return _png(np.concatenate([rgba[..., :3].transpose(2, 0, 1), (rgba[..., 3] & alpha)[None]]))
        lims = [(s["lo"], s["hi"]) for s in map(self._stat, bands)]
        if stretch and len(bands) == 1:
            lims = [tuple(map(float, stretch.split(",")))]
        scaled = [np.clip((np.nan_to_num(a) - lo) / (hi - lo) * 255, 0, 255).astype(np.uint8) for a, (lo, hi) in zip(out, lims)]
        return _png(np.concatenate([np.stack(scaled) if len(bands) == 3 else _lut(cmap)[:, scaled[0]], alpha[None]]))

    def value(self, lon, lat):
        (x,), (y,) = transform("EPSG:4326", self.crs, [lon], [lat])
        with self._dataset(0) as ds:
            row, col = ds.index(x, y)
            if not (0 <= row < ds.height and 0 <= col < ds.width):
                return {"values": None}
            v = ds.read(window=Window(col, row, 1, 1), masked=True)[:, 0, 0]
        return {"values": [_safe(x) for x in v.tolist()]}

    def meta(self):
        return {"kind": "raster", "cmaps": CMAPS, "cats": CATS, "bounds": self.bounds,
                "maxzoom": int(min(24, max(0, math.ceil(math.log2(2 * MERC / TILE / self.res))))),
                "palette": self.palette is not None, "crs": {"epsg": self.crs.to_epsg(), "name": self.crs.to_string()},
                "bands": [{"name": n, "dtype": self.dtypes[i], **self.stats.get(i + 1, {})}
                          for i, n in enumerate(self.names)], **self.info}


def _ranged(url, fresh):
    if fresh or url not in _remote:
        _remote[url] = _fetched(url)
    return _remote[url]


def _probe(url, sidecar=False):
    try:
        with urllib.request.urlopen(urllib.request.Request(url, headers={"Range": "bytes=0-0"}), timeout=60) as r:
            size = int(r.headers["Content-Range"].rsplit("/", 1)[1]) if r.status == 206 else r.length or 0
            return r.status == 206, size, r.headers.get("ETag") or r.headers.get("Last-Modified") or os.getpid()
    except urllib.error.HTTPError as e:
        if not sidecar or e.code not in (403, 404):
            raise


def _fetched(url):
    (stem, _, raw), ext = url.split("?")[0].rpartition("."), _ext(url)
    srcs = [url] + [f"{stem}.{e.upper() if raw.isupper() else e}" for e in ("shx", "dbf", "prj", "cpg") if ext == "shp"]
    stamps = [_probe(src, src != url) for src in srcs]
    if stamps[0][0] and (stamps[0][1] > WHOLE or ext not in WHOLE_EXTS):
        return url, stamps[0]
    key = re.sub(r"(?<=[?&])X-(Amz|Goog)-[^&]*&?", "", url) + repr([s and s[1:] for s in stamps])
    folder = os.path.join(tempfile.gettempdir(), "fused-render-vector", hashlib.sha1(key.encode()).hexdigest()[:16])
    local = lambda src: os.path.join(folder, re.sub(r'[<>:"|*]', "_", _name(src)))
    os.makedirs(folder, exist_ok=True)
    with _fetching.setdefault(folder, threading.Lock()):
        for src, stamp in zip(srcs, stamps):
            if stamp is None or os.path.exists(local(src)):
                continue
            fd, part = tempfile.mkstemp(dir=folder)
            try:
                with os.fdopen(fd, "wb") as f, urllib.request.urlopen(src, timeout=120) as r:
                    shutil.copyfileobj(r, f)
                _replace(part, local(src))
            finally:
                with contextlib.suppress(FileNotFoundError):
                    os.unlink(part)
    return local(url), stamps[0]


def _csv_parquet(file, stamp):
    path = os.path.join(tempfile.gettempdir(), "fused-render-vector",
                        hashlib.sha1(f"{file}{stamp}".encode()).hexdigest()[:16] + ".parquet")
    if not os.path.exists(path):
        os.makedirs(os.path.dirname(path), exist_ok=True)
        fd, part = tempfile.mkstemp(dir=os.path.dirname(path))
        try:
            with os.fdopen(fd, "wb") as out, (urllib.request.urlopen(file, timeout=120) if "://" in file
                                              else open(file, "rb")) as f:
                rows = pacsv.open_csv(f, read_options=pacsv.ReadOptions(block_size=8 << 20),
                                      parse_options=pacsv.ParseOptions(delimiter="\t" if _ext(file) == "tsv" else ","))
                with pq.ParquetWriter(out, rows.schema) as w:
                    for batch in rows:
                        w.write_batch(batch)
            _replace(part, path)
        finally:
            with contextlib.suppress(FileNotFoundError):
                os.unlink(part)
    return path


@functools.lru_cache(maxsize=4)
def _source(file, stamp, geom):
    ext = _ext(file)
    if ext in RASTERS:
        return _Raster(file)
    if ext in ("parquet", "geoparquet"):
        return _Parquet(file, geom)
    try:
        return _Ogr(file)
    except NotVector:
        if ext not in ("csv", "tsv"):
            raise
        return _Parquet(_csv_parquet(file, stamp), geom)


def main(file: str = "", op: str = "meta", start: int = 0, column: str = "", chunk: int = 100_000,
         table_rows: int = 50, geom: str = "", tile: str = "", at: str = "", style: str = "viridis", stop: int = 0,
         stretch: str = ""):
    start, chunk, table_rows, stop = int(start), int(chunk), int(table_rows), int(stop)
    if not file:
        return {"error": "no file selected"}
    file = _url(file.strip())
    remote = "://" in file
    if remote and not file.lower().startswith(("http://", "https://")):
        return {"error": "only http(s), s3:// and gs:// addresses are read"}
    if not remote:
        file = os.path.abspath(os.path.expanduser(file))
        if not os.path.exists(file):
            return {"error": f"not a file: {file}"}
    path = file
    try:
        path, stamp = _ranged(file, op == "meta") if remote else (file, None)
        stem, _, ext = (path.split("?")[0] if remote else path).rpartition(".")
        files = [path] + ([f"{stem}.{e.upper() if ext.isupper() else e}" for e in ("shx", "dbf", "prj", "cpg")] if ext.lower() == "shp" else [])
        sizes = ThreadPoolExecutor(len(files)).map(_size, files) if op == "meta" else ()
        with _lock if op not in ("tile", "value") else contextlib.nullcontext():
            st = None if remote else os.stat(file)
            source = _source(path, stamp or (st.st_mtime_ns, st.st_size), geom)
        if source.kind == "raster":
            if op == "tile":
                return {"png": source.tile(*map(int, tile.split("/")), column, style, stretch)}
            if op == "value":
                return source.value(*map(float, at.split(",")))
            return {**source.meta(), "file_size": sum(sizes)}
        with _lock:
            if op == "row":
                return {"props": (source.records(start, start + 1) or [{}])[0]}
            if op == "column":
                return {"values": source.column(column, min(stop or source.count, source.count))}
            geoms = source.take(start, chunk if op == "chunk" else min(chunk, FIRST_CHUNK))
            table = source.records(0, min(source.count, table_rows)) if op != "chunk" else None
        end, box = start + len(geoms), shapely.total_bounds(geoms)
        first = {"parts": _encode(geoms, np.arange(start, end)), "next": end if start < end < source.count else None,
                 "bounds": box.tolist() if np.isfinite(box).all() else None}
    except NotVector as e:
        return {"error": str(e), "geometry_options": e.options}
    except Exception as e:  # noqa: BLE001
        why = "its source rasters could not be opened" if "hSrcDS" in str(e) else f"{type(e).__name__}: {str(e).replace(path, file)}"
        return {"error": f"could not read {_name(file)}: {why}"}
    if op == "chunk":
        return first
    info, crs = source.info, source.crs
    drawn = sorted({p["kind"].replace("geojson", "GeometryCollection") for p in first["parts"]})
    family = lambda types: {t.split(" ")[0].replace("Multi", "") for t in types}
    return {"kind": "vector", "cmaps": CMAPS, "cats": CATS, **info, "count": source.count, "table": table, "first": first,
            "file_size": sum(sizes),
            "crs": {"epsg": crs.to_epsg() if crs else None, "name": crs.name if crs else None},
            "geometry_types": info["geometry_types"] if family(drawn) <= family(info["geometry_types"]) else drawn}


try:
    import fused as _fused
    _udf_main = _fused.udf(main)
except ImportError:
    pass
