"""Desktop type, contrast and space header checks, using the local Vite mock only."""
import sys
from playwright.sync_api import expect, sync_playwright


# Render colors into a single pixel so that CSS color-mix and translucent label
# backgrounds use browser compositing. Check solid surfaces only.
def contrast(page, selectors):
    values = page.evaluate("""selectors => {
        const canvas = document.createElement("canvas");
        canvas.width = canvas.height = 1;
        const ctx = canvas.getContext("2d");
        const paint = color => {
            ctx.fillStyle = color;
            ctx.fillRect(0,0,1,1);
        };
        const luminance = () => {
            const rgb = ctx.getImageData(0,0,1,1).data.slice(0,3);
            return [.2126,.7152,.0722].reduce((sum,w,i) => {
                const c = rgb[i]/255;
                return sum + w * (c <= .04045 ? c/12.92 : ((c+.055)/1.055)**2.4);
            },.05);
        };
        return selectors.map(selector => {
            const el = document.querySelector(selector);
            if (!el || !el.getClientRects().length) throw Error(selector);
            const layers = [];
            for(let p=el; p; p=p.parentElement) {
                const s=getComputedStyle(p);
                if(s.backgroundImage!=="none" || Number(s.opacity)!==1) throw Error(selector);
                layers.unshift(s.backgroundColor);
            }
            ctx.clearRect(0,0,1,1);
            layers.forEach(paint);
            const bg=luminance(), style=getComputedStyle(el);
            paint(style.color);
            const fg=luminance();
            return [parseFloat(style.fontSize),Math.max(fg/bg,bg/fg)];
        });
    }""", list(selectors))
    for selector, (size, ratio) in zip(selectors, values):
        minimum, threshold = selectors[selector]
        assert size >= minimum and ratio >= threshold, (selector, size, ratio)


def check_wall(page):
    page.wait_for_function("""() => {
        const cards = [...document.querySelectorAll(".idea-wall .idea-card")]
            .map(card => card.getBoundingClientRect());
        return cards.length > 1 && cards.every((a,i) => cards.slice(i+1).every(b =>
            a.right <= b.left || b.right <= a.left || a.bottom <= b.top || b.bottom <= a.top));
    }""")
    assert not page.evaluate("window.wallResizeErrors")


def spaces(page, width, height, embedded=False):
    page.set_viewport_size(dict(width=width, height=height))
    header_positions = []
    for name, body in [("商务", ".chat-pane"), ("运营", ".ops-body"),
                       ("创意", ".idea-wall"), ("分发", ".bc-content")]:
        page.locator(".rail").get_by_text(name).first.click()
        content = page.locator(body)
        expect(content).to_be_visible()
        head = page.locator(".space-header, .bc-header")
        rect = head.bounding_box()
        main = page.locator(".main").bounding_box()
        title = head.locator("h1")
        expect(title).to_have_css("font-size", "24px")
        title_box = title.bounding_box()
        start = content.bounding_box()["y"] - main["y"]
        assert abs(title_box["y"] + title_box["height"]/2 - main["y"] - 31) < 1, (name, title_box, main, head.inner_text())
        header_positions.append(rect["x"])
        if not embedded:
            assert start <= (110 if name == "分发" else 76), (name, width, start)
        else:
            assert start <= (160 if name == "分发" else 115), (name, start)
        if name in ("运营", "创意", "分发"):
            assert abs(rect["x"] - content.bounding_box()["x"]) < 1
        if name == "创意":
            if width == 1280:
                page.set_viewport_size(dict(width=980, height=720))
                check_wall(page)
                search = head.get_by_role("searchbox")
                search.fill("海报")
                expect(content.locator(".idea-card").first).to_be_visible()
                search.clear()
                page.set_viewport_size(dict(width=width, height=height))
            check_wall(page)
        if name == "分发":
            page.get_by_label("原稿标题", exact=True).fill("长标题测试" * 12)
            page.get_by_label("发布时间", exact=True).select_option("timed")
            calendar = page.get_by_label("定时发布时间", exact=True)
            expect(calendar).to_be_visible()
            theme = "light" if page.locator(".loop.light").count() else "dark"
            expect(calendar).to_have_css("color-scheme", theme)
        bad = page.locator(".space-header, .bc-header, .bc-toolbar").evaluate_all("""heads => {
            const bounds = document.querySelector(".main").getBoundingClientRect();
            return heads.flatMap(h => [h,...h.querySelectorAll("button,input,select,nav")])
                .filter(e => e.getBoundingClientRect().right > bounds.right+1 ||
                    e.scrollWidth>e.clientWidth+1 || e.scrollHeight>e.clientHeight+1)
                .map(e => [e.className,e.outerHTML.slice(0,120)]);
        }""")
        assert not bad, (name, width, bad)
        if name == "分发":
            page.get_by_label("发布时间", exact=True).select_option("now")
            page.get_by_label("原稿标题", exact=True).fill("")
    assert max(header_positions)-min(header_positions) < 1, header_positions


def run(page, url):
    errors = []
    page.on("pageerror", lambda e: errors.append(str(e)))
    page.set_default_timeout(6000)
    page.emulate_media(reduced_motion="reduce")
    page.add_init_script("""window.wallResizeErrors = [];
        window.addEventListener("error", event => {
            if (event.message.includes("ResizeObserver") && document.querySelector(".idea-wall"))
                window.wallResizeErrors.push(event.message);
        });""")
    page.goto(url.rstrip("/") + "/?mock&sma=ready")
    page.locator("#review").wait_for()
    assert page.evaluate("!!window.__mockEmit")
    for theme in ["dark", "light"]:
        expect(page.locator(".loop." + theme)).to_be_visible()
        page.locator(".rail").get_by_text("今天").first.click()
        page.locator(".roster-row").first.wait_for()
        contrast(page, {
            ".today-brief .plain": (13, 4.5), ".daily .copy": (14, 7),
            ".rail .slb": (12, 4.5), ".roster-row em": (12, 4.5),
            ".roster-row small.up": (12, 4.5), ".roster-row small.down": (12, 4.5),
            ".daily .btn.or": (13, 4.5),
        })
        assert page.locator(".roster-labels").evaluate(
            "e => e.clientHeight - parseFloat(getComputedStyle(e).lineHeight) <= 18")
        spaces(page, 1280, 800)
        spaces(page, 1920, 1152)
        page.locator(".theme-trigger").click()
    page.evaluate("localStorage.setItem('loop.phone-display','embedded')")
    page.reload()
    page.locator(".tb-tools [title^='展开手机']").click()
    page.locator(".dock .ph").first.click()
    expect(page.locator(".frame.embedded-phone")).to_be_visible()
    spaces(page, 1100, 800, embedded=True)
    page.locator(".theme-trigger").click()
    spaces(page, 1100, 800, embedded=True)
    page.locator(".pip-close").click()
    expect(page.locator(".frame.embedded-phone")).to_have_count(0)
    assert not errors, errors
    print("Theme contrast, type scale and four space headers passed, including embedded phone.")


if __name__ == "__main__":
    with sync_playwright() as pw:
        browser = pw.chromium.launch(channel="msedge")
        run(browser.new_page(viewport=dict(width=1280, height=800)), sys.argv[1])
        browser.close()
