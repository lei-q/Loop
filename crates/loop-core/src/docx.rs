//! 导出 Word: a reply's Markdown as a .docx (headings, paragraphs, bold / italic / code, lists,
//! quotes, code blocks, tables). Two steps so the first can be tested without opening a file:
//! `blocks` reads the Markdown into plain blocks, `render` writes them out with docx-rs.

use anyhow::{Result, anyhow};
use docx_rs::{
    AlignmentType, Docx, LineSpacing, Paragraph, Run, RunFonts, Shading, ShdType, Style, StyleType,
    Table, TableCell, TableRow,
};
use pulldown_cmark::{Event, HeadingLevel, Options, Parser, Tag, TagEnd};

/// A piece of text with how it is drawn.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Span {
    pub text: String,
    pub bold: bool,
    pub italic: bool,
    pub code: bool,
    pub strike: bool,
}

#[derive(Debug, Clone, PartialEq)]
pub enum Block {
    Heading(u8, Vec<Span>),
    Para(Vec<Span>),
    /// `marker` is 「• 」 or 「1. 」; `depth` 0 is the top level.
    Item {
        marker: String,
        depth: usize,
        spans: Vec<Span>,
    },
    Quote(Vec<Span>),
    /// One line of a code block.
    Code(String),
    Table {
        head: Vec<Vec<Span>>,
        rows: Vec<Vec<Vec<Span>>>,
    },
    Rule,
}

#[derive(Default)]
struct Style4 {
    bold: bool,
    italic: bool,
    strike: bool,
}

/// Read Markdown into blocks.
pub fn blocks(md: &str) -> Vec<Block> {
    let mut out: Vec<Block> = vec![];
    let mut spans: Vec<Span> = vec![];
    let mut st = Style4::default();
    // Open lists: Some(next number) when ordered.
    let mut lists: Vec<Option<u64>> = vec![];
    let mut marker: Option<String> = None;
    let mut quote = 0usize;
    let mut heading: Option<u8> = None;
    let mut in_code = false;
    let mut code = String::new();
    // Table being read.
    let mut table: Option<(Vec<Vec<Span>>, Vec<Vec<Vec<Span>>>)> = None;
    let mut in_head = false;
    let mut row: Vec<Vec<Span>> = vec![];
    let mut link: Option<String> = None;

    let flush = |out: &mut Vec<Block>,
                 spans: &mut Vec<Span>,
                 heading: &mut Option<u8>,
                 marker: &mut Option<String>,
                 depth: usize,
                 quote: usize| {
        if spans.is_empty() {
            return;
        }
        let taken = std::mem::take(spans);
        if let Some(l) = heading.take() {
            out.push(Block::Heading(l, taken));
        } else if let Some(m) = marker.take() {
            out.push(Block::Item {
                marker: m,
                depth,
                spans: taken,
            });
        } else if quote > 0 {
            out.push(Block::Quote(taken));
        } else {
            out.push(Block::Para(taken));
        }
    };

    let opts = Options::ENABLE_TABLES | Options::ENABLE_STRIKETHROUGH | Options::ENABLE_TASKLISTS;
    for ev in Parser::new_ext(md, opts) {
        let depth = lists.len().saturating_sub(1);
        match ev {
            Event::Start(Tag::Heading { level, .. }) => {
                heading = Some(match level {
                    HeadingLevel::H1 => 1,
                    HeadingLevel::H2 => 2,
                    HeadingLevel::H3 => 3,
                    _ => 4,
                });
            }
            Event::End(TagEnd::Heading(_)) => flush(
                &mut out,
                &mut spans,
                &mut heading,
                &mut marker,
                depth,
                quote,
            ),
            Event::Start(Tag::Paragraph) => {}
            Event::End(TagEnd::Paragraph) => flush(
                &mut out,
                &mut spans,
                &mut heading,
                &mut marker,
                depth,
                quote,
            ),
            Event::Start(Tag::BlockQuote(_)) => quote += 1,
            Event::End(TagEnd::BlockQuote(_)) => quote = quote.saturating_sub(1),
            Event::Start(Tag::List(first)) => {
                // A tight item's text is not in a paragraph: whatever is open belongs to the parent item.
                flush(
                    &mut out,
                    &mut spans,
                    &mut heading,
                    &mut marker,
                    depth,
                    quote,
                );
                lists.push(first);
            }
            Event::End(TagEnd::List(_)) => {
                lists.pop();
            }
            Event::Start(Tag::Item) => {
                marker = Some(match lists.last_mut() {
                    Some(Some(n)) => {
                        let m = format!("{n}. ");
                        *n += 1;
                        m
                    }
                    _ => "• ".to_string(),
                });
            }
            Event::End(TagEnd::Item) => flush(
                &mut out,
                &mut spans,
                &mut heading,
                &mut marker,
                depth,
                quote,
            ),
            Event::TaskListMarker(done) => {
                marker = Some(if done { "☑ ".into() } else { "☐ ".into() });
            }
            Event::Start(Tag::CodeBlock(_)) => in_code = true,
            Event::End(TagEnd::CodeBlock) => {
                in_code = false;
                for line in code.trim_end_matches('\n').split('\n') {
                    out.push(Block::Code(line.to_string()));
                }
                code.clear();
            }
            Event::Start(Tag::Emphasis) => st.italic = true,
            Event::End(TagEnd::Emphasis) => st.italic = false,
            Event::Start(Tag::Strong) => st.bold = true,
            Event::End(TagEnd::Strong) => st.bold = false,
            Event::Start(Tag::Strikethrough) => st.strike = true,
            Event::End(TagEnd::Strikethrough) => st.strike = false,
            Event::Start(Tag::Link { dest_url, .. }) => link = Some(dest_url.to_string()),
            Event::End(TagEnd::Link) => {
                // The address after the text, so it survives on paper (unless the text is the address).
                if let Some(u) = link.take() {
                    if spans.last().is_some_and(|s| s.text != u) {
                        spans.push(Span {
                            text: format!(" ({u})"),
                            ..Default::default()
                        });
                    }
                }
            }
            Event::Start(Tag::Table(_)) => table = Some((vec![], vec![])),
            Event::End(TagEnd::Table) => {
                if let Some((head, rows)) = table.take() {
                    out.push(Block::Table { head, rows });
                }
            }
            Event::Start(Tag::TableHead) => in_head = true,
            Event::End(TagEnd::TableHead) => {
                in_head = false;
                if let Some(t) = table.as_mut() {
                    t.0 = std::mem::take(&mut row);
                }
            }
            Event::Start(Tag::TableRow) => row.clear(),
            Event::End(TagEnd::TableRow) => {
                if !in_head {
                    if let Some(t) = table.as_mut() {
                        t.1.push(std::mem::take(&mut row));
                    }
                }
            }
            Event::Start(Tag::TableCell) => spans.clear(),
            Event::End(TagEnd::TableCell) => row.push(std::mem::take(&mut spans)),
            Event::Text(t) => {
                if in_code {
                    code.push_str(&t);
                } else {
                    spans.push(Span {
                        text: t.to_string(),
                        bold: st.bold,
                        italic: st.italic,
                        strike: st.strike,
                        code: false,
                    });
                }
            }
            Event::Code(t) => spans.push(Span {
                text: t.to_string(),
                bold: st.bold,
                italic: st.italic,
                strike: st.strike,
                code: true,
            }),
            Event::SoftBreak | Event::HardBreak => spans.push(Span {
                text: if matches!(ev, Event::HardBreak) {
                    "\n".into()
                } else {
                    " ".into()
                },
                bold: st.bold,
                italic: st.italic,
                ..Default::default()
            }),
            Event::Rule => out.push(Block::Rule),
            Event::Html(t) | Event::InlineHtml(t) => spans.push(Span {
                text: t.to_string(),
                ..Default::default()
            }),
            _ => {}
        }
    }
    flush(&mut out, &mut spans, &mut heading, &mut marker, 0, quote);
    out
}

const BODY: usize = 22; // half-points: 11 pt
const HEADING: [usize; 4] = [36, 30, 26, 24];

fn run(s: &Span, size: Option<usize>, force_bold: bool) -> Run {
    let mut r = Run::new().add_text(s.text.replace('\n', " "));
    if s.text == "\n" {
        r = Run::new().add_break(docx_rs::BreakType::TextWrapping);
    }
    if s.bold || force_bold {
        r = r.bold();
    }
    if s.italic {
        r = r.italic();
    }
    if s.strike {
        r = r.strike();
    }
    if s.code {
        r = r
            .fonts(
                RunFonts::new()
                    .ascii("Consolas")
                    .hi_ansi("Consolas")
                    .east_asia("Microsoft YaHei"),
            )
            .shading(Shading::new().shd_type(ShdType::Clear).fill("EFEFEF"));
    }
    if let Some(n) = size {
        r = r.size(n);
    }
    r
}

fn para(spans: &[Span], size: Option<usize>, force_bold: bool) -> Paragraph {
    spans
        .iter()
        .fold(Paragraph::new(), |p, s| p.add_run(run(s, size, force_bold)))
}

/// Write blocks as a .docx file's bytes.
pub fn render(blocks: &[Block]) -> Result<Vec<u8>> {
    let mut doc = Docx::new()
        .default_fonts(
            RunFonts::new()
                .ascii("Calibri")
                .hi_ansi("Calibri")
                .east_asia("Microsoft YaHei"),
        )
        .default_size(BODY);
    for (i, size) in HEADING.iter().enumerate() {
        let id = format!("Heading{}", i + 1);
        doc = doc.add_style(
            Style::new(&id, StyleType::Paragraph)
                .name(format!("heading {}", i + 1))
                .size(*size)
                .bold(),
        );
    }
    for b in blocks {
        match b {
            Block::Heading(l, spans) => {
                let l = (*l).clamp(1, 4) as usize;
                doc = doc.add_paragraph(
                    para(spans, Some(HEADING[l - 1]), true)
                        .style(&format!("Heading{l}"))
                        .outline_lvl(l - 1)
                        .keep_next(true)
                        .line_spacing(LineSpacing::new().before(240).after(100)),
                );
            }
            Block::Para(spans) => {
                doc = doc.add_paragraph(
                    para(spans, None, false).line_spacing(LineSpacing::new().after(120)),
                )
            }
            Block::Item {
                marker,
                depth,
                spans,
            } => {
                let mut p = Paragraph::new().add_run(Run::new().add_text(marker.clone()));
                for s in spans {
                    p = p.add_run(run(s, None, false));
                }
                doc = doc.add_paragraph(
                    p.indent(
                        Some(360 * (*depth as i32 + 1)),
                        Some(docx_rs::SpecialIndentType::Hanging(300)),
                        None,
                        None,
                    )
                    .line_spacing(LineSpacing::new().after(60)),
                );
            }
            Block::Quote(spans) => {
                let mut p = para(spans, None, false)
                    .indent(Some(480), None, None, None)
                    .line_spacing(LineSpacing::new().after(120));
                p = p.align(AlignmentType::Left);
                doc = doc.add_paragraph(p);
            }
            Block::Code(line) => {
                let r = Run::new()
                    .add_text(line.clone())
                    .fonts(
                        RunFonts::new()
                            .ascii("Consolas")
                            .hi_ansi("Consolas")
                            .east_asia("Microsoft YaHei"),
                    )
                    .size(20)
                    .shading(Shading::new().shd_type(ShdType::Clear).fill("F2F2F2"));
                doc = doc.add_paragraph(Paragraph::new().add_run(r).indent(
                    Some(240),
                    None,
                    None,
                    None,
                ));
            }
            Block::Table { head, rows } => {
                let width = head
                    .len()
                    .max(rows.iter().map(|r| r.len()).max().unwrap_or(0));
                let cell = |spans: &[Span], header: bool| {
                    let c = TableCell::new().add_paragraph(para(spans, None, header));
                    if header {
                        c.shading(Shading::new().shd_type(ShdType::Clear).fill("E8E8E8"))
                    } else {
                        c
                    }
                };
                let pad = |mut cells: Vec<TableCell>| {
                    while cells.len() < width {
                        cells.push(TableCell::new().add_paragraph(Paragraph::new()));
                    }
                    cells
                };
                let mut trs = vec![];
                if !head.is_empty() {
                    trs.push(TableRow::new(pad(head
                        .iter()
                        .map(|s| cell(s, true))
                        .collect())));
                }
                for r in rows {
                    trs.push(TableRow::new(pad(r
                        .iter()
                        .map(|s| cell(s, false))
                        .collect())));
                }
                doc = doc.add_table(Table::new(trs));
                // Word wants a paragraph after a table.
                doc = doc.add_paragraph(Paragraph::new());
            }
            Block::Rule => {
                doc = doc.add_paragraph(
                    Paragraph::new().add_run(
                        Run::new()
                            .add_text("──────────────────────────────")
                            .color("999999"),
                    ),
                )
            }
        }
    }
    let mut buf = std::io::Cursor::new(Vec::new());
    doc.build()
        .pack(&mut buf)
        .map_err(|e| anyhow!("生成 Word 文档失败：{e}"))?;
    Ok(buf.into_inner())
}

/// A reply's Markdown as .docx bytes.
pub fn markdown_to_docx(md: &str) -> Result<Vec<u8>> {
    render(&blocks(md))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn text(spans: &[Span]) -> String {
        spans.iter().map(|s| s.text.as_str()).collect()
    }

    #[test]
    fn reads_headings_lists_quotes_code_and_inline_styles() {
        let md = "# 手册\n\n正文有 **粗体**、*斜体* 和 `代码`。\n\n- 一\n- 二\n  - 二之一\n\n1. 第一\n2. 第二\n\n> 引用\n\n```\nlet a = 1;\nlet b = 2;\n```\n\n---\n";
        let b = blocks(md);
        assert_eq!(
            b[0],
            Block::Heading(
                1,
                vec![Span {
                    text: "手册".into(),
                    ..Default::default()
                }]
            )
        );
        let Block::Para(p) = &b[1] else {
            panic!("{b:?}")
        };
        assert_eq!(text(p), "正文有 粗体、斜体 和 代码。");
        assert!(p.iter().any(|s| s.bold && s.text == "粗体"));
        assert!(p.iter().any(|s| s.italic && s.text == "斜体"));
        assert!(p.iter().any(|s| s.code && s.text == "代码"));
        let items: Vec<(String, usize, String)> = b
            .iter()
            .filter_map(|x| {
                if let Block::Item {
                    marker,
                    depth,
                    spans,
                } = x
                {
                    Some((marker.clone(), *depth, text(spans)))
                } else {
                    None
                }
            })
            .collect();
        assert_eq!(
            items,
            vec![
                ("• ".into(), 0, "一".into()),
                ("• ".into(), 0, "二".into()),
                ("• ".into(), 1, "二之一".into()),
                ("1. ".into(), 0, "第一".into()),
                ("2. ".into(), 0, "第二".into())
            ]
        );
        assert!(
            b.iter()
                .any(|x| matches!(x, Block::Quote(s) if text(s) == "引用"))
        );
        assert_eq!(b.iter().filter(|x| matches!(x, Block::Code(_))).count(), 2);
        assert!(b.contains(&Block::Rule));
    }

    #[test]
    fn reads_a_table_and_keeps_a_links_address() {
        let md = "| 日期 | 账号 |\n|---|---|\n| 周二 | @树语 |\n| 周四 | @小鹿 |\n\n见 [小红书](https://example.com/a)\n";
        let b = blocks(md);
        let Block::Table { head, rows } = &b[0] else {
            panic!("{b:?}")
        };
        assert_eq!(
            head.iter().map(|c| text(c)).collect::<Vec<_>>(),
            ["日期", "账号"]
        );
        assert_eq!(rows.len(), 2);
        assert_eq!(text(&rows[1][1]), "@小鹿");
        let Block::Para(p) = &b[1] else {
            panic!("{b:?}")
        };
        assert_eq!(text(p), "见 小红书 (https://example.com/a)");
    }

    #[test]
    fn a_document_comes_out_as_a_zip_with_the_text_in_it() {
        let bytes = markdown_to_docx(
            "# 标题\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n- 条目 **重点**\n\n```\ncode\n```\n",
        )
        .unwrap();
        assert_eq!(&bytes[..2], b"PK", "a .docx is a zip");
        assert!(bytes.len() > 1000);
        // An empty reply is still a valid file.
        assert_eq!(&markdown_to_docx("").unwrap()[..2], b"PK");
    }
}
