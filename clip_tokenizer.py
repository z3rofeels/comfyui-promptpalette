from __future__ import annotations

import logging
import re
import threading
from collections import OrderedDict

logger = logging.getLogger(__name__)

_tokenizer = None
_tokenizer_unavailable = False
_token_cache_lock = threading.Lock()
_token_count_cache: OrderedDict[str, dict] = OrderedDict()
_TOKEN_CACHE_LIMIT = 256
_TOKEN_CACHE_MAX_CHARS = 16384

TOKENS_PER_CHUNK = 75

# Uniform encoder budget table: avoids branching across individual architectures.
ENCODER_PROFILES: dict[str, dict] = {
    "auto": {"encoder": "clip_l", "label": "CLIP-L", "budget": 75, "chunked": True},
    "clip_l": {"encoder": "clip_l", "label": "CLIP-L", "budget": 75, "chunked": True},
    "sd15": {"encoder": "clip_l", "label": "CLIP-L (SD 1.5)", "budget": 75, "chunked": True},
    "sdxl": {"encoder": "clip_l", "label": "CLIP-L (SDXL)", "budget": 75, "chunked": True},
    "illustrious": {"encoder": "clip_l", "label": "CLIP-L (Illustrious)", "budget": 75, "chunked": True},
    "pony": {"encoder": "clip_l", "label": "CLIP-L (Pony)", "budget": 75, "chunked": True},
    "booru": {"encoder": "clip_l", "label": "CLIP-L (Booru)", "budget": 75, "chunked": True},
    "flux": {"encoder": "t5xxl", "label": "T5-XXL (Flux)", "budget": 256, "chunked": False},
    "krea2": {"encoder": "t5xxl", "label": "T5-XXL (Krea 2)", "budget": 256, "chunked": False},
    "krea-2": {"encoder": "t5xxl", "label": "T5-XXL (Krea 2)", "budget": 256, "chunked": False},
    "qwen": {"encoder": "qwen", "label": "Qwen / Z-Image", "budget": 512, "chunked": False},
    "zimage": {"encoder": "qwen", "label": "Z-Image (Qwen)", "budget": 512, "chunked": False},
    "z-image": {"encoder": "qwen", "label": "Z-Image (Qwen)", "budget": 512, "chunked": False},
    "wan": {"encoder": "umt5", "label": "UMT5 (Wan)", "budget": 512, "chunked": False},
    "moss": {"encoder": "moss", "label": "MOSS-Image", "budget": 512, "chunked": False},
    "moss-caption": {"encoder": "moss", "label": "MOSS-Image", "budget": 512, "chunked": False},
    "moss-tags": {"encoder": "moss", "label": "MOSS-Image", "budget": 512, "chunked": False},
    "anima": {"encoder": "anima", "label": "Anima (LLM)", "budget": 256, "chunked": False},
}

_OFFLINE_TOKEN_RE = re.compile(
    r"[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]|[A-Za-z0-9]+(?:'[A-Za-z]+)?|[^\sA-Za-z0-9]",
    re.UNICODE,
)


def _get_clip_l_tokenizer():
    global _tokenizer, _tokenizer_unavailable
    if _tokenizer is not None or _tokenizer_unavailable:
        return _tokenizer
    try:
        # ComfyUI has no public standalone token-count service. Keep this internal import
        # isolated and optional so an upstream tokenizer move cannot break node loading.
        from comfy import sd1_clip

        tokenizer_type = getattr(sd1_clip, "SD1Tokenizer", None)
        if tokenizer_type is None:
            raise RuntimeError("SD1Tokenizer is unavailable")
        _tokenizer = tokenizer_type(embedding_directory=None)
    except Exception as exc:
        logger.warning("CLIP-L token counter is unavailable: %s", exc)
        _tokenizer_unavailable = True
        _tokenizer = None
    return _tokenizer


def clip_counting_applies(clip):
    """True when a CLIP-L style token count is meaningful for this text encoder.

    With no CLIP connected there is nothing to contradict the count, so it stays
    available. For a connected CLIP, only tokenizers built on the CLIP BPE vocab
    (SD1/SDXL/SD3/Flux-style) qualify; Qwen/T5/LLM-style encoders do not.
    """
    if clip is None:
        return True
    tokenizer = getattr(clip, "tokenizer", None)
    if tokenizer is None:
        return False
    return any(hasattr(tokenizer, name) for name in ("clip_l", "clip_g", "clip_h"))


def detect_encoder_profile(clip=None, profile: str = "auto") -> dict:
    """Resolve the active encoder profile metadata from a user hint or connected CLIP."""
    key = str(profile or "auto").strip().lower()
    if key != "auto" and key in ENCODER_PROFILES:
        return dict(ENCODER_PROFILES[key])

    if clip is not None:
        tokenizer = getattr(clip, "tokenizer", None)
        if tokenizer is not None:
            if any(hasattr(tokenizer, attr) for attr in ("qwen", "qwen2", "qwen25", "qwen2_5")):
                return dict(ENCODER_PROFILES["qwen"])
            if hasattr(tokenizer, "umt5"):
                return dict(ENCODER_PROFILES["wan"])
            if hasattr(tokenizer, "t5xxl") and not hasattr(tokenizer, "clip_l"):
                return dict(ENCODER_PROFILES["flux"])
            if any(hasattr(tokenizer, attr) for attr in ("llama", "gemma", "mistral")):
                return dict(ENCODER_PROFILES["moss"])
            if hasattr(tokenizer, "t5xxl") and hasattr(tokenizer, "clip_l"):
                return dict(ENCODER_PROFILES["flux"])

    return dict(ENCODER_PROFILES["auto"])


def estimate_tokens_offline(text: str, mode: str = "clip") -> int:
    """Deterministic subword-aware offline token estimator when a live tokenizer is absent."""
    source = str(text or "").strip()
    if not source:
        return 0
    total = 0
    for match in _OFFLINE_TOKEN_RE.finditer(source):
        tok = match.group(0)
        if len(tok) == 1:
            total += 1
        elif tok.isalpha():
            # Long or underscored words split into multiple BPE/SentencePiece tokens.
            total += 1 if len(tok) <= 6 else 1 + (len(tok) - 4) // 4
        else:
            total += max(1, (len(tok) + 2) // 3)
    if mode == "clip":
        return max(1, total)
    return max(1, round(total * 0.92))


def _copy_token_stats(stats):
    return {
        "tokens": stats["tokens"],
        "chunks": stats["chunks"],
        "per_chunk": list(stats["per_chunk"]),
        "limit_per_chunk": stats["limit_per_chunk"],
    }


def _count_with_tokenizer(tok, source_text: str, *, include_layout: bool = False, limit_per_chunk: int = TOKENS_PER_CHUNK, chunked: bool = True):
    tokenized = tok.tokenize_with_weights(source_text, return_word_ids=True)
    batches = tokenized.get(getattr(tok, "clip_name", "l"))
    if batches is None and tokenized:
        batches = next(iter(tokenized.values()))
    if not batches:
        return {"tokens": 0, "chunks": 0, "per_chunk": [], "limit_per_chunk": limit_per_chunk}

    per_chunk = []
    for batch in batches:
        real = sum(1 for item in batch if len(item) > 2 and item[2] != 0)
        per_chunk.append(real)

    while len(per_chunk) > 1 and per_chunk[-1] == 0:
        per_chunk.pop()
    total_tokens = sum(per_chunk)
    if not per_chunk or total_tokens == 0:
        return {"tokens": 0, "chunks": 0, "per_chunk": [], "limit_per_chunk": limit_per_chunk}

    if not chunked:
        per_chunk = [total_tokens]
        chunks = 1
    else:
        chunks = len(per_chunk)

    result = {
        "tokens": total_tokens,
        "chunks": chunks,
        "per_chunk": per_chunk,
        "limit_per_chunk": limit_per_chunk,
    }
    if include_layout:
        layout = []
        decoder = getattr(getattr(tok, "tokenizer", None), "decode", None)
        for chunk, batch in enumerate(batches):
            for item in batch:
                if len(item) < 3 or item[2] == 0:
                    continue
                if len(layout) >= 512:
                    break
                token = item[0]
                try:
                    label = decoder([token]) if decoder and isinstance(token, int) else str(token)
                except Exception:
                    label = str(token)
                layout.append({"text": label[:80], "weight": float(item[1]), "chunk": chunk + 1 if chunked else 1})
        result["layout"] = layout
        result["layout_omitted"] = max(0, total_tokens - len(layout))
    return result


def count_clip_tokens(text, *, include_layout=False):
    tok = _get_clip_l_tokenizer()
    if tok is None:
        return None

    source_text = text or ""
    can_cache = not include_layout and len(source_text) <= _TOKEN_CACHE_MAX_CHARS
    if can_cache:
        with _token_cache_lock:
            cached = _token_count_cache.get(source_text)
            if cached is not None:
                _token_count_cache.move_to_end(source_text)
                return _copy_token_stats(cached)

    try:
        result = _count_with_tokenizer(tok, source_text, include_layout=include_layout, limit_per_chunk=TOKENS_PER_CHUNK, chunked=True)
    except Exception as exc:
        logger.debug("CLIP-L token count failed", exc_info=exc)
        return None

    if can_cache and result.get("tokens", 0) > 0:
        with _token_cache_lock:
            _token_count_cache[source_text] = _copy_token_stats(result)
            if len(_token_count_cache) > _TOKEN_CACHE_LIMIT:
                _token_count_cache.popitem(last=False)
    return result


def _connected_subtokenizer(clip, encoder: str):
    tokenizer = getattr(clip, "tokenizer", None)
    if tokenizer is None:
        return None
    candidates = {
        "clip_l": ("clip_l", "clip_g", "clip_h"),
        "t5xxl": ("t5xxl",),
        "qwen": ("qwen", "qwen2", "qwen25", "qwen2_5"),
        "umt5": ("umt5", "t5xxl"),
        "moss": ("llama", "gemma", "qwen", "moss"),
        "anima": ("qwen", "t5xxl", "clip_l"),
    }.get(encoder, (encoder,))
    for attr in candidates:
        sub = getattr(tokenizer, attr, None)
        if sub is not None and callable(getattr(sub, "tokenize_with_weights", None)):
            return sub
    return None


def inspect_token_budget(
    text: str,
    *,
    clip=None,
    profile: str = "auto",
    include_layout: bool = False,
) -> dict:
    """Measure or estimate token usage under a model-aware encoder budget."""
    meta = detect_encoder_profile(clip=clip, profile=profile)
    encoder = meta["encoder"]
    budget = int(meta["budget"])
    chunked = bool(meta["chunked"])
    source_text = str(text or "")

    if not source_text.strip():
        return {
            "tokens": 0,
            "chunks": 0,
            "per_chunk": [],
            "limit_per_chunk": budget,
            "budget": budget,
            "chunked": chunked,
            "encoder": encoder,
            "label": meta["label"],
            "estimated": False,
            "over_budget": False,
        }

    stats = None
    estimated = False
    sub_tok = _connected_subtokenizer(clip, encoder) if clip is not None else None
    if sub_tok is not None:
        try:
            stats = _count_with_tokenizer(
                sub_tok,
                source_text,
                include_layout=include_layout,
                limit_per_chunk=budget,
                chunked=chunked,
            )
        except Exception as exc:
            logger.debug("Connected encoder token count failed for %s", encoder, exc_info=exc)
            stats = None

    if stats is None and chunked:
        stats = count_clip_tokens(source_text, include_layout=include_layout)

    if stats is None:
        estimated = True
        tok_count = estimate_tokens_offline(source_text, mode="clip" if chunked else "llm")
        if chunked:
            chunks = max(1, (tok_count + budget - 1) // budget)
            per_chunk = [budget] * (chunks - 1) + [tok_count - budget * (chunks - 1)]
        else:
            chunks = 1
            per_chunk = [tok_count]
        stats = {
            "tokens": tok_count,
            "chunks": chunks,
            "per_chunk": per_chunk,
            "limit_per_chunk": budget,
        }

    total = int(stats.get("tokens") or 0)
    return {
        **stats,
        "budget": budget,
        "chunked": chunked,
        "encoder": encoder,
        "label": meta["label"],
        "estimated": estimated,
        "over_budget": total > budget,
    }
