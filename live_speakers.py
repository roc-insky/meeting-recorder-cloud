"""实时转写的说话人区分：对每个定稿句子算声纹向量，在线聚类成 发言人A/B/C…。

单路麦克风里的不同人只能靠声纹区分：每句话的向量与已有的人（类中心）比余弦相似度，
够像就归到同一个人，否则新开一个。若某个人的类中心与用户已登记的声纹足够接近，
就直接用登记的名字（介于高低阈值之间时标“疑似”），否则用 发言人A、发言人B …

本模块不加载任何模型：向量由调用方传入的 embedder(samples)->list[float] 提供，
登记声纹由调用方以 [(名字, 向量)] 传入，便于单测，也让开发/生产各自接自己的模型与存储。
"""
from __future__ import annotations

import math
import threading
from typing import Callable, Sequence

#: 同一个人的两句话相似度至少要到这个值才并成一个人（3D-Speaker 短句：同人约 0.5~0.8，异人 <0.3）。
CLUSTER_THRESHOLD = 0.45
#: 太短的句子（“好的”“嗯”）声纹不可靠：沿用上一位说话人，不单独成人。
MIN_EMBED_SECONDS = 1.0
SAMPLE_RATE = 16000
LABEL_PREFIX = "发言人"


def letter_label(index: int) -> str:
    """0→发言人A … 25→发言人Z，26 起用数字（26→发言人27）。"""
    if index < 26:
        return LABEL_PREFIX + chr(ord("A") + index)
    return f"{LABEL_PREFIX}{index + 1}"


def _norm(vec: Sequence[float]) -> list[float]:
    length = math.sqrt(sum(v * v for v in vec))
    if not math.isfinite(length) or length == 0.0:
        raise ValueError("bad embedding")
    return [v / length for v in vec]


def _cosine(left: Sequence[float], right: Sequence[float]) -> float | None:
    if len(left) != len(right) or not left:
        return None
    return sum(a * b for a, b in zip(left, right))  # 两边都已单位化


class _Cluster:
    def __init__(self, cluster_id: str, vector: list[float]):
        self.id = cluster_id
        self.sum = list(vector)
        self.count = 1
        self.centroid = list(vector)
        self.name: str | None = None
        self.suspect = False
        self.letter: str | None = None

    def add(self, vector: list[float]) -> None:
        self.sum = [a + b for a, b in zip(self.sum, vector)]
        self.count += 1
        self.centroid = _norm(self.sum)


class SpeakerTracker:
    """线程安全；identify 失败（模型缺失等）返回 None，调用方照常只出文字。"""

    def __init__(
        self,
        embedder: Callable[[object], Sequence[float]],
        *,
        profiles: Sequence[tuple[str, Sequence[float]]] = (),
        high: float = 0.5,
        low: float = 0.35,
        cluster_threshold: float = CLUSTER_THRESHOLD,
        min_embed_seconds: float = MIN_EMBED_SECONDS,
    ):
        self._embed = embedder
        self._profiles: list[tuple[str, list[float]]] = []
        for name, vec in profiles:
            try:
                self._profiles.append((name, _norm(vec)))
            except (ValueError, TypeError):
                continue
        self._high = high
        self._low = low
        self._threshold = cluster_threshold
        self._min = min_embed_seconds
        self._clusters: list[_Cluster] = []
        self._letters = 0
        self._last: _Cluster | None = None
        self._lock = threading.Lock()

    def _view(self, cluster: _Cluster) -> dict:
        label = cluster.name or cluster.letter or ""
        return {
            "speaker_id": cluster.id,
            "speaker_label": label,
            "speaker_suspect": cluster.suspect,
        }

    def _match_profile(self, cluster: _Cluster) -> None:
        best_name, best = None, None
        for name, vec in self._profiles:
            score = _cosine(vec, cluster.centroid)
            if score is not None and (best is None or score > best):
                best_name, best = name, score
        if best is not None and best >= self._low:
            cluster.name = best_name
            cluster.suspect = best < self._high
        else:
            cluster.name = None
            cluster.suspect = False

    def identify(self, samples) -> dict | None:
        seconds = len(samples) / SAMPLE_RATE
        with self._lock:
            if seconds < self._min and self._last is not None:
                return self._view(self._last)
            try:
                vector = _norm(list(self._embed(samples)))
            except Exception:  # noqa: BLE001 声纹出错绝不能影响转写文字
                return None
            best, best_score = None, None
            for cluster in self._clusters:
                score = _cosine(cluster.centroid, vector)
                if score is not None and (best_score is None or score > best_score):
                    best, best_score = cluster, score
            if best is not None and best_score >= self._threshold:
                best.add(vector)
                cluster = best
            else:
                cluster = _Cluster(f"live-{len(self._clusters) + 1}", vector)
                self._clusters.append(cluster)
            if cluster.name is None or cluster.count > 1:
                self._match_profile(cluster)
            if cluster.name is None and cluster.letter is None:
                cluster.letter = letter_label(self._letters)
                self._letters += 1
            self._last = cluster
            return self._view(cluster)
