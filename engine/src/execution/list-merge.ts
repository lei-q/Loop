/**
 * 数列表时跨屏合并列表条目（交给代码数，不让模型自己数）。
 * 真机（小红书设置页、通用设置）：模型拿到了各屏全部文字，仍然漏掉滑出屏幕的条目。
 */

/** 一屏里整理出的列表（设备与感知按控件树整理）。 */
export interface ScreenList {
  items: Array<{ title: string; texts: string[] }>;
  /** 单独成行的文字，多是分组标题。 */
  headers: string[];
  /** false：控件树结构被拍平，整理出来的条目不能当真。 */
  reliable: boolean;
  /** 页面标题（列表容器外的第一段文字），跨屏合并时区分页面。 */
  page?: string;
}

export interface MergedList {
  /** 按首次出现顺序、按标题去重后的条目。 */
  items: Array<{ title: string; texts: string[] }>;
  headers: string[];
  /** 每一屏都可靠才可靠。 */
  reliable: boolean;
  screens: number;
}

export class ListMerger {
  private readonly items = new Map<string, string[]>();
  private readonly headers = new Set<string>();
  private reliable = true;
  private screens = 0;

  add(screen: ScreenList): void {
    this.screens++;
    if (!screen.reliable) this.reliable = false;
    for (const h of screen.headers) this.headers.add(h);
    for (const it of screen.items) {
      const had = this.items.get(it.title);
      // 同一个条目在屏幕边缘可能只露出一部分文字，保留文字多的那次
      if (!had || it.texts.length > had.length) this.items.set(it.title, it.texts);
    }
  }

  result(): MergedList {
    // 某一屏底部只露出分组标题时会被当成条目；别的屏认出它是分组标题，就去掉
    const items = [...this.items.entries()].filter(([t]) => !this.headers.has(t)).map(([title, texts]) => ({ title, texts }));
    return { items, headers: [...this.headers], reliable: this.reliable && this.screens > 0, screens: this.screens };
  }
}
