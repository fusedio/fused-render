"""Convert a vector file (.shp/.kml/.kmz/.csv/.zip/...) to GeoParquet, next to the
source file.

Runs in this folder's environment (`pyproject.toml`, SPEC PY-16) and reads the
layers exactly as `vector_reader.py` lists them, FULL file and every layer, so the
output is a faithful conversion even when the preview was capped. Never
overwrites silently: an existing target gets a numbered suffix unless
`overwrite=1`.
"""


def main(file: str = "", overwrite: str = "0"):
    import os
    import time

    if not file:
        return {"error": "no file selected"}
    file = os.path.abspath(os.path.expanduser(file))
    if not os.path.exists(file):
        return {"error": f"not a file: {file}"}

    import geopandas as gpd
    import pandas as pd
    import pyogrio
    import vector_reader

    stem = os.path.splitext(file)[0]
    dst, i = stem + ".parquet", 0
    while os.path.exists(dst) and str(overwrite) != "1":
        i += 1
        dst = f"{stem}_{i}.parquet"

    t0 = time.time()
    try:
        ogr = vector_reader._Ogr(file)
        parts = [pyogrio.read_dataframe(src, layer=layer, **opts) for _, src, layer, opts, *_ in ogr.spans]
        crs = next((p.crs for p in parts if p.crs), None)
        if ogr.tag:
            for part, span in zip(parts, ogr.spans):
                part.insert(0, ogr.tag, span[0])
        gdf = gpd.GeoDataFrame(pd.concat([(p if p.crs else p.set_crs(4326)).to_crs(crs) if crs else p for p in parts],
                                         ignore_index=True), crs=crs)
    except Exception as e:  # noqa: BLE001
        return {"error": f"could not read vector file: {type(e).__name__}: {e}"}
    try:
        gdf.to_parquet(dst, compression="zstd", geometry_encoding="WKB", write_covering_bbox=True)
    except Exception as e:  # noqa: BLE001
        return {"error": f"conversion failed: {type(e).__name__}: {e}"}

    return {
        "ok": True,
        "path": dst,
        "rows": int(len(gdf)),
        "size": os.path.getsize(dst),
        "src_size": vector_reader._size(file),
        "seconds": round(time.time() - t0, 2),
        "crs": (gdf.crs.to_epsg() if gdf.crs else None),
    }


try:
    import fused as _fused
    _udf_main = _fused.udf(main)
except ImportError:
    pass
