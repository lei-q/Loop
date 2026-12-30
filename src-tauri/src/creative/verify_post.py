"""Compare the visible player caption to the public post in memory.
Only a yes/no result leaves this process. No image, OCR text or model calls.
"""
import json
import sys
import unicodedata


def normalized(text):
    return "".join(c for c in unicodedata.normalize("NFKC", text).casefold() if c.isalnum())


def matches(post, visible):
    # Require two separate pieces of a longer title. A shared hashtag or
    # channel name alone is insufficient for matching two posts by one author.
    key = normalized(post.split("#", 1)[0])[:24]
    text = normalized(visible)
    if len(key) < 6:
        return False
    if len(key) <= 10:
        return key in text
    return any(key[i:i+5] in text and key[j:j+5] in text
               for i in range(4) for j in range(i+5, len(key)-4)
               if key[i:i+5] != key[j:j+5])


def verify():
    import cv2
    import numpy as np
    from rapidocr_onnxruntime import RapidOCR
    cv2.setNumThreads(1)
    title = json.loads(sys.stdin.buffer.readline())
    screen = cv2.imdecode(np.frombuffer(sys.stdin.buffer.read(), dtype=np.uint8), cv2.IMREAD_COLOR)
    if screen is None:
        return False
    ocr = RapidOCR(intra_op_num_threads=2, inter_op_num_threads=1)
    lines, _ = ocr(screen)
    visible = "".join(text for _, text, score in lines or [] if float(score) >= .65)
    return matches(title, visible)


if __name__ == "__main__":
    sys.exit(0 if verify() else 2)
