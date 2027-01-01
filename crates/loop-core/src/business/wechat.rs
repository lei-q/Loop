//! Some WeChat builds expose no accessibility nodes. Use only visible text
//! (Windows OCR or Apple Vision, in memory) and Android's foreground view geometry in that case.
use super::R;
use loop_device::{
    adb,
    device::Device,
    uitree::{Node, Rect, UiTree},
};
#[cfg(windows)]
use windows::{
    Globalization::Language,
    Graphics::Imaging::{BitmapPixelFormat, SoftwareBitmap},
    Media::Ocr::OcrEngine,
    Storage::Streams::DataWriter,
    core::HSTRING,
};

fn node(class: &str, bounds: Rect, text: String) -> Node {
    Node {
        class: class.into(),
        bounds,
        text,
        enabled: true,
        package: "com.tencent.mm".into(),
        ..Default::default()
    }
}

#[cfg(any(windows, test))]
fn word_gap(previous: &str, word: &str, gap: f32, height: f32) -> bool {
    // A punctuation mark occupies a whole CJK cell even if its ink is tiny.
    const PUNCT: &str = "，。？！、；：”“‘’（）《》【】…";
    let han = |ch: char| ('\u{3400}'..='\u{9fff}').contains(&ch);
    !previous.is_empty()
        && !(previous.ends_with(han) && word.starts_with(han))
        && gap > height * 0.29
        && !previous.ends_with(|c: char| PUNCT.contains(c))
        && !word.starts_with(|c: char| PUNCT.contains(c))
}

#[cfg(windows)]
fn recognize(image: &image::GrayImage) -> windows::core::Result<Vec<Node>> {
    let engine =
        OcrEngine::TryCreateFromLanguage(&Language::CreateLanguage(&HSTRING::from("zh-CN"))?)?;
    let writer = DataWriter::new()?;
    writer.WriteBytes(image.as_raw())?;
    let bitmap = SoftwareBitmap::CreateCopyFromBuffer(
        &writer.DetachBuffer()?,
        BitmapPixelFormat::Gray8,
        image.width() as i32,
        image.height() as i32,
    )?;
    let result = engine.RecognizeAsync(&bitmap)?.join()?;
    let mut rows = vec![];
    for line in result.Lines()? {
        let mut text = String::new();
        let mut b = Rect {
            left: i32::MAX,
            top: i32::MAX,
            ..Default::default()
        };
        for word in line.Words()? {
            let r = word.BoundingRect()?;
            // The Chinese OCR engine tokenizes each character separately.
            // Restore visible spaces using glyph gaps, not token separators.
            let value = word.Text()?.to_string();
            if word_gap(&text, &value, r.X - b.right as f32, r.Height) {
                text.push(' ')
            }
            text.push_str(&value);
            b.left = b.left.min(r.X as i32);
            b.top = b.top.min(r.Y as i32);
            b.right = b.right.max((r.X + r.Width) as i32);
            b.bottom = b.bottom.max((r.Y + r.Height) as i32);
        }
        if !text.is_empty() {
            rows.push(node("TextView", b, text))
        }
    }
    Ok(rows)
}

#[cfg(target_os = "macos")]
fn recognize(image: &image::GrayImage) -> Result<Vec<Node>, ()> {
    use std::ffi::{CStr, c_char, c_void};
    type Emit = extern "C" fn(*mut c_void, *const c_char, i32, i32, i32, i32);
    unsafe extern "C" {
        fn loop_recognize(
            pixels: *const u8,
            width: u32,
            height: u32,
            context: *mut c_void,
            emit: Emit,
        ) -> bool;
    }
    extern "C" fn collect(
        context: *mut c_void,
        text: *const c_char,
        left: i32,
        top: i32,
        right: i32,
        bottom: i32,
    ) {
        // Vision calls synchronously on this thread. Copy UTF-8 before its autorelease pool ends.
        let rows = unsafe { &mut *context.cast::<Vec<Node>>() };
        let text = unsafe { CStr::from_ptr(text) }
            .to_string_lossy()
            .into_owned();
        rows.push(node(
            "TextView",
            Rect {
                left,
                top,
                right,
                bottom,
            },
            text,
        ));
    }
    let mut rows = Vec::<Node>::new();
    // The native function borrows both buffers only for this call.
    let ok = unsafe {
        loop_recognize(
            image.as_ptr(),
            image.width(),
            image.height(),
            std::ptr::from_mut(&mut rows).cast(),
            collect,
        )
    };
    ok.then_some(rows).ok_or(())
}

fn parse_frame(info: &str, w: i32, h: i32) -> R<(Rect, bool, bool)> {
    let mut base = h;
    let mut fields = vec![];
    let mut button = false;
    for line in info.lines() {
        if line.contains("visible=true")
            && let Some((_, frame)) = line.split_once("frame=")
            && let Some(rect) = frame.split_whitespace().next().and_then(Rect::parse)
        {
            base = rect.top;
        }
        let Some((class, attrs)) = line.split_once('{') else {
            continue;
        };
        let parts: Vec<_> = attrs.split_whitespace().collect();
        if parts.len() < 4 || !parts[1].starts_with("VFED") {
            continue;
        }
        let Some(size) = Rect::parse(&parts[3].replace('-', ",")) else {
            continue;
        };
        if size.is_empty() {
            continue;
        }
        if class.ends_with(".MMEditText") {
            fields.push((size, parts[2].starts_with(".F")));
        }
        if class.ends_with(".Button") && parts[1].contains('C') {
            button = true
        }
    }
    let [(size, focused)] = fields.as_slice() else {
        return Err("无法确认微信文字输入框，请切换至文字聊天".into());
    };
    // WeChat pans the footer above the IME without updating its view origin.
    let left = w * 12 / 100;
    let bottom = base - w / 50;
    let bounds = Rect {
        left,
        top: bottom - size.height(),
        right: left + size.width(),
        bottom,
    };
    if bounds.top < h / 3 || bounds.bottom > h || bounds.right >= w || bounds.width() < w / 3 {
        return Err("无法确认微信输入框位置".into());
    }
    Ok((bounds, *focused, button))
}

// Each selected line has a continuous tint behind its glyphs. Reject
// partial selections before attempting a user-confirmed draft replacement.
fn highlight_covers_text(image: &image::RgbaImage, field: Rect) -> bool {
    let margin = image.width() as i32 / 54;
    let mut highlighted = false;
    for y in field.top + margin..field.bottom - margin {
        let mut last_ink = 0;
        let mut last_tint = 0;
        let mut first_tint = None;
        for x in field.left + margin..field.right - margin {
            let [r, g, b, _] = image.get_pixel(x as u32, y as u32).0;
            if r > 100 && g.saturating_sub(r) > 30 && g > b {
                last_tint = x;
                first_tint.get_or_insert(x);
            }
            if r < 80 && g < 80 && b < 80 {
                last_ink = x
            }
        }
        if last_ink != 0 {
            if last_ink > last_tint + margin / 2
                || first_tint.is_none_or(|x| x > field.left + margin * 2)
            {
                return false;
            }
            highlighted = true;
        }
    }
    highlighted
}

// Fold rows only when the same green bubble spans the whole gap. Otherwise
// two consecutive outgoing messages must remain distinct for echo checks.
fn append_row(tree: &mut UiTree, image: &image::RgbaImage, mut row: Node) {
    let stripe = image.width() * 84 / 100;
    let green = |y: i32| {
        let [r, g, b, _] = image.get_pixel(stripe, y as u32).0;
        g > 130 && g.saturating_sub(r) > 35 && g.saturating_sub(b) > 35
    };
    let y = row.bounds.center().1;
    let white = |y: i32| {
        image
            .get_pixel(image.width() / 6, y as u32)
            .0
            .iter()
            .all(|v| *v > 248)
    };
    let own = green(y);
    if !own && !white(y) {
        // Ignore centered timestamps, system notices and avatar artifacts.
        return;
    }
    row.id = if own {
        "wechat-outgoing"
    } else {
        "wechat-incoming"
    }
    .into();
    {
        if let Some(prev) = tree.nodes.last_mut()
            && prev.id == row.id
            && prev.bounds.center().1 < y
            && (prev.bounds.center().1..y).all(|line| if own { green(line) } else { white(line) })
        {
            prev.text.push_str(&row.text);
            prev.bounds.bottom = row.bounds.bottom;
            return;
        }
    }
    tree.nodes.push(row);
}

// Whole-screen recognition can drop a one- or two-character title.
// Re-read just the header, excluding the back counter and menu. Keep its
// original screen coordinates so the regular recipient checks still apply.
fn header_crop(gray: &image::GrayImage) -> R<Node> {
    let w = gray.width();
    let (x, y) = (w / 6, w * 103 / 1000);
    let crop = image::imageops::crop_imm(gray, x, y, w - 2 * x, w * 12 / 100).to_image();
    // Only enlarge if this small crop is still unreadable.
    let mut rows = recognize(&crop).map_err(|_| "无法读取微信标题")?;
    let scale = if rows.is_empty() {
        let enlarged = image::imageops::resize(
            &crop,
            crop.width() * 2,
            crop.height() * 2,
            image::imageops::FilterType::Triangle,
        );
        rows = recognize(&enlarged).map_err(|_| "无法读取微信标题")?;
        2
    } else {
        1
    };
    if rows.len() != 1 {
        return Err("无法确认微信会话标题".into());
    }
    let mut row = rows.remove(0);
    let b = &mut row.bounds;
    b.left = b.left / scale + x as i32;
    b.right = b.right / scale + x as i32;
    b.top = b.top / scale + y as i32;
    b.bottom = b.bottom / scale + y as i32;
    if (b.center().0 - w as i32 / 2).abs() > w as i32 / 10 {
        return Err("无法确认微信会话标题".into());
    }
    Ok(row)
}

fn from_frame(info: &str, png: &[u8]) -> R<UiTree> {
    let image = image::load_from_memory(png)
        .map_err(|_| "无法解码手机画面")?
        .into_rgba8();
    let (w, h) = (image.width() as i32, image.height() as i32);
    let (field, focused, button) = parse_frame(info, w, h)?;
    let mut tree = UiTree::default();
    tree.nodes.push(node(
        "View",
        Rect {
            left: 0,
            top: 0,
            right: w,
            bottom: h,
        },
        String::new(),
    ));
    let mut input = node("EditText", field, String::new());
    input.focused = focused;
    // Android delivers RGBA. Convert the visible area directly, without
    // materializing a second full-resolution RGB copy or the IME pixels.
    let height = (field.bottom + w / 100).min(h) as u32;
    let bytes = image.as_raw().as_chunks::<4>().0[..w as usize * height as usize]
        .iter()
        .map(|&[r, g, b, _]| {
            ((2126 * u32::from(r) + 7152 * u32::from(g) + 722 * u32::from(b)) / 10000) as u8
        })
        .collect();
    let mut gray = image::GrayImage::from_raw(w as u32, height, bytes).ok_or("无法转换手机画面")?;
    if button {
        // Mask the green insertion caret inside the field. Normalize the
        // inverted label on the green action button for the same OCR pass.
        for y in field.top..field.bottom {
            for x in field.left..w {
                let [r, g, b, _] = image.get_pixel(x as u32, y as u32).0;
                let p = gray.get_pixel_mut(x as u32, y as u32);
                if x < field.right && g.saturating_sub(r) > 40 && g > b {
                    p.0 = [255];
                } else if x > w * 84 / 100 {
                    p.0 = [
                        if r > 160 && g > 220 && b > 175 && (r == 255 || g.saturating_sub(r) > 10) {
                            0
                        } else {
                            255
                        },
                    ];
                }
            }
        }
    }
    let mut rows = recognize(&gray).map_err(|_| "无法识别微信文字，请检查系统中文文字识别组件")?;
    rows.sort_by_key(|n| n.bounds.top);
    let mut title = false;
    input.id = "wechat-visual-editor".into();
    let mut cut = false;
    let mut select = false;
    for mut row in rows {
        let b = row.bounds;
        let (x, y) = b.center();

        if y >= field.top && y <= field.bottom {
            if x > field.right && row.text == "发送" && button {
                let greens = (b.left..b.right)
                    .filter(|i| {
                        let [r, g, b, _] = image.get_pixel(*i as u32, y as u32).0;
                        g > 100 && g.saturating_sub(r) > 60 && g.saturating_sub(b) > 25
                    })
                    .count();
                if greens > b.width() as usize / 4 {
                    row.class = "Button".into();
                    row.clickable = true;
                    tree.nodes.push(row);
                }
            } else if x >= field.left && x <= field.right && button {
                input.text.push_str(&row.text);
            }
        } else if button && y < field.top && y > field.top - w / 8 && row.text.contains("剪切") {
            cut = true;
            if row.text.starts_with("全选") && b.width() > b.height() * 4 {
                let mut label = b;
                label.right = b.left + b.height() * 2;
                tree.nodes.push(node("Button", label, "全选".into()));
                select = true;
            }
        } else if (w / 9..w / 4).contains(&y) && (x - w / 2).abs() < w / 10 {
            if title {
                return Err("微信标题不唯一".into());
            }
            title = true;
            tree.nodes.push(row);
        } else if y > w / 4 && b.bottom < field.top - w / 50 && x > w / 8 && x < w * 7 / 8 {
            append_row(&mut tree, &image, row);
        }
    }
    if !title {
        tree.nodes.insert(1, header_crop(&gray)?);
    }
    if tree.nodes.iter().any(|n| {
        n.class == "TextView" && n.bounds.center().1 < w / 4 && super::wechat_inbox(&n.text)
    }) {
        return Ok(UiTree::default());
    }
    if button && input.text.is_empty() {
        return Err("微信输入框有文字但无法识别，已停止操作".into());
    }
    if cut {
        tree.nodes
            .retain(|n| n.class != "TextView" || n.bounds.center().1 < field.top - w / 8);
    }
    input.selected = cut && !select && highlight_covers_text(&image, field);
    tree.nodes.push(input);
    for (i, n) in tree.nodes.iter_mut().enumerate() {
        n.idx = i
    }
    Ok(tree)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(target_os = "macos")]
    #[test]
    #[ignore = "requires a local Vision-capable Mac and LOOP_OCR_FIXTURE image containing 321"]
    fn vision_reads_local_text() {
        let image = image::open(std::env::var_os("LOOP_OCR_FIXTURE").unwrap())
            .unwrap()
            .into_luma8();
        let rows = recognize(&image).unwrap();
        assert!(
            rows.iter()
                .any(|n| n.text.contains("321") && !n.bounds.is_empty())
        );
    }

    #[test]
    fn chinese_punctuation_is_not_a_word_separator() {
        assert!(!word_gap("说", "一", 24., 5.));
        assert!(!word_gap("收到", "，", 25., 12.));
        assert!(!word_gap("收到，", "我", 24., 48.));
        assert!(!word_gap("答复", "。", 19., 15.));
        assert!(word_gap("LOOP", "发送", 18., 50.));
    }
    #[test]
    fn keyboard_and_wrapping_change_editor_position() {
        let view = "c.MMEditText{a VFED..CL. .F....I. 0,0-762,188 }\na.Button{b VFED..C.. ........ 31,13-189,114 }";
        let ime = "IME frame=[0,1795][1260,2720] visible=true";
        let (field, focused, button) = parse_frame(&format!("{view}\n{ime}"), 1260, 2720).unwrap();
        assert!(focused && button);
        assert_eq!(field.bottom, 1770);
        assert_eq!(field.height(), 188);
        assert_eq!(parse_frame(view, 1260, 2720).unwrap().0.bottom, 2695);
        assert!(parse_frame(&format!("{view}\n{view}"), 1260, 2720).is_err());
    }
    #[test]
    fn multiline_bubbles_are_not_multiple_messages() {
        let mut image = image::RgbaImage::new(200, 300);
        for y in 20..120 {
            image.put_pixel(168, y, image::Rgba([149, 236, 105, 255]));
        }
        for y in 150..210 {
            image.put_pixel(168, y, image::Rgba([149, 236, 105, 255]));
        }
        let mut tree = UiTree::default();
        for (t, s) in [(30, "第一行"), (75, "第二行。"), (160, "下一条")] {
            append_row(
                &mut tree,
                &image,
                node(
                    "TextView",
                    Rect {
                        left: 65,
                        right: 154,
                        top: t,
                        bottom: t + 16,
                    },
                    s.into(),
                ),
            );
        }
        assert_eq!(tree.nodes.len(), 2);
        assert_eq!(tree.nodes[0].text, "第一行第二行。");
    }
}

pub async fn read(dev: &Device, activity: &str) -> R<UiTree> {
    let component = if activity.ends_with(".ChattingUI") {
        "com.tencent.mm/.ui.chatting.ChattingUI"
    } else if activity.ends_with(".LauncherUI") {
        "com.tencent.mm/.ui.LauncherUI"
    } else {
        return Err("请在微信中打开聊天会话".into());
    };
    let cmd = format!(
        r"dumpsys activity {component} | grep -E '\.(MMEditText|Button|ChatFooter)\{{'; dumpsys window displays | grep -E 'type=(ITYPE_IME|ime) frame=' | head -1"
    );
    let args = ["shell", cmd.as_str()];
    let (view, frame) = tokio::join!(adb::run_serial(&dev.serial, &args), dev.screencap());
    let info = view.map_err(|_| "无法读取微信输入框")?;
    if !info.contains(".ChatFooter{") {
        return Err("请在微信中打开聊天会话".into());
    }
    let png = frame.map_err(|_| "无法读取微信画面")?;
    let tree = tokio::task::spawn_blocking(move || from_frame(&info, &png))
        .await
        .map_err(|_| "微信文字识别中断")??;
    if dev.foreground().await.ok().flatten().as_deref() != Some(activity) {
        return Err("手机页面已变化".into());
    }
    Ok(tree)
}
