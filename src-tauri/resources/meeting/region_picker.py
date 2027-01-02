"""在屏幕上拖出一个录屏区域（单独进程运行，避免和界面线程打架）。

python region_picker.py x y w h     （要覆盖的那块显示器，物理像素）
输出一行 JSON：{"x":..,"y":..,"w":..,"h":..}，取消时输出 {}
"""
import ctypes
import json
import sys
import tkinter as tk

ctypes.windll.shcore.SetProcessDpiAwareness(2)        # 用真实像素，和录屏的坐标一致

mx, my, mw, mh = (int(v) for v in sys.argv[1:5])
root = tk.Tk()
root.overrideredirect(True)
root.attributes("-topmost", True)
root.attributes("-alpha", 0.35)
root.geometry(f"{mw}x{mh}+{mx}+{my}")
root.configure(bg="black", cursor="crosshair")
cv = tk.Canvas(root, bg="black", highlightthickness=0)
cv.pack(fill="both", expand=True)
scale = max(1.0, mh / 1080)
font = ("Microsoft YaHei", int(16 * scale))
cv.create_text(mw // 2, int(60 * scale), fill="white", font=font,
               text="按住鼠标拖出要录的区域，松开确认；按 Esc 取消，按回车录整块屏幕")
state = {"x0": 0, "y0": 0, "rect": None, "label": None}
result = {}


def down(e):
    state["x0"], state["y0"] = e.x, e.y
    for k in ("rect", "label"):
        if state[k]:
            cv.delete(state[k])
    state["rect"] = cv.create_rectangle(e.x, e.y, e.x, e.y, outline="#FF5A1F", width=max(2, int(3 * scale)), fill="white")
    state["label"] = cv.create_text(e.x, e.y - 14 * scale, fill="white", font=font, anchor="sw")


def move(e):
    if state["rect"]:
        cv.coords(state["rect"], state["x0"], state["y0"], e.x, e.y)
        cv.itemconfigure(state["label"], text=f"{abs(e.x - state['x0'])} × {abs(e.y - state['y0'])}")
        cv.coords(state["label"], min(e.x, state["x0"]), min(e.y, state["y0"]) - 8 * scale)


def up(e):
    x0, y0 = min(state["x0"], e.x), min(state["y0"], e.y)
    w, h = abs(e.x - state["x0"]), abs(e.y - state["y0"])
    if w < 64 or h < 64:                 # 太小当作误点
        return
    result.update(x=mx + x0, y=my + y0, w=w - w % 2, h=h - h % 2)
    root.destroy()


def whole(_e=None):
    result.update(x=mx, y=my, w=mw - mw % 2, h=mh - mh % 2)
    root.destroy()


cv.bind("<ButtonPress-1>", down)
cv.bind("<B1-Motion>", move)
cv.bind("<ButtonRelease-1>", up)
root.bind("<Escape>", lambda e: root.destroy())
root.bind("<Return>", whole)
root.after(100, root.focus_force)
root.mainloop()
print(json.dumps(result))
