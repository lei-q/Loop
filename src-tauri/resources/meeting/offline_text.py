"""文字拼接的小工具（不依赖识别模型，界面服务可以直接导入）。"""


PARA_CHARS = 320      # 一个人一直说（讲座、视频）：段落太长就另起一段，时间点也更细


def join(a, b):
    """拼接两句：英文等字母文字之间补一个空格，中文直接接上。"""
    if a and b and not a[-1].isspace() and not b[0].isspace() and (a[-1].isascii() and b[0].isascii()):
        return a + " " + b
    return a + b
