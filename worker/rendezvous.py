"""Worker 会合点发布（ntfy topic + Colab endpoint_file 原子落盘）。

冷启动安全：仅使用 Python 标准库。
注意：ntfy 必须使用 ``Content-Type: text/plain``，否则会被 ntfy 当成 publish directives 解析失败。
"""

from __future__ import annotations

import json
import os
import time
import urllib.parse
import urllib.request
from typing import Any, Callable

LogFn = Callable[[str], Any]


def ntfy_publish(
    payload: dict[str, Any],
    label: str,
    *,
    topic: str,
    server: str,
    protocol_version_fn: Callable[[], str],
    log_fn: LogFn,
    sleep_fn: Callable[[float], None] = time.sleep,
) -> bool:
    """发布一条 JSON 字符串到 ntfy topic。"""
    if not topic:
        log_fn(f"[ntfy] 未配置 topic，跳过 {label} 发布")
        return False
    body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    url = f"{server}/{urllib.parse.quote(topic)}"
    for attempt in range(1, 4):
        try:
            request = urllib.request.Request(
                url,
                data=body,
                method="POST",
                headers={
                    "Content-Type": "text/plain",
                    "User-Agent": f"imagen-daemon/{protocol_version_fn()}",
                },
            )
            with urllib.request.urlopen(request, timeout=15) as response:
                response.read()
            log_fn(f"[ntfy] {label} 已发布（{len(body)} 字节）")
            return True
        except Exception as exc:
            log_fn(f"[ntfy] {label} 第 {attempt} 次发布失败：{type(exc).__name__}: {exc}")
            sleep_fn(2 * attempt)
    log_fn(f"[ntfy] {label} 发布最终失败，Host 侧需要靠超时兜底")
    return False


def write_endpoint_file(
    payload: dict[str, Any],
    *,
    path: str,
    log_fn: LogFn,
) -> bool:
    """Colab 会合：把 ready/error 事件原子写入 Host 指定文件，不依赖 ntfy。"""
    if not path:
        return False
    try:
        directory = os.path.dirname(path)
        if directory:
            os.makedirs(directory, exist_ok=True)
        temp = f"{path}.tmp"
        with open(temp, "w", encoding="utf-8") as handle:
            json.dump(payload, handle, ensure_ascii=False)
        os.replace(temp, path)
        log_fn(f"[endpoint] 已写入 {path}")
        return True
    except Exception as exc:  # noqa: BLE001 - 落盘失败不能拖垮启动
        log_fn(f"[endpoint] 写入失败：{type(exc).__name__}: {exc}")
        return False
