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


def chat(page, embedded=False):
    page.set_viewport_size(dict(width=1100 if embedded else 1280, height=800))
    loc = page.locator
    loc('.rail [title="对话"]').click()
    loc(".th .bx").first.click()
    box = loc("[data-loop-composer]")
    box.fill("保留这条草稿")
    loc(".ws-toggle").click()
    tabs = loc(".workspace-tabs")
    expect(tabs).to_have_css("background-color", "rgba(0, 0, 0, 0)")
    expect(loc(".tb")).to_have_css("box-shadow", "none")
    expect(loc(".rail")).to_have_css("border-right-width", "0px")
    expect(loc(".cl")).to_have_css("border-right-width", "0px")
    expect(loc(".workspace-panel")).to_have_css("border-left-width", "0px")
    for sel in (".cc-h", ".workspace-tabs"):
        expect(loc(sel)).to_have_css("border-bottom-width", "0px")
    expect(loc(".comp")).to_have_css("border-width", "1px")
    if embedded:
        expect(loc(".ws-close")).to_be_visible()
    else:
        left, right = [loc(s).bounding_box() for s in (".cl", ".workspace-panel")]
        assert abs(left["y"]-right["y"]) < 1 and abs(left["height"]-right["height"]) < 1
        expect(loc(".ws-close")).to_be_hidden()
    active = tabs.locator('[aria-pressed="true"]')
    expect(active).to_have_text("话题工作区")
    expect(loc(".ws-empty")).to_be_visible()
    other = tabs.locator('[aria-pressed="false"]')
    other.hover()
    expect(active).to_have_text("话题工作区")
    active.focus()
    page.keyboard.press("Tab")
    expect(other).to_be_focused()
    expect(other).to_have_css("outline-style", "solid")
    page.keyboard.press("Enter")
    expect(active).to_have_text("记忆与账号动态")
    expect(loc(".schedule-item").first).to_have_css("border-top-width", "0px")
    for prop in ("background-color", "border-radius", "font-weight"):
        reference = loc(".th.on .tt" if prop == "font-weight" else ".th.on")
        expect(active).to_have_css(prop, reference.evaluate("(e,p) => getComputedStyle(e).getPropertyValue(p)", prop))
    expect(active).to_have_css("height", "32px")
    expect(active).to_have_css("border-radius", "9px")
    contrast(page, {".workspace-tabs [aria-pressed=true]": (13, 4.5),
                    ".workspace-tabs [aria-pressed=false]": (13, 4.5)})
    if not embedded:
        page.set_viewport_size(dict(width=1100, height=660))
        expect(loc(".topic-tools")).to_have_css("height", "26px")
        loc(".memory-secondary summary").click()
        expect(loc(".memory-secondary .nx").first).to_be_visible()
        y = tabs.bounding_box()["y"]
        loc(".workspace-body").evaluate("e => e.scrollTop=e.scrollHeight")
        assert loc(".workspace-body").evaluate("e => e.scrollTop > 0")
        assert abs(tabs.bounding_box()["y"]-y) < 1
        page.set_viewport_size(dict(width=960, height=700))
    assert tabs.evaluate("e=>e.scrollWidth<=e.clientWidth+1")
    loc(".ws-close").click()
    expect(loc(".workspace-panel")).to_have_count(0)
    expect(box).to_have_value("保留这条草稿")
    box.fill("")
    # Closing an overlay should leave the wide layout preference intact.
    if not embedded:
        assert page.evaluate("localStorage.getItem('loop.files.panel')") == "on"
        page.set_viewport_size(dict(width=1280, height=800))
        loc('.rail [title="账号"]').click()
        account_tabs = loc(".acctpage .tabs").first
        expect(account_tabs).to_have_css("border-bottom-width", "0px")
        for item in account_tabs.locator("button").all():
            item.click()
            expect(item).to_have_class("on")
            assert item.evaluate("e => getComputedStyle(e, '::after').height === '2px'")
        loc('.rail [title="对话"]').click()
        expect(tabs).to_be_visible()
        tabs.get_by_text("话题工作区", exact=True).click()
        loc(".ws-toggle").click()
        expect(loc(".workspace-panel")).to_have_count(0)


def spaces(page, width, height, embedded=False):
    page.set_viewport_size(dict(width=width, height=height))
    header_positions = []
    for name, body in [("商务", ".chat-pane"), ("运营", ".ops-body"),
                       ("创意", ".idea-wall"), ("分发", ".bc-content")]:
        page.locator(".rail").get_by_text(name).first.click()
        content = page.locator(body)
        expect(content).to_be_visible()
        head = page.locator(".space-header, .bc-header")
        expect(page.locator(".space-header, .bc-toolbar")).to_have_css("border-bottom-width", "0px")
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
    # 此处要检查展开导航后才显示的「空间」标签，默认收窄见 smoke-workspace-edges.py。
    page.add_init_script("""localStorage.setItem('loop.rail', 'comfortable');
        window.wallResizeErrors = [];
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
        chat(page)
        spaces(page, 1280, 800)
        spaces(page, 1920, 1152)
        page.locator(".theme-trigger").click()
    page.evaluate("localStorage.setItem('loop.phone-display','embedded')")
    page.reload()
    page.locator(".tb-tools [title^='展开手机']").click()
    page.locator(".dock .ph").first.click()
    expect(page.locator(".frame.embedded-phone")).to_be_visible()
    chat(page, embedded=True)
    spaces(page, 1100, 800, embedded=True)
    page.locator(".theme-trigger").click()
    spaces(page, 1100, 800, embedded=True)
    page.locator(".pip-close").click()
    expect(page.locator(".frame.embedded-phone")).to_have_count(0)
    assert not errors, errors
    print("Theme contrast, conversation sidebars and four space headers passed, including embedded phone.")


if __name__ == "__main__":
    with sync_playwright() as pw:
        browser = pw.chromium.launch(channel="msedge")
        run(browser.new_page(viewport=dict(width=1280, height=800)), sys.argv[1])
        browser.close()
