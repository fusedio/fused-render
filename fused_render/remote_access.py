"""How a remote (S3) object is reached — the one seam for it.

Two scopes. Folders come from an index the signed-in account has
(`remote_index`, `require_supported`), so only an indexed part of a bucket
can be listed or searched. An object (a file) may be in ANY bucket while
someone is signed in (`require_readable`): a UDF hands out addresses in
buckets nobody indexed, and whether the account may read one is the Fused
server's call when it signs the link, not ours. This module answers for
objects: `head(bucket, key)`, `read_url(bucket, key)`,
`read_range(bucket, key, start, end)` and `sign_read_url(bucket, key)` (the
URL a template reads the object from itself). Every read goes to a link the
Fused server signed for that one object (`remote_buckets.sign`): the plain
URL for a public bucket, a presigned GET for a private one.

**No SSRF.** The caller names a bucket and a key, never a host: the bucket
must be a valid S3 bucket name (`parse_url`), the only host contacted is the
one in the link the Fused server signed for it (an S3 host for a public
bucket, the deployment's own host for a private one, so it cannot be pinned
here), and redirects are never followed.

No import of anything under `fused_render.server` — the router imports this.
"""
from __future__ import annotations

import email.utils
import re
from dataclasses import dataclass
from datetime import datetime, timezone

import httpx

# S3 caps a single key at 1024 bytes of UTF-8.
_KEY_MAX_BYTES = 1024

# S3's bucket naming rules: 3-63 lowercase letters, digits, dots and hyphens,
# a letter or digit at both ends, no ".." and not an IP address. The bucket
# becomes a folder under the remote cache (`remote_fetch._hash_dir`) and the
# host part of a public link, and since any bucket may now be read it comes
# from untrusted text (a UDF's output): nothing outside these rules gets
# through, so it can never be `..`, a dot folder like `.ranges`, or a host.
_BUCKET_RE = re.compile(r"[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]")
_IP_RE = re.compile(r"\d+\.\d+\.\d+\.\d+")

# A HEAD is tiny: 20 s of silence is a dead network, not a slow one.
TIMEOUT = httpx.Timeout(20.0, connect=8.0)

_client = httpx.Client(timeout=TIMEOUT, follow_redirects=False,
                       headers={"User-Agent": "fused-render"})


class RemoteError(Exception):
    """A failure with a contract code (the router maps code -> status).
    `message` is the plain sentence shown to the user."""

    def __init__(self, code: str, message: str, fix: str | None = None):
        super().__init__(message)
        self.code = code
        self.message = message
        #: The screen that fixes the cause (fused_render/fixes.py), when the
        #: raise site knows it; the routers put it on the body as `fix`.
        self.fix = fix


@dataclass(frozen=True)
class ObjectInfo:
    size: int | None
    mtime: float | None
    etag: str | None


# ------------------------------------------------------------------ addresses


def parse_url(s) -> tuple[str, str]:
    """`(bucket, key)` from `s3://bucket/key`, or `RemoteError("bad_url")`.

    Only the canonical spelling: the frontend canonicalises pasted https links
    (`canonicalRemoteUrl`) before calling. `key` is "" for the bucket root and
    keeps a trailing "/" for a prefix. Checks the bucket is a valid S3 bucket
    name, not that it may be read — that is `require_readable` (an object) or
    `require_supported` (a folder).
    """
    if not isinstance(s, str) or not s.strip():
        raise RemoteError("bad_url", "no S3 address given")
    s = s.lstrip()  # only before the scheme: a key may end in whitespace
    try:
        s.encode("utf-8")
    except UnicodeEncodeError:  # a lone surrogate from a JSON body
        raise RemoteError("bad_url", "the S3 address is not valid text") from None
    if not s.lower().startswith("s3://"):
        raise RemoteError("bad_url", "not an S3 address (expected s3://bucket/key)")
    bucket, _, key = s[5:].partition("/")
    if not bucket:
        raise RemoteError("bad_url", "the S3 address has no bucket")
    if not _BUCKET_RE.fullmatch(bucket) or ".." in bucket or _IP_RE.fullmatch(bucket):
        raise RemoteError("bad_url", "not a valid S3 bucket name")
    if "\0" in key:
        raise RemoteError("bad_url", "an S3 key cannot contain a NUL character")
    if len(key.encode("utf-8")) > _KEY_MAX_BYTES:
        raise RemoteError("bad_url", "an S3 key is at most 1024 bytes long")
    # "." / ".." segments are legal key bytes, but an HTTP client or S3 may
    # collapse them in the request path and address a different object.
    if any(seg in (".", "..") for seg in key.split("/")):
        raise RemoteError("bad_url", "an S3 address cannot contain '.' or '..' segments")
    return bucket, key


def resolve_address(s) -> tuple[str, str]:
    """`(bucket, key)` like `parse_url`, also for `fd://<path>` — the team's
    Fused storage, which UDFs hand out — translated to the `s3://` address it
    stands for (`remote_buckets.fd_root`, asked of the Fused server once per
    account). Every route that takes an address from a caller goes through
    here, so the answer always names the canonical `s3://` address."""
    if isinstance(s, str) and s.lstrip()[:5].lower() == "fd://":
        from fused_render import fixes, remote_buckets

        if not remote_buckets.signed_in():
            raise RemoteError("signed_out", "Sign in to Fused to open fd:// locations.",
                              fix=fixes.FUSED_LOGIN)
        try:
            root = remote_buckets.fd_root()
        except remote_buckets.GatewayError as e:
            raise RemoteError("network", f"could not find where fd:// points: {e}") from None
        s = root + s.lstrip()[5:].lstrip("/")
    return parse_url(s)


def canonical_url(bucket: str, key: str) -> str:
    return f"s3://{bucket}/{key}"


def require_readable(bucket: str) -> str:
    """`bucket`, or `RemoteError("signed_out")` when nobody is signed in: the
    check for an OBJECT (stat, read, download, sign), which may be in any
    bucket. Whether the account may read it is decided when the Fused server
    signs the link (`remote_buckets.sign`); a refusal there is `not_public`.
    Callers run this before any network call, and before serving a cached
    copy."""
    from fused_render import fixes, remote_buckets

    if not remote_buckets.signed_in():
        raise RemoteError("signed_out", "Sign in to Fused to open S3 locations.",
                          fix=fixes.FUSED_LOGIN)
    return bucket


def require_supported(bucket: str) -> str:
    """`bucket`, or `RemoteError("unsupported_bucket")` unless the signed-in
    account has an index in it — `signed_out` when there is no account to
    ask. The check for a FOLDER (list, search): folders come from an index
    only. Callers run this before any network call.

    Two codes, not one: "signed out" has a fix (the sign-in screen) and "no
    index here" has none, and a client can only offer the button when the
    code tells them apart (fixes.ts reads `signed_out`)."""
    from fused_render import fixes, remote_buckets

    if remote_buckets.resolve(bucket, "") is None:
        if not remote_buckets.signed_in():
            raise RemoteError("signed_out", "Sign in to Fused to open S3 locations.",
                              fix=fixes.FUSED_LOGIN)
        raise RemoteError("unsupported_bucket",
                          f"The {bucket} bucket is not indexed for your account, so its "
                          "folders cannot be listed; a file in it opens by its full address.")
    return bucket


# ------------------------------------------------------- shared HTTP handling


def clean_etag(value: str | None) -> str | None:
    """An ETag header without its quotes or weak prefix."""
    if not value:
        return None
    value = value.strip()
    if value.startswith("W/"):
        value = value[2:]
    return value.strip('"') or None


def error_for_status(status: int, what: str) -> RemoteError:
    """The RemoteError for a non-success HTTP status on `what`."""
    if status == 404:
        return RemoteError("not_found", f"{what} does not exist")
    if status == 403:
        return RemoteError("not_public", f"{what} is not publicly readable")
    return RemoteError("network", f"S3 answered HTTP {status} for {what}")


def http_date(value: str | None) -> float | None:
    """An HTTP date header as an epoch time, or None."""
    if not value:
        return None
    try:
        return email.utils.parsedate_to_datetime(value).timestamp()
    except (TypeError, ValueError, IndexError):
        return None


# -------------------------------------------------------------------- objects


def read_url(bucket: str, key: str) -> str:
    """The https URL a plain GET (with Range) downloads the object from."""
    return sign_read_url(bucket, key).url


@dataclass(frozen=True)
class SignedUrl:
    """A URL that reads one object with plain HTTPS GETs (Range included) and
    no other credentials. `expires_at` is an epoch time, or None when the URL
    does not expire."""
    url: str
    expires_at: float | None


def sign_read_url(bucket: str, key: str) -> SignedUrl:
    """The URL a page or template reads `s3://bucket/key` from directly
    (`fused.s3.sign`, `POST /api/remote/sign`).

    Signing is the authorization point: the Fused server signs for the
    signed-in account (an object in any bucket; one it may not read comes
    back refused, or as a link S3 answers 403), and the caller gets a URL for
    that one object, never a credential. A public bucket's URL is plain and never
    expires; a private one's is presigned by the Fused server (fused-py) and
    `expires_at` says when. Signed links are cached in memory until near
    their expiry, so only the first read of an object pays the round trip."""
    from fused_render import remote_buckets

    require_readable(bucket)
    if not key or key.endswith("/"):
        raise RemoteError("bad_url", "a folder has no bytes to read — sign an object, not a prefix")
    try:
        url, expires_at = remote_buckets.sign(bucket, key)
    except remote_buckets.GatewayError as e:
        raise RemoteError("not_public", f"{canonical_url(bucket, key)} could not be signed: {e}") from None
    return SignedUrl(url=url, expires_at=expires_at)


def live_page(bucket: str, prefix: str, cursor: str | None,
              limit: int) -> tuple[list[dict], str | None, bool]:
    """One page of a folder no index covers, listed live by the Fused server
    (`remote_buckets.list_live`): `(entries, next cursor or None, capped)`,
    entries `{key, name, is_dir, size, mtime}` (a folder's size and mtime
    unknown); `capped` when the folder holds more than the listing keeps
    (`remote_buckets.LIST_MAX`), so the last page is not the whole folder.
    The cursor is an offset into the listing. A folder the server will not
    list is `unsupported_bucket` (a file in it still reads by its address);
    an empty one is `not_found` — S3 has no empty folders."""
    from fused_render import remote_buckets

    if cursor is not None and not (cursor.isdigit() and len(cursor) <= 9):
        raise RemoteError("bad_url", "the listing cursor is not valid")
    try:
        entries, capped = remote_buckets.list_live(bucket, prefix)
    except remote_buckets.GatewayError:
        raise RemoteError("unsupported_bucket",
                          f"Fused could not list {canonical_url(bucket, prefix)} (the bucket has "
                          "no index and the Fused server does not list it); a file in it still "
                          "opens by its full address.") from None
    if not entries and prefix:
        raise RemoteError("not_found", f"{canonical_url(bucket, prefix)} does not exist "
                                       "(or holds nothing)")
    start = int(cursor or 0)
    page = entries[start:start + limit]
    more = start + limit < len(entries)
    return page, (str(start + limit) if more else None), capped


def iso_utc(ts: float | None) -> str | None:
    """An epoch time as ISO-8601 UTC (`2026-04-26T02:05:41Z`); None for an
    unknown time (None or 0, the index's placeholder)."""
    if not ts:
        return None
    try:
        return datetime.fromtimestamp(ts, tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    except (OverflowError, OSError, ValueError):
        return None


# ------------------------------------------------------------------- ranges
#
# A range is a Python slice of the object's bytes: `obj[start:end]`, `end`
# exclusive, None = to the end, a negative value counted from the end. So
# `(-65536, None)` is the last 64 KiB and `(0, 4096)` the first 4 KiB — no
# HTTP Range vocabulary leaks to callers. `max_bytes` caps the window's
# length after it is resolved against the object size.

#: Bytes per chunk handed to the caller.
RANGE_CHUNK = 64 * 1024


def resolve_range(start: int, end: int | None, size: int,
                  max_bytes: int | None = None) -> tuple[int, int]:
    """`(first, stop)` of `obj[start:end]` for an object of `size` bytes,
    stop exclusive and at most `max_bytes` past first. A non-negative
    `start` at or past the end is `range_not_satisfiable` (what S3 answers
    for it); a negative one before the start clamps to 0, like a slice."""
    if start >= 0 and start >= size:
        raise RemoteError("range_not_satisfiable",
                          f"offset {start} is past the end of the object ({size} bytes)")
    window = range(size)[slice(start, end)]
    first = window.start
    stop = max(first, window.stop)
    if max_bytes is not None:
        stop = min(stop, first + max(0, max_bytes))
    return first, stop


class RangeBody:
    """The bytes of one resolved range, as an iterator of chunks.

    `info` is the object, `start`/`end` the window actually served (end
    exclusive). Iterating stops after exactly `end - start` bytes whatever
    the source sends, and raises `RemoteError("network")` if it ends short.
    `close()` releases the source (an HTTP response, a file); it is safe to
    call more than once and from another thread, and must be called even
    when the body is never iterated."""

    def __init__(self, chunks, closer, info: ObjectInfo, start: int, end: int,
                 skip: int = 0, what: str = "the object"):
        self._chunks = chunks
        self._closer = closer
        self._skip = skip
        self._what = what
        self._closed = False
        self.info = info
        self.start = start
        self.end = end

    def __iter__(self):
        skip, left = self._skip, self.end - self.start
        try:
            for chunk in self._chunks:
                if skip:
                    if len(chunk) <= skip:
                        skip -= len(chunk)
                        continue
                    chunk, skip = chunk[skip:], 0
                if len(chunk) >= left:
                    if left:
                        yield chunk[:left]
                    left = 0
                    break
                left -= len(chunk)
                yield chunk
        except (httpx.HTTPError, httpx.StreamError, OSError) as e:
            raise RemoteError("network", f"reading {self._what} failed: {e}") from None
        finally:
            self.close()
        if left:
            raise RemoteError("network", f"{self._what} ended {left} bytes early")

    def close(self) -> None:
        if self._closed:
            return
        self._closed = True
        try:
            self._closer()
        except Exception:  # noqa: BLE001 - releasing must never raise
            pass


def _content_range(value: str | None) -> tuple[int, int, int] | None:
    """`(first, last, total)` of `bytes first-last/total`, else None."""
    m = re.fullmatch(r"bytes (\d+)-(\d+)/(\d+)", (value or "").strip())
    return (int(m[1]), int(m[2]), int(m[3])) if m else None


def _http_range(start: int, end: int | None, max_bytes: int | None) -> str:
    """The narrowest `Range` header that covers `obj[start:end]` (capped)."""
    if start < 0:
        # Suffix form: the server resolves it against the size in one trip.
        return f"bytes={start}"
    stop = end if end is not None and end >= 0 else None
    if max_bytes is not None:
        stop = start + max_bytes if stop is None else min(stop, start + max_bytes)
    if stop is None or stop <= start:
        return f"bytes={start}-"
    return f"bytes={start}-{stop - 1}"


def read_range(bucket: str, key: str, start: int, end: int | None = None, *,
               max_bytes: int | None = None) -> tuple[RangeBody, ObjectInfo]:
    """`obj[start:end]` of `s3://bucket/key` (see "ranges" above): one ranged
    GET, never a HEAD — size, etag and the resolved window come from the
    response itself. Returns `(body, info)`; `body.start`/`body.end` is the
    window served. The response is open when this returns (status already
    checked), so a caller can still answer an error before streaming; it
    MUST `body.close()` (iterating to the end does it).

    Errors are `RemoteError` with `head`'s codes, plus
    `range_not_satisfiable` for a start past the end. A server that ignores
    `Range` (200) is honoured only for a window starting at 0; otherwise it
    is a `network` error rather than a download of the whole object."""
    url = read_url(bucket, key)
    what = canonical_url(bucket, key)
    # Raw bytes, never a decoded body: the window is in object bytes.
    headers = {"Range": _http_range(start, end, max_bytes),
               "Accept-Encoding": "identity"}
    try:
        r = _client.send(_client.build_request("GET", url, headers=headers), stream=True)
    except httpx.HTTPError as e:
        raise RemoteError("network", f"could not reach S3 for {what}: {e}") from None
    try:
        if r.status_code == 416:
            raise RemoteError("range_not_satisfiable", _past_end(r, start, what))
        if r.status_code == 206:
            cr = _content_range(r.headers.get("content-range"))
            if cr is None:
                raise RemoteError("network", f"S3 sent an unreadable byte range for {what}")
            served_from, size = cr[0], cr[2]
        elif r.status_code == 200:
            length = r.headers.get("content-length")
            if not (length and length.isdigit()):
                raise RemoteError("network", f"S3 sent {what} without a length")
            served_from, size = 0, int(length)
        else:
            raise error_for_status(r.status_code, what)
        info = ObjectInfo(size=size, mtime=http_date(r.headers.get("last-modified")),
                          etag=clean_etag(r.headers.get("etag")))
        first, stop = resolve_range(start, end, size, max_bytes)
        if first < served_from:
            raise RemoteError("network", f"S3 sent the wrong byte range for {what}")
        if r.status_code == 200 and first > 0:
            raise RemoteError("network", f"S3 ignored the byte range for {what}; "
                                         "refusing to download the whole object")
    except BaseException:
        r.close()
        raise
    body = RangeBody(r.iter_raw(RANGE_CHUNK), r.close, info, first, stop,
                     skip=first - served_from, what=what)
    return body, info


def _past_end(r: httpx.Response, start: int, what: str) -> str:
    """The 416 message, with the object size when S3's error body says it."""
    size = None
    try:
        buf = b""
        for chunk in r.iter_raw(4096):
            buf += chunk
            if len(buf) >= 4096:
                break
        m = re.search(rb"<ActualObjectSize>(\d+)</ActualObjectSize>", buf)
        size = int(m[1]) if m else None
    except httpx.HTTPError:
        pass
    if size is None:
        return f"offset {start} is past the end of {what}"
    return f"offset {start} is past the end of {what} ({size} bytes)"


def head(bucket: str, key: str) -> ObjectInfo:
    """Size, modified time and ETag of an object. A one-byte ranged GET, not
    a HEAD: a presigned GET link refuses any other method."""
    try:
        body, info = read_range(bucket, key, 0, 1)
    except RemoteError as e:
        if e.code == "range_not_satisfiable":  # an empty object has no byte 0
            return ObjectInfo(size=0, mtime=None, etag=None)
        raise
    body.close()
    return info
