"""冷启动分项耗时的唯一格式化 / 解析点（``[boot-timing]`` 行）。

为什么单独成模块：启动链路上有**两段**互不相邻的计时（``worker/daemon.py`` 的依赖安装、
``worker/runtime.py`` 的 GPU 探测 + 预加载），此前各写各的文本：一段用
``deps_check=/pip=/verify=``，另一段用 ``cuda_probe=/install_deps=/preload=/total=``。
同一份日志里两套口径既不能脚本化比较，也无法和 ``server/traces.js`` 的本地账本对齐。

统一后的约束：

1. **一行一条 stage，``key=value`` 空格分隔**：前缀固定 ``[boot-timing]``，第二个字段固定
   ``stage=``，其余按 key 排序无关（调用方决定顺序，解析方只按键取值）。
2. **时长一律 ``*_ms`` 整数**：与 ``server/traces.js`` 的 ``NUMERIC_FIELDS``
   （``loadMs`` / ``totalMs`` / ``downloadMs`` …）同名同单位，真机 A/B 时可直接把
   ``load_ms`` 当 ``loadMs`` 用，不需要在账本侧再换算一次秒。
   字段对应关系：``load_ms`` ↔ ``loadMs``、``total_ms`` ↔ ``totalMs``；
   ``probe_ms`` / ``install_ms`` / ``verify_ms`` 是启动期独有的分段，账本暂无同名列。
3. **值必须是无空白 token**：日志环按行切、Host 按行拉取，值里出现空格会把 A/B 脚本的
   正则打断。这里统一把空白替换成 ``_``，不做静默丢弃（"缺字段"比"值被改写"更难排查）。
4. **纯标准库、无副作用**：Kaggle / Colab 在依赖装完前就要 import 本模块。

用法::

    log(format_boot_timing("deps", probe_ms=12, install_ms=0, verify_ms=3, total_ms=15))
    # [boot-timing] stage=deps probe_ms=12 install_ms=0 verify_ms=3 total_ms=15

    parsed = parse_boot_timing(line)   # {'stage': 'deps', 'probe_ms': '12', ...}
"""

from __future__ import annotations

import re

PREFIX = "[boot-timing]"

# 只允许「像标识符 / 数字 / 路径片段」的值，避免把整句文案塞进结构化行。
_TOKEN_RE = re.compile(r"[^A-Za-z0-9_.:/()+\-\[\]=,]+")


def to_ms(seconds: float | None) -> int | None:
    """秒 → 整数毫秒；``None`` 原样返回（调用方据此省略字段）。

    非负数取整（四舍五入），负值/非数值按 0 处理：计时异常不该让日志行出现负时长，
    更不该让启动链路为了一个观测值抛异常。
    """
    if seconds is None:
        return None
    try:
        value = float(seconds)
    except (TypeError, ValueError):
        return 0
    if value != value:  # NaN
        return 0
    return max(0, int(round(value * 1000)))


def _token(value: object) -> str:
    text = str(value).strip()
    if not text:
        return "-"
    return _TOKEN_RE.sub("_", text)


def format_boot_timing(stage: str, **fields: object) -> str:
    """拼一行 ``[boot-timing] stage=… k=v …``；``None`` 字段被省略。"""
    parts = [PREFIX, f"stage={_token(stage)}"]
    for key, value in fields.items():
        if value is None:
            continue
        parts.append(f"{_token(key)}={_token(value)}")
    return " ".join(parts)


def parse_boot_timing(line: str) -> dict[str, str]:
    """把一行 ``[boot-timing]`` 解析回字典；不是该格式时返回空字典。

    只做「按空白切 + 首个 ``=`` 分割」，不猜类型：调用方要数字时自己 ``int()``，
    这样新增字段不需要同步改解析器（旧 A/B 脚本也不会因为多一个键就崩）。
    """
    text = str(line or "").strip()
    index = text.find(PREFIX)
    if index < 0:
        return {}
    fields: dict[str, str] = {}
    for token in text[index + len(PREFIX) :].split():
        key, sep, value = token.partition("=")
        if not sep or not key:
            continue
        fields[key] = value
    return fields
