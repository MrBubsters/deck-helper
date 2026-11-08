"""Tiny HTTP layer: stdlib only, per-host rate limiting, sqlite response cache."""

from __future__ import annotations

import json
import sqlite3
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from typing import Any

from . import config


class HttpError(RuntimeError):
    def __init__(self, status: int, url: str, body: str = ""):
        self.status = status
        self.url = url
        self.body = body
        super().__init__(f"HTTP {status} for {url}: {body[:300]}")


# Minimum seconds between requests to each host (be a good citizen).
_RATE = {
    "api.scryfall.com": 0.1,
    "json.edhrec.com": 0.25,
    "api2.moxfield.com": 1.0,
    "archidekt.com": 1.0,
    "backend.commanderspellbook.com": 0.5,
}
_last: dict[str, float] = {}
_lock = threading.Lock()


def _throttle(host: str) -> None:
    gap = _RATE.get(host, 0.2)
    with _lock:
        wait = _last.get(host, 0) + gap - time.monotonic()
        if wait > 0:
            time.sleep(wait)
        _last[host] = time.monotonic()


class Cache:
    """SQLite response cache, safe to use from several threads (the web server runs requests in a pool).

    sqlite3 connections may only be used by the thread that created them, so each thread gets its own.
    WAL mode plus a busy timeout lets concurrent writers wait for each other instead of failing.
    """

    def __init__(self) -> None:
        config.CACHE_DIR.mkdir(parents=True, exist_ok=True)
        self.path = config.CACHE_DIR / "http.sqlite"
        self._local = threading.local()
        db = self.db
        db.execute("PRAGMA journal_mode=WAL")
        db.execute("CREATE TABLE IF NOT EXISTS cache (key TEXT PRIMARY KEY, fetched REAL, body TEXT)")
        db.commit()

    @property
    def db(self) -> sqlite3.Connection:
        conn = getattr(self._local, "conn", None)
        if conn is None:
            conn = sqlite3.connect(self.path, timeout=30)
            self._local.conn = conn
        return conn

    def get(self, key: str, ttl: int) -> Any | None:
        if ttl <= 0:
            return None
        row = self.db.execute("SELECT fetched, body FROM cache WHERE key=?", (key,)).fetchone()
        if row and time.time() - row[0] < ttl:
            return json.loads(row[1])
        return None

    def put(self, key: str, value: Any) -> None:
        self.db.execute(
            "INSERT OR REPLACE INTO cache VALUES (?, ?, ?)", (key, time.time(), json.dumps(value))
        )
        self.db.commit()

    def clear(self, prefix: str = "") -> int:
        cur = self.db.execute("DELETE FROM cache WHERE key LIKE ?", (prefix + "%",))
        self.db.commit()
        return cur.rowcount


_cache: Cache | None = None


def cache() -> Cache:
    global _cache
    if _cache is None:
        with _lock:
            if _cache is None:
                _cache = Cache()
    return _cache


def request_json(
    method: str,
    url: str,
    *,
    params: dict | None = None,
    body: Any = None,
    headers: dict | None = None,
    ttl: int = 0,
    retries: int = 3,
) -> Any:
    if params:
        url = f"{url}?{urllib.parse.urlencode(params)}"
    key = f"{method} {url} {json.dumps(body, sort_keys=True) if body is not None else ''}"
    if method == "GET" or (method == "POST" and ttl > 0):
        hit = cache().get(key, ttl)
        if hit is not None:
            return hit

    hdrs = {"User-Agent": config.USER_AGENT, "Accept": "application/json"}
    hdrs.update(headers or {})
    data = None
    if body is not None:
        data = json.dumps(body).encode()
        hdrs["Content-Type"] = "application/json"

    host = urllib.parse.urlparse(url).netloc
    for attempt in range(retries):
        _throttle(host)
        req = urllib.request.Request(url, data=data, headers=hdrs, method=method)
        try:
            with urllib.request.urlopen(req, timeout=30) as resp:
                result = json.loads(resp.read().decode())
            if ttl > 0:
                cache().put(key, result)
            return result
        except urllib.error.HTTPError as e:
            text = e.read().decode(errors="replace")
            if e.code == 429 or e.code >= 500:
                time.sleep(1.5 * (attempt + 1))
                continue
            raise HttpError(e.code, url, text) from None
        except urllib.error.URLError:
            if attempt == retries - 1:
                raise
            time.sleep(1.5 * (attempt + 1))
    raise HttpError(429, url, "gave up after retries")


def get_json(url: str, **kw: Any) -> Any:
    return request_json("GET", url, **kw)
