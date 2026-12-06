use base64::{engine::general_purpose::STANDARD, Engine};
use quick_xml::{events::Event, Reader as XmlReader};
use std::{
    collections::HashMap,
    io::{Cursor, Read},
};
use zip::ZipArchive;

use super::{escape_html, gdiplus::gdiplus_convert, is_safe_href, MAX_EMBEDDED_IMAGE_BYTES};

// ---------- .odt 轻量原生只读解析 ----------

fn picture_mime(name: &str) -> Option<&'static str> {
    let lower = name.to_ascii_lowercase();
    if lower.ends_with(".png") {
        Some("image/png")
    } else if lower.ends_with(".jpg") || lower.ends_with(".jpeg") {
        Some("image/jpeg")
    } else if lower.ends_with(".gif") {
        Some("image/gif")
    } else if lower.ends_with(".webp") {
        Some("image/webp")
    } else if lower.ends_with(".bmp") {
        Some("image/bmp")
    } else if lower.ends_with(".svg") {
        Some("image/svg+xml")
    } else {
        None
    }
}

pub fn parse_odt_to_safe_html(bytes: &[u8]) -> Result<(String, String), String> {
    let mut archive = ZipArchive::new(Cursor::new(bytes))
        .map_err(|_| "ODT 文件已损坏或不是有效的压缩包。".to_string())?;

    let mut content_xml = String::new();
    {
        let mut entry = archive
            .by_name("content.xml")
            .map_err(|_| "ODT 文件缺少 content.xml。".to_string())?;
        entry
            .read_to_string(&mut content_xml)
            .map_err(|e| format!("读取 ODT 内容失败：{e}"))?;
    }

    let mut pictures: HashMap<String, String> = HashMap::new();
    for i in 0..archive.len() {
        let mut entry = match archive.by_index(i) {
            Ok(e) => e,
            Err(_) => continue,
        };
        let name = entry.name().to_string();
        if !name.starts_with("Pictures/") || entry.is_dir() {
            continue;
        }
        let mut raw = Vec::new();
        if entry
            .by_ref()
            .take((MAX_EMBEDDED_IMAGE_BYTES + 1) as u64)
            .read_to_end(&mut raw)
            .is_err()
            || raw.len() > MAX_EMBEDDED_IMAGE_BYTES
        {
            continue;
        }
        let lower = name.to_ascii_lowercase();
        if lower.ends_with(".wmf") || lower.ends_with(".emf") {
            if let Ok(png) = gdiplus_convert::convert_metafile_to_png(&raw) {
                pictures.insert(name, format!("data:image/png;base64,{}", STANDARD.encode(png)));
            }
        } else if let Some(mime) = picture_mime(&name) {
            pictures.insert(name, format!("data:{mime};base64,{}", STANDARD.encode(raw)));
        }
    }

    let mut reader = XmlReader::from_str(&content_xml);
    reader.config_mut().trim_text(false);
    let mut html = String::new();
    let mut plain = String::new();
    let mut in_body = false;
    let mut open_tags: Vec<&'static str> = Vec::new();

    loop {
        match reader.read_event() {
            Ok(Event::Start(e)) => {
                let qname = e.name();
                let tag = qname.as_ref();
                if tag == "office:text" {
                    in_body = true;
                    continue;
                }
                if !in_body {
                    continue;
                }
                match tag {
                    "text:h" => {
                        let mut level = 1u8;
                        for attr in e.attributes().flatten() {
                            if attr.key.as_ref() == "text:outline-level" {
                                if let Ok(v) = attr.normalized_value(Default::default()) {
                                    level = v.parse::<u8>().unwrap_or(1).clamp(1, 6);
                                }
                            }
                        }
                        let close = match level {
                            1 => { html.push_str("<h1>"); "</h1>" }
                            2 => { html.push_str("<h2>"); "</h2>" }
                            3 => { html.push_str("<h3>"); "</h3>" }
                            4 => { html.push_str("<h4>"); "</h4>" }
                            5 => { html.push_str("<h5>"); "</h5>" }
                            _ => { html.push_str("<h6>"); "</h6>" }
                        };
                        open_tags.push(close);
                    }
                    "text:p" => {
                        html.push_str("<p>");
                        open_tags.push("</p>");
                    }
                    "text:list" => {
                        html.push_str("<ul>");
                        open_tags.push("</ul>");
                    }
                    "text:list-item" => {
                        html.push_str("<li>");
                        open_tags.push("</li>");
                    }
                    "table:table" => {
                        html.push_str("<table><tbody>");
                        open_tags.push("</tbody></table>");
                    }
                    "table:table-row" => {
                        html.push_str("<tr>");
                        open_tags.push("</tr>");
                    }
                    "table:table-cell" => {
                        html.push_str("<td>");
                        open_tags.push("</td>");
                    }
                    "text:a" => {
                        let mut href = None;
                        for attr in e.attributes().flatten() {
                            if attr.key.as_ref() == "xlink:href" {
                                if let Ok(v) = attr.normalized_value(Default::default()) {
                                    if is_safe_href(&v) {
                                        href = Some(v.into_owned());
                                    }
                                }
                            }
                        }
                        if let Some(url) = href {
                            html.push_str(&format!("<a href=\"{}\">", escape_html(&url)));
                            open_tags.push("</a>");
                        } else {
                            open_tags.push("");
                        }
                    }
                    "draw:image" => {
                        for attr in e.attributes().flatten() {
                            if attr.key.as_ref() == "xlink:href" {
                                if let Ok(v) = attr.normalized_value(Default::default()) {
                                    let key = v.trim_start_matches("./");
                                    if let Some(data_url) = pictures.get(key) {
                                        html.push_str(&format!(
                                            "<img class=\"word-embedded-img\" src=\"{data_url}\" alt=\"\" />"
                                        ));
                                    }
                                }
                            }
                        }
                        open_tags.push("");
                    }
                    _ => open_tags.push(""),
                }
            }
            Ok(Event::Empty(e)) => {
                if !in_body {
                    continue;
                }
                let qname = e.name();
                let tag = qname.as_ref();
                match tag {
                    "text:line-break" => {
                        html.push_str("<br />");
                        plain.push('\n');
                    }
                    "text:tab" => {
                        html.push_str("&emsp;");
                        plain.push('\t');
                    }
                    "text:s" => {
                        let mut count = 1usize;
                        for attr in e.attributes().flatten() {
                            if attr.key.as_ref() == "text:c" {
                                if let Ok(v) = attr.normalized_value(Default::default()) {
                                    count = v.parse::<usize>().unwrap_or(1).min(64);
                                }
                            }
                        }
                        for _ in 0..count {
                            html.push_str("&nbsp;");
                            plain.push(' ');
                        }
                    }
                    "draw:image" => {
                        for attr in e.attributes().flatten() {
                            if attr.key.as_ref() == "xlink:href" {
                                if let Ok(v) = attr.normalized_value(Default::default()) {
                                    let key = v.trim_start_matches("./");
                                    if let Some(data_url) = pictures.get(key) {
                                        html.push_str(&format!(
                                            "<img class=\"word-embedded-img\" src=\"{data_url}\" alt=\"\" />"
                                        ));
                                    }
                                }
                            }
                        }
                    }
                    _ => {}
                }
            }
            Ok(Event::Text(e)) => {
                if !in_body {
                    continue;
                }
                let raw_txt: &str = e.as_ref();
                let unescaped = quick_xml::escape::unescape(raw_txt)
                    .map(|c| c.into_owned())
                    .unwrap_or_else(|_| raw_txt.to_owned());
                html.push_str(&escape_html(&unescaped));
                plain.push_str(&unescaped);
            }
            Ok(Event::GeneralRef(e)) => {
                if !in_body {
                    continue;
                }
                let resolved = if let Ok(Some(ch)) = e.resolve_char_ref() {
                    ch.to_string()
                } else {
                    match e.as_ref() {
                        "lt" => "<".into(),
                        "gt" => ">".into(),
                        "amp" => "&".into(),
                        "quot" => "\"".into(),
                        "apos" => "'".into(),
                        other => format!("&{other};"),
                    }
                };
                html.push_str(&escape_html(&resolved));
                plain.push_str(&resolved);
            }
            Ok(Event::End(e)) => {
                let qname = e.name();
                let tag = qname.as_ref();
                if tag == "office:text" {
                    in_body = false;
                    continue;
                }
                if !in_body {
                    continue;
                }
                if let Some(close) = open_tags.pop() {
                    if !close.is_empty() {
                        html.push_str(close);
                        if matches!(
                            close,
                            "</p>" | "</h1>" | "</h2>" | "</h3>" | "</h4>" | "</h5>" | "</h6>" | "</li>" | "</tr>"
                        ) {
                            plain.push('\n');
                        }
                    }
                }
            }
            Ok(Event::Eof) => break,
            Err(err) => return Err(format!("解析 ODT XML 失败：{err}")),
            _ => {}
        }
    }

    if html.trim().is_empty() {
        html.push_str("<p class=\"word-empty-hint\">文档暂无可显示内容。</p>");
    }
    Ok((html, plain.trim().to_string()))
}
