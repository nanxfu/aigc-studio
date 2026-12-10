"""领域异常：请求非法 / 模型加载失败 / 任务队列满。

为什么从 daemon.py 拆出来：这三种异常同时被请求校验（``worker/transport/validator.py``）、
参考图编解码（``worker/inference/reference_codec.py``）与 daemon 的 HTTP 层使用；定义在
独立模块里，被拆出去的子模块才不必反向 import 巨型入口文件（否则循环依赖）。

依赖：无。本模块只依赖标准库，也不读任何全局配置。
"""


class RequestError(ValueError):
    """请求本身不合法 → HTTP 400 invalid_request。"""


class LoadError(RuntimeError):
    """模型加载失败 → HTTP 500 load_failed。"""


class QueueFullError(RuntimeError):
    """任务队列达到上限 → HTTP 429 queue_full。"""


class JobCancelled(RuntimeError):
    """任务被 `/cancel` 中止 → 收尾为 cancelled，不是 failed。

    与 ``RequestError`` 分开：取消是正常的用户动作，不写 ``last_error``、
    不参与失败分类，也不让 Host 触发瞬态重试。
    """


class ArtifactMemoryError(RuntimeError):
    """产物池内存预算耗尽 → HTTP 500 artifact_memory_exhausted。

    单独一类而不是复用 ``LoadError``：Host 需要把它翻译成「调大
    ``AIGC_WORKER_ARTIFACT_MAX_MB`` 或关掉零落盘」，而模型加载失败是另一条处置路径。
    """
