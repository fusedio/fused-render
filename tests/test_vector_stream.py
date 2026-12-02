import base64
import json
import os
import struct
import subprocess
import zlib

import pytest
from _range_bucket import bucket  # noqa: F401

import fused_render
from fused_render import projectenv

VECTOR_DIR = os.path.join(os.path.dirname(fused_render.__file__), "templates", "vector")
VECTOR_PY = projectenv.interpreter_for(VECTOR_DIR)


def _venv_ready() -> bool:
    if not os.path.exists(VECTOR_PY):
        return False
    r = subprocess.run([VECTOR_PY, "-c", "import geopandas, pyogrio, pyarrow, truststore, h3, rasterio"],
                       capture_output=True, timeout=120, check=False)
    return r.returncode == 0


pytestmark = pytest.mark.skipif(not _venv_ready(),
                                reason="the vector template venv is not built here")

_WRITE = r"""
import json, sys, geopandas as gpd, h3, numpy as np, pyarrow as pa, pyarrow.parquet as pq, pyogrio, rasterio, shapely
d = sys.argv[1]
geoms = [shapely.Point(10 + i % 60 * 0.01, 50 + i // 60 * 0.01).buffer(0.004) for i in range(3000)]
gdf = gpd.GeoDataFrame({"id": range(3000), "name": [f"n{i % 13}" for i in range(3000)]},
                       geometry=geoms, crs=4326)
gdf.to_crs(32632).to_file(f"{d}/t.shp")
gdf.assign(name="renamed").to_crs(32632).to_file(f"{d}/t2.shp")
gdf.to_parquet(f"{d}/t.parquet", row_group_size=250)
t = pq.read_table(f"{d}/t.parquet")
with pq.ParquetWriter(f"{d}/footer.parquet", t.schema.remove_metadata()) as w:
    w.write_table(t, row_group_size=250)
    w.add_key_value_metadata({"geo": t.schema.metadata[b"geo"]})
pyogrio.write_dataframe(gdf.drop(columns="geometry").head(5), f"{d}/m.gpkg", layer="meta")
gdf.head(1000).to_file(f"{d}/m.gpkg", layer="roads", mode="a")
gdf.head(1000).to_crs(32632).to_file(f"{d}/two.gpkg", layer="roads")
gpd.GeoDataFrame({"id": range(500)}, geometry=gpd.points_from_xy(range(0, 500000, 1000), range(500)),
                 crs=3857).to_file(f"{d}/two.gpkg", layer="pts", mode="a")
gdf.head(600).to_file(f"{d}/six.geojson")
gpd.GeoDataFrame({"k": range(6)}, crs=4326, geometry=[
    shapely.Point(1, 1), shapely.box(0, 0, 1, 1), shapely.MultiPolygon([shapely.box(2, 2, 3, 3)]),
    shapely.GeometryCollection([shapely.Point(4, 4), shapely.LineString([(4, 4), (5, 5)])]), None,
    shapely.MultiLineString([[(0, 0), (1, 0)], [(0, 1), (1, 1)]])]).to_file(f"{d}/mixed.geojson")
gdf.to_parquet(f"{d}/arrow.parquet", row_group_size=250, geometry_encoding="geoarrow")
geo = json.loads(t.schema.metadata[b"geo"])
geo["columns"]["geometry"].update(geometry_types=["LineString"], bbox=[-77.1, 38.8, -76.9, 39.0])
pq.write_table(t.replace_schema_metadata({**t.schema.metadata, b"geo": json.dumps(geo)}), f"{d}/lying.parquet")
tag = gpd.GeoDataFrame({"_layer": ["x", "y"]}, geometry=gpd.points_from_xy([0, 1], [0, 1]), crs=4326)
tag.to_file(f"{d}/tag.geojson")
tag.to_file(f"{d}/tag.gpkg", layer="a")
tag.to_file(f"{d}/tag.gpkg", layer="b", mode="a")
cells = sorted(h3.grid_disk("8a2a1072b59ffff", 10))
ints = [h3.str_to_int(c) for c in cells]
pq.write_table(pa.table({"meta": [{"parent": v} for v in ints], "hex": [-1] + ints[1:], "v": range(331),
                         "chunk_hex": [h3.str_to_int(h3.cell_to_parent(c, 5)) for c in cells]}),
               f"{d}/h3int.parquet", row_group_size=100)
pq.write_table(pa.table({"region": cells, "blob": [c.encode() for c in cells], "dec": list(map(str, ints))}),
               f"{d}/h3str.parquet")
pq.write_table(pa.table({"hex": [-1] + ints[1:], "id": ints}), f"{d}/h3tiny.parquet", row_group_size=2)
pq.write_table(pa.table({"hex": [ints[0], h3.str_to_int(h3.cell_to_parent(cells[1], 3))] + ints[2:10],
                         "chunk_hex": [h3.str_to_int(h3.cell_to_parent(c, 5)) for c in cells[:10]],
                         "code": [ints[0] + k for k in range(9)] + [ints[1]]}), f"{d}/h3mixed.parquet")
pq.write_table(pa.table({"h3": [None] * 70 + ints[:30]}), f"{d}/h3late.parquet")
with open(f"{d}/h3.csv", "w") as f:
    f.write("hex,v\n" + "".join(f"{c},{i}\n" for i, c in enumerate(cells)))
grid = np.arange(4096, dtype="float32").reshape(64, 64)
grid[0, 0] = -9999
with rasterio.open(f"{d}/r.tif", "w", driver="GTiff", width=64, height=64, count=1, dtype="float32", nodata=-9999,
                   crs="EPSG:4326", transform=rasterio.transform.from_origin(10, 50.64, 0.01, 0.01)) as r:
    r.write(grid, 1)
with rasterio.open(f"{d}/rot.tif", "w", driver="GTiff", width=200, height=200, count=1, dtype="float32", crs="EPSG:4326", nodata=np.nan,
                   transform=rasterio.transform.Affine.translation(10, 50.64) * rasterio.transform.Affine.rotation(45)
                   * rasterio.transform.Affine.scale(0.002, -0.002)) as r:
    r.write(np.ones((1, 200, 200), "float32"))
with rasterio.open(f"{d}/sparse.tif", "w", driver="GTiff", width=64, height=64, count=1, dtype="float32", crs="EPSG:4326",
                   transform=rasterio.transform.from_origin(10, 50.64, 0.01, 0.01)) as r:
    r.write(np.where(np.arange(4096).reshape(64, 64) % 100 == 0, 100, 0).astype("float32"), 1)
with rasterio.open(f"{d}/u32.tif", "w", driver="GTiff", width=64, height=64, count=1, dtype="uint32", crs="EPSG:4326",
                   transform=rasterio.transform.from_origin(10, 50.64, 0.01, 0.01)) as r:
    r.write((20_000_001 + np.arange(4096).reshape(64, 64) % 2).astype("uint32"), 1)
for name, cmap in (("cls.tif", None), ("pal.tif", {0: (0, 0, 0), 1: (255, 0, 0), 2: (0, 255, 0), 3: (0, 0, 255)})):
    with rasterio.open(f"{d}/{name}", "w", driver="GTiff", width=64, height=64, count=1, dtype="uint8", crs="EPSG:4326",
                       transform=rasterio.transform.from_origin(10, 50.64, 0.01, 0.01)) as r:
        r.write((np.arange(4096).reshape(64, 64) // 1024 * (1 if cmap else 12)).astype("uint8"), 1)
        if cmap:
            r.write_colormap(1, cmap)
"""

_MAIN = r"""
import json, sys
sys.path.insert(0, sys.argv[1])
import vector_reader
vars(vector_reader).update(json.loads(sys.argv[3]))
print(json.dumps([vector_reader.main(**call) for call in json.loads(sys.argv[2])]))
"""

_STREAM = r"""
import base64, json, sys
import geopandas as gpd, numpy as np, pyogrio, shapely
sys.path.insert(0, sys.argv[1])
import vector_reader
vector_reader.CHUNK_COORDS, vector_reader.WHOLE = int(sys.argv[2]), 0
decoded, reads = [], []
from_wkb, open_arrow, read_dataframe = shapely.from_wkb, pyogrio.open_arrow, pyogrio.read_dataframe
shapely.from_wkb = lambda g, *a, **k: decoded.append(len(g)) or from_wkb(g, *a, **k)
pyogrio.open_arrow = lambda *a, **k: reads.append(k.get("layer")) or open_arrow(*a, **k)
pyogrio.read_dataframe = lambda *a, **k: reads.append(k.get("layer")) or read_dataframe(*a, **k)


def decode(part):
    ids = np.frombuffer(base64.b64decode(part["ids"]), "<u4")
    if part["kind"] == "geojson":
        return ids, shapely.from_geojson(part["geoms"])
    coords = np.frombuffer(base64.b64decode(part["coords"]), "<f8").reshape(-1, 2)
    offsets = tuple(np.frombuffer(base64.b64decode(o), "<i4").astype("int64") for o in part["offsets"])
    return ids, shapely.from_ragged_array(shapely.GeometryType[part["kind"].upper()], coords, offsets)


def truth(path):
    frames = ([gpd.read_parquet(path)] if path.endswith(".parquet") else
              [gpd.read_file(path, layer=n) for n, kind in pyogrio.list_layers(path) if kind])
    return np.concatenate([f.geometry.to_crs(4326).to_numpy() for f in frames])


def drawn(chunks, local):
    ids, geoms = map(np.concatenate, zip(*[decode(p) for c in chunks for p in c["parts"]]))
    return sorted(ids.tolist()), bool(shapely.equals(geoms, truth(local)[ids]).all())


out = []
for path, local in zip(sys.argv[3::2], sys.argv[4::2]):
    del decoded[:], reads[:]
    meta = vector_reader.main(path, chunk=700)
    chunks = [meta["first"]]
    while chunks[-1]["next"] is not None:
        chunks.append(vector_reader.main(path, op="chunk", start=chunks[-1]["next"], chunk=700))
    work, last = {"decoded": sum(decoded), "reads": len(reads)}, meta["count"] - 3
    ids, same = drawn(chunks, local)
    tail, tail_same = drawn([vector_reader.main(path, op="chunk", start=last)], local)
    out.append({"count": meta["count"], "chunks": len(chunks), "drawn": ids, "same": same, **work,
                "tail": tail_same and tail == [i for i in ids if i >= last],
                "kinds": sorted({p["kind"] for c in chunks for p in c["parts"]}),
                "vertices": sum(p["vertices"] for c in chunks for p in c["parts"])})
print(json.dumps(out))
"""


@pytest.fixture(scope="module", autouse=True)
def _own_tmp(tmp_path_factory):
    with pytest.MonkeyPatch.context() as mp:
        mp.setenv("TMPDIR", str(tmp_path_factory.mktemp("tmp")))
        yield


@pytest.fixture(scope="module")
def files(tmp_path_factory):
    d = tmp_path_factory.mktemp("vector")
    subprocess.run([VECTOR_PY, "-I", "-c", _WRITE, str(d)], check=True, timeout=300)
    return d


def _serve(bucket, files, *names):  # noqa: F811
    for name in names:
        bucket.objects[f"/v/{name}"] = (files / name).read_bytes()


def _run(script, *args):
    out = subprocess.run([VECTOR_PY, "-I", "-c", script, VECTOR_DIR, *map(str, args)],
                         check=True, timeout=300, capture_output=True, text=True).stdout
    return json.loads(out)


def _main(*calls, **attrs):
    return _run(_MAIN, json.dumps(calls, default=str), json.dumps(attrs))


def _read(*paths, **attrs):
    return _main(*({"file": p, "chunk": 600} for p in paths), **attrs)


def _opaque(png):
    data, i, idat = base64.b64decode(png), 8, b""
    while i < len(data):
        n, kind = struct.unpack(">I4s", data[i:i + 8])
        idat += data[i + 8:i + 8 + n] if kind == b"IDAT" else b""
        i += 12 + n
    raw = zlib.decompress(idat)
    return sum(raw[r + 4:r + 1025:4].count(255) for r in range(0, len(raw), 1025)) / 65536


def test_a_streamed_shapefile_reads_its_sidecars_like_the_local_one(files, bucket):  # noqa: F811
    sidecars = sorted(p.name for p in files.glob("t.*") if p.suffix != ".parquet")
    assert {".shx", ".dbf", ".prj"} <= {os.path.splitext(n)[1] for n in sidecars}
    _serve(bucket, files, *sidecars)
    local, remote = _read(files / "t.shp", bucket.url("v/t.shp"), WHOLE=0)
    assert "error" not in local and remote == local
    assert local["crs"]["epsg"] == 32632 and [s["name"] for s in local["schema"]] == ["id", "name"]
    assert (local["count"], local["first"]["next"]) == (3000, 600)
    assert local["file_size"] == sum((files / n).stat().st_size for n in sidecars)
    for n in sidecars:
        bucket.objects[f"/v/{n.upper()}"] = (files / n).read_bytes()
    upper, = _read(bucket.url("v/T.SHP"))
    bucket.objects["/v/T.DBF"] = (files / "t2.dbf").read_bytes()
    renamed, = _read(bucket.url("v/T.SHP"))
    assert {**upper, "layers": ["t"]} == local and (files / "t.shp").read_bytes() == (files / "t2.shp").read_bytes()
    assert {r["name"] for r in renamed["table"]} == {"renamed"}


def test_a_small_remote_file_is_fetched_once_and_a_large_one_streams_only_the_row_groups_it_draws(files, bucket):  # noqa: F811
    _serve(bucket, files, "t.parquet")
    local, whole = _read(files / "t.parquet", bucket.url("v/t.parquet"))
    assert [rng for path, rng, _ in bucket.log] == ["bytes=0-0", None]
    bucket.log.clear(), bucket.sent.clear()
    remote, = _read(bucket.url("v/t.parquet"), WHOLE=0)
    assert "error" not in local and whole == remote == local
    assert (local["count"], local["first"]["next"], local["crs"]["epsg"]) == (3000, 600, 4326)
    size = len(bucket.objects["/v/t.parquet"])
    ranges = [rng for path, rng, _ in bucket.log if path == "/v/t.parquet"]
    assert ranges and all(r and r.startswith("bytes=") for r in ranges)
    assert bucket.sent["/v/t.parquet"] < size / 2
    bucket.objects["/v/t.parquet"] = bytes(size)
    assert "error" in _read(bucket.url("v/t.parquet"))[0]


def test_geoparquet_with_geo_only_in_the_footer_streams_like_one_with_it_in_the_schema(files, bucket):  # noqa: F811
    _serve(bucket, files, "footer.parquet")
    local, remote = _read(files / "footer.parquet", bucket.url("v/footer.parquet"), WHOLE=0)
    assert "error" not in local and remote == local
    assert (local["count"], local["first"]["next"], local["crs"]["epsg"]) == (3000, 600, 4326)
    assert bucket.sent["/v/footer.parquet"] < len(bucket.objects["/v/footer.parquet"]) / 2


def test_a_vrt_is_refused_and_odd_parquet_columns_still_render(tmp_path):
    import struct

    import pyarrow as pa
    import pyarrow.parquet as pq

    (tmp_path / "secret.csv").write_text("token\nSECRET\n")
    (tmp_path / "evil.geojson").write_text(
        f"<OGRVRTDataSource><OGRVRTLayer name='x'><SrcDataSource>{tmp_path}/secret.csv"
        "</SrcDataSource><SrcLayer>secret</SrcLayer></OGRVRTLayer></OGRVRTDataSource>")
    geo = {"version": "1.0.0", "primary_column": "w,kb", "columns": {"w,kb": {"encoding": "WKB"}}}
    odd = pa.table({"w,kb": [struct.pack("<BIdd", 1, 1, 1.0, 2.0)], "tags": [[1, 2]],
                    "at": pa.array([0], pa.timestamp("s", "UTC")), "geometry": ["attr"]})
    pq.write_table(odd.replace_schema_metadata({"geo": json.dumps(geo)}), tmp_path / "odd.parquet")
    pq.write_table(pa.table({"width3": [1], "n": [2]}), tmp_path / "plain.parquet")
    pq.write_table(pa.table({"hex": pa.array([], pa.string())}), tmp_path / "empty.parquet")
    pq.write_table(pa.table({"x": [500000.0, 10.0], "y": [4000000.0, 50.0], "id": [1 << 59, (1 << 59) + 1]}),
                   tmp_path / "utm.parquet")
    evil, odd, plain, empty, utm = _read(*(tmp_path / f for f in (
        "evil.geojson", "odd.parquet", "plain.parquet", "empty.parquet", "utm.parquet")))
    (picked,) = _main({"file": tmp_path / "plain.parquet", "geom": "h3:n"})
    (tmp_path / "raw.vrt").write_text(
        '<VRTDataset rasterXSize="6" rasterYSize="1"><SRS>EPSG:4326</SRS><GeoTransform>0,1,0,1,0,-1</GeoTransform>'
        '<VRTRasterBand dataType="Byte" band="1" subClass="VRTRawRasterBand"><SourceFilename relativetoVRT="1">'
        'secret.csv</SourceFilename><ImageOffset>6</ImageOffset><PixelOffset>1</PixelOffset><LineOffset>6</LineOffset>'
        '</VRTRasterBand></VRTDataset>')
    (raw,) = _main({"file": tmp_path / "raw.vrt", "op": "value", "at": "0.5,0.5"})
    assert "values" not in raw
    assert "SECRET" not in json.dumps(evil) and "not recognized" in evil["error"]
    assert odd["table"] == [{"tags": "[1, 2]", "at": "1970-01-01 00:00:00+00:00", "geometry": "attr"}]
    assert (odd["count"], len(odd["first"]["parts"])) == (1, 1)
    assert "No geometry" in plain["error"] and plain["geometry_options"] == ["h3:width3", "h3:n"]
    assert "No geometry" in empty["error"] and (utm["geometry"], utm["first"]["bounds"]) == ("xy:x,y", [10, 50, 10, 50])
    assert (picked["geometry"], picked["geometry_options"], picked["count"]) == ("h3:n", ["h3:width3", "h3:n"], 1)


@pytest.mark.integration
def test_https_streams_on_an_interpreter_without_ca_files(monkeypatch):
    monkeypatch.setenv("SSL_CERT_FILE", "/nonexistent")
    monkeypatch.setenv("SSL_CERT_DIR", "/nonexistent")
    (out,) = _read("https://fused-asset.s3.amazonaws.com/bbox/dc_20km/0.parquet")
    assert "error" not in out and out["count"] == 1


def test_counts_skip_nonspatial_tables_and_a_chunk_that_reaches_the_end_ends_the_stream(files):
    gpkg, six = _read(files / "m.gpkg", files / "six.geojson")
    assert gpkg["layers"] == ["roads"] and "_layer" not in gpkg["table"][0]
    assert (gpkg["count"], gpkg["first"]["next"], six["count"], six["first"]["next"]) == (1000, 600, 600, None)


def test_geoarrow_encoded_geoparquet_maps_like_wkb_and_still_streams(files, bucket):  # noqa: F811
    _serve(bucket, files, "arrow.parquet")
    wkb, local, remote = _read(files / "t.parquet", files / "arrow.parquet", bucket.url("v/arrow.parquet"), WHOLE=0)
    assert "error" not in local and remote == local
    assert {**local, "file_size": 0} == {**wkb, "file_size": 0}
    assert bucket.sent["/v/arrow.parquet"] < len(bucket.objects["/v/arrow.parquet"]) / 2


def test_every_feature_streams_once_in_lon_lat_across_chunks_layers_and_crs(files, bucket):  # noqa: F811
    _serve(bucket, files, "t.parquet")
    args = [f for n in ("t.parquet", "t.shp", "two.gpkg", "mixed.geojson") for f in (files / n,) * 2]
    parquet, shp, two, mixed, remote = _run(_STREAM, 20_000, *args, bucket.url("v/t.parquet"), files / "t.parquet")
    for out in (parquet, shp, two):
        assert out["same"] and out["drawn"] == list(range(out["count"])) and out["chunks"] > out["count"] / 700
    for out in (parquet, shp, two, mixed):
        assert out["decoded"] == out["count"] and out["tail"]
    assert (shp["reads"], two["reads"], mixed["reads"]) == (1, 2, 1)
    assert (parquet["count"], two["count"]) == (3000, 1500) and remote == parquet
    assert two["kinds"] == ["Point", "Polygon"]
    assert mixed["same"] and mixed["drawn"] == [0, 1, 2, 3, 5]
    assert mixed["kinds"] == ["MultiLineString", "MultiPolygon", "Point", "geojson"] and mixed["vertices"] == 18


def test_a_feature_over_the_coordinate_budget_is_still_sent_alone(files):
    (one,) = _run(_STREAM, 1, files / "six.geojson", files / "six.geojson")
    assert one["same"] and one["chunks"] == len(one["drawn"]) == 600
    assert (one["decoded"], one["reads"]) == (600, 1)


def test_attributes_are_read_by_the_id_the_map_drew(files):
    t, two = files / "t.parquet", files / "two.gpkg"
    assert _main({"file": t, "op": "row", "start": 1234}, {"file": t, "op": "column", "column": "name"},
                 {"file": t, "op": "column", "column": "missing"}, {"file": two, "op": "row", "start": 1003},
                 {"file": two, "op": "column", "column": "_layer"}, {"file": two, "op": "column", "column": "id"},
                 {"file": two, "op": "column", "column": "id", "stop": 1200},
                 {"file": t, "op": "column", "column": "id", "stop": 260}) == [
        {"props": {"id": 1234, "name": "n12"}}, {"values": [f"n{i % 13}" for i in range(3000)]},
        {"values": [None] * 3000}, {"props": {"_layer": "pts", "id": 3}},
        {"values": ["roads"] * 1000 + ["pts"] * 500}, {"values": [*range(1000), *range(500)]},
        {"values": [*range(1000), *range(200)]}, {"values": list(range(260))}]


def test_a_real_layer_field_keeps_its_values_next_to_the_layer_name(files):
    one, two = files / "tag.geojson", files / "tag.gpkg"
    meta1, col1, row1, meta2, row2, names, col2 = _main(
        {"file": one}, {"file": one, "op": "column", "column": "_layer"}, {"file": one, "op": "row", "start": 1},
        {"file": two}, {"file": two, "op": "row", "start": 3}, {"file": two, "op": "column", "column": "__layer"},
        {"file": two, "op": "column", "column": "_layer"})
    assert [s["name"] for s in meta1["schema"]] == ["_layer"] and (col1, row1) == (
        {"values": ["x", "y"]}, {"props": {"_layer": "y"}})
    assert [s["name"] for s in meta2["schema"]] == ["__layer", "_layer"]
    assert (row2, names, col2) == ({"props": {"__layer": "b", "_layer": "y"}}, {"values": ["a", "a", "b", "b"]},
                                   {"values": ["x", "y", "x", "y"]})


def test_a_wrong_footer_bbox_or_geometry_type_does_not_steer_the_view(files):
    (meta,) = _read(files / "lying.parquet")
    assert meta["geometry_types"] == ["Polygon"] and "bounds4326" not in meta
    assert meta["first"]["bounds"] == pytest.approx([9.996, 49.996, 10.594, 50.094], abs=1e-6)


def test_h3_cells_draw_as_hexagons_from_int_text_or_blob_columns(files, bucket):  # noqa: F811
    import base64

    _serve(bucket, files, "h3int.parquet")
    local, remote, text, blob, dec, tiny, csv, mixed, late = _main(
        {"file": files / "h3int.parquet"}, {"file": bucket.url("v/h3int.parquet")},
        {"file": files / "h3str.parquet"}, {"file": files / "h3str.parquet", "geom": "h3:blob"},
        {"file": files / "h3str.parquet", "geom": "h3:dec"}, {"file": files / "h3tiny.parquet"}, {"file": files / "h3.csv"},
        {"file": files / "h3mixed.parquet"}, {"file": files / "h3late.parquet"}, WHOLE=0)
    assert "error" not in local and remote == local
    assert (local["geometry"], local["h3_resolution"], local["count"]) == ("h3:hex", 10, 331)
    assert local["geometry_options"] == ["h3:hex"] and mixed["geometry_options"] == ["h3:hex", "h3:chunk_hex"]
    assert late["geometry"] == "h3:h3"
    ids = [i for p in local["first"]["parts"] for i in memoryview(base64.b64decode(p["ids"])).cast("I")]
    assert ids == list(range(1, 331))
    assert (text["geometry"], blob["geometry"], dec["geometry"], tiny["geometry"]) == (
        "h3:region", "h3:blob", "h3:dec", "h3:hex")
    assert text["first"] == blob["first"] == dec["first"]
    assert (csv["geometry"], csv["count"], [s["name"] for s in csv["schema"]]) == ("h3:hex", 331, ["hex", "v"])
    row = tiny["table"][1]
    assert len(row["hex"]) == 15 and row["id"] == str(int(row["hex"], 16))


def test_a_geotiff_serves_tiles_values_and_band_stats_locally_and_remotely(files, bucket):  # noqa: F811
    _serve(bucket, files, "r.tif")
    bucket.objects["/v/m.vrt"] = (
        '<VRTDataset rasterXSize="64" rasterYSize="64"><SRS>EPSG:4326</SRS><GeoTransform>10,0.01,0,50.64,0,-0.01</GeoTransform>'
        '<VRTRasterBand dataType="Float32" band="1"><SimpleSource><SourceFilename relativeToVRT="1">r.tif</SourceFilename>'
        '<SourceBand>1</SourceBand></SimpleSource></VRTRasterBand></VRTDataset>').encode()
    local, remote, tile, away, turned, value, nodata, outside, cls, pal, shown, stretched, rot, sparse, vrt, u32 = _main(
        {"file": files / "r.tif"}, {"file": bucket.url("v/r.tif")},
        {"file": bucket.url("v/r.tif"), "op": "tile", "tile": "10/541/345"},
        {"file": files / "r.tif", "op": "tile", "tile": "10/545/345"},
        {"file": files / "rot.tif", "op": "tile", "tile": "12/2164/1377"},
        {"file": files / "r.tif", "op": "value", "at": "10.205,50.505"},
        {"file": files / "r.tif", "op": "value", "at": "10.001,50.639"},
        {"file": files / "r.tif", "op": "value", "at": "11,50"},
        {"file": files / "cls.tif"}, {"file": files / "pal.tif"},
        {"file": files / "cls.tif", "op": "tile", "tile": "10/541/345", "style": "classes"},
        {"file": bucket.url("v/r.tif"), "op": "tile", "tile": "10/541/345", "stretch": "0,1"}, {"file": files / "rot.tif"},
        {"file": files / "sparse.tif"}, {"file": bucket.url("v/m.vrt")}, {"file": files / "u32.tif"})
    assert local["kind"] == "raster" and remote == local and (vrt["kind"], vrt["width"]) == ("raster", 64)
    assert "classes" not in local["bands"][0]
    assert cls["bands"][0]["classes"] == [[0, "#e4572e"], [12, "#2e86ab"], [24, "#f3a712"], [36, "#4c956c"]]
    assert "error" not in rot and "error" not in u32 and rot["nodata"] is None and sparse["bands"][0]["hist_range"] == [0, 100]
    assert pal["palette"] and pal["bands"][0]["classes"] == [[0, "#000000"], [1, "#ff0000"], [2, "#00ff00"], [3, "#0000ff"]]
    assert local["bounds"] == pytest.approx([10, 50, 10.64, 50.64]) and local["bands"][0]["min"] == 1
    assert [_opaque(t["png"]) for t in (tile, away, turned, shown)] == [1, 0, 1, 1]
    assert stretched["png"] != tile["png"] and len(local["bands"][0]["hist"]) == 40
    assert (value, nodata, outside) == ({"values": [852.0]}, {"values": [None]}, {"values": None})


def test_a_remote_zip_lists_its_members_and_a_server_without_ranges_is_downloaded(files, bucket, tmp_path):  # noqa: F811
    import zipfile

    with zipfile.ZipFile(tmp_path / "z.zip", "w") as z:
        z.write(files / "six.geojson", "a/six.geojson")
        z.write(files / "tag.geojson", "b/tag.geojson")
        z.writestr("__MACOSX/a/._six.geojson", "x")
    with zipfile.ZipFile(tmp_path / "one.zip", "w") as z:
        z.write(files / "six.geojson", "six.geojson")
    bucket.objects["/v/z.zip"] = (tmp_path / "z.zip").read_bytes()
    _serve(bucket, files, "six.geojson")
    zipped, one = _read(bucket.url("v/z.zip"), tmp_path / "one.zip", WHOLE=0)
    sidecars = [p.name for p in files.glob("t.*") if p.suffix != ".parquet"]
    _serve(bucket, files, *sidecars)
    bucket.ignore_range = True
    whole, shp = _read(bucket.url("v/six.geojson"), bucket.url("v/t.shp"))
    assert (zipped["layers"], zipped["count"], one["count"]) == (["six", "tag"], 602, 600)
    assert (whole["count"], whole["file_size"]) == (600, len(bucket.objects["/v/six.geojson"]))
    assert (shp["count"], shp["crs"]["epsg"], [s["name"] for s in shp["schema"]]) == (3000, 32632, ["id", "name"])
    assert _run(r"""
import io, json, os, sys, tempfile, urllib.request
sys.path.insert(0, sys.argv[1])
import vector_reader as vr
tempfile.tempdir = sys.argv[2]
class Ignored(io.BytesIO):
    status, length, headers = 200, 0, {}
urllib.request.urlopen = lambda req, **k: Ignored() if isinstance(req, urllib.request.Request) else (_ for _ in ()).throw(OSError("down"))
fds = len(os.listdir("/dev/fd"))
for _ in range(50):
    try:
        vr._ranged("http://x/a.geojson", True)
    except OSError:
        pass
print(json.dumps([len(os.listdir("/dev/fd")) - fds, [f for *_, fs in os.walk(f"{sys.argv[2]}/fused-render-vector") for f in fs]]))
""", tmp_path) == [0, []]


def test_convert_places_crs_less_layers_as_lon_lat_and_writes_beside_the_source(tmp_path):
    folder = tmp_path / "proj.v2" / "shapes"
    out = _run(r"""
import json, os, sys
import geopandas as gpd, shapely
sys.path.insert(0, sys.argv[1])
import convert_parquet
os.makedirs(sys.argv[2])
gpd.GeoDataFrame(geometry=[shapely.Point(500000, 5540000)], crs=32632).to_file(f"{sys.argv[2]}/utm.shp")
gpd.GeoDataFrame(geometry=[shapely.Point(9, 50)]).to_file(f"{sys.argv[2]}/bare.shp")
out = convert_parquet.main(sys.argv[2])
print(json.dumps({"path": out["path"], "x": sorted(gpd.read_parquet(out["path"]).geometry.x.round(-3).tolist())}))
""", folder)
    assert out == {"path": f"{folder}.parquet", "x": [500000.0, 500000.0]}
