use encoding_rs::{Encoding, BIG5, GB18030, UTF_8, WINDOWS_1252};

use super::escape_html;

// ---------- .rtf 轻量原生只读解析（支持中文代码页、Unicode 与超链接） ----------

#[derive(Clone)]
struct RtfGroupState {
    skip: bool,
    uc: usize,
    bold: bool,
    italic: bool,
    underline: bool,
}

fn encoding_for_codepage(cpg: i32) -> &'static Encoding {
    match cpg {
        65001 => UTF_8,
        936 | 54936 => GB18030,
        950 => BIG5,
        _ => WINDOWS_1252,
    }
}

pub fn parse_rtf_to_safe_html(bytes: &[u8]) -> Result<(String, String), String> {
    let trimmed = bytes
        .iter()
        .position(|&b| !b.is_ascii_whitespace())
        .map(|i| &bytes[i..])
        .unwrap_or(bytes);
    if !trimmed.starts_with(b"{\\rtf") {
        return Err("RTF 文件格式无效（缺少 {\\rtf 文件头）。".into());
    }

    let mut encoding: &'static Encoding = WINDOWS_1252;
    let mut stack: Vec<RtfGroupState> = vec![RtfGroupState {
        skip: false,
        uc: 1,
        bold: false,
        italic: false,
        underline: false,
    }];
    let mut paragraphs: Vec<String> = Vec::new();
    let mut current_html = String::new();
    let mut plain = String::new();
    let mut hex_buf: Vec<u8> = Vec::new();
    let mut pending_skip_chars: usize = 0;
    let mut run_buf = String::new();
    let mut run_style = (false, false, false);

    let flush_run = |run_buf: &mut String, style: (bool, bool, bool), out_html: &mut String| {
        if run_buf.is_empty() {
            return;
        }
        let escaped = escape_html(run_buf);
        run_buf.clear();
        let (bold, italic, underline) = style;
        if bold { out_html.push_str("<strong>"); }
        if italic { out_html.push_str("<em>"); }
        if underline { out_html.push_str("<u>"); }
        out_html.push_str(&escaped);
        if underline { out_html.push_str("</u>"); }
        if italic { out_html.push_str("</em>"); }
        if bold { out_html.push_str("</strong>"); }
    };

    let push_text = |text: &str,
                     state: &RtfGroupState,
                     run_buf: &mut String,
                     run_style: &mut (bool, bool, bool),
                     out_html: &mut String,
                     out_plain: &mut String| {
        if state.skip || text.is_empty() {
            return;
        }
        let target_style = (state.bold, state.italic, state.underline);
        if *run_style != target_style {
            flush_run(run_buf, *run_style, out_html);
            *run_style = target_style;
        }
        run_buf.push_str(text);
        out_plain.push_str(text);
    };

    let flush_hex = |hex_buf: &mut Vec<u8>,
                     enc: &'static Encoding,
                     state: &RtfGroupState,
                     run_buf: &mut String,
                     run_style: &mut (bool, bool, bool),
                     out_html: &mut String,
                     out_plain: &mut String| {
        if hex_buf.is_empty() {
            return;
        }
        let (decoded, _, _) = enc.decode(hex_buf);
        push_text(&decoded, state, run_buf, run_style, out_html, out_plain);
        hex_buf.clear();
    };

    let bytes = trimmed;
    let len = bytes.len();
    let mut i = 0usize;

    while i < len {
        let b = bytes[i];
        if b == b'{' {
            let cur = stack.last().cloned().unwrap();
            flush_hex(&mut hex_buf, encoding, &cur, &mut run_buf, &mut run_style, &mut current_html, &mut plain);
            stack.push(cur);
            i += 1;
            continue;
        }
        if b == b'}' {
            let cur = stack.last().cloned().unwrap();
            flush_hex(&mut hex_buf, encoding, &cur, &mut run_buf, &mut run_style, &mut current_html, &mut plain);
            if stack.len() > 1 {
                stack.pop();
            }
            i += 1;
            continue;
        }
        if b == b'\r' || b == b'\n' {
            i += 1;
            continue;
        }
        if b == b'\\' {
            i += 1;
            if i >= len {
                break;
            }
            let next = bytes[i];
            let cur_state = stack.last().cloned().unwrap();

            // 十六进制编码字节 \'xx
            if next == b'\'' {
                i += 1;
                if i + 1 < len {
                    if let Ok(hex_str) = std::str::from_utf8(&bytes[i..i + 2]) {
                        if let Ok(val) = u8::from_str_radix(hex_str, 16) {
                            if pending_skip_chars > 0 {
                                pending_skip_chars -= 1;
                            } else if !cur_state.skip {
                                hex_buf.push(val);
                            }
                        }
                    }
                    i += 2;
                }
                continue;
            }

            flush_hex(&mut hex_buf, encoding, &cur_state, &mut run_buf, &mut run_style, &mut current_html, &mut plain);

            // 可忽略目标组 \*
            if next == b'*' {
                if let Some(top) = stack.last_mut() {
                    top.skip = true;
                }
                i += 1;
                continue;
            }
            if matches!(next, b'\\' | b'{' | b'}') {
                if pending_skip_chars > 0 {
                    pending_skip_chars -= 1;
                } else {
                    let s = (next as char).to_string();
                    push_text(&s, &cur_state, &mut run_buf, &mut run_style, &mut current_html, &mut plain);
                }
                i += 1;
                continue;
            }
            if next == b'~' {
                if !cur_state.skip {
                    flush_run(&mut run_buf, run_style, &mut current_html);
                    current_html.push_str("&nbsp;");
                    plain.push(' ');
                }
                i += 1;
                continue;
            }
            if next == b'-' || next == b'_' {
                push_text("-", &cur_state, &mut run_buf, &mut run_style, &mut current_html, &mut plain);
                i += 1;
                continue;
            }
            if !next.is_ascii_alphabetic() {
                i += 1;
                continue;
            }

            // 解析控制字与可选整数参数
            let word_start = i;
            while i < len && bytes[i].is_ascii_alphabetic() {
                i += 1;
            }
            let word = std::str::from_utf8(&bytes[word_start..i]).unwrap_or("");
            let mut param: Option<i32> = None;
            if i < len && (bytes[i] == b'-' || bytes[i].is_ascii_digit()) {
                let num_start = i;
                if bytes[i] == b'-' {
                    i += 1;
                }
                while i < len && bytes[i].is_ascii_digit() {
                    i += 1;
                }
                param = std::str::from_utf8(&bytes[num_start..i])
                    .ok()
                    .and_then(|s| s.parse::<i32>().ok());
            }
            if i < len && bytes[i] == b' ' {
                i += 1;
            }

            match word {
                "fonttbl" | "colortbl" | "stylesheet" | "info" | "pict" | "object" | "header"
                | "footer" | "headerl" | "headerr" | "footerl" | "footerr" | "listtable"
                | "listoverridetable" | "revtbl" | "fldinst" | "themedata" | "colorschememapping"
                | "datastore" => {
                    if let Some(top) = stack.last_mut() {
                        top.skip = true;
                    }
                }
                "ansicpg" => {
                    if let Some(cpg) = param {
                        encoding = encoding_for_codepage(cpg);
                    }
                }
                "uc" => {
                    if let Some(v) = param {
                        if let Some(top) = stack.last_mut() {
                            top.uc = v.max(0) as usize;
                        }
                    }
                }
                "u" => {
                    if let Some(code) = param {
                        let u16_val = if code < 0 {
                            (code + 65536) as u16
                        } else {
                            code as u16
                        };
                        if let Some(ch) = char::from_u32(u16_val as u32) {
                            let s = ch.to_string();
                            push_text(&s, &cur_state, &mut run_buf, &mut run_style, &mut current_html, &mut plain);
                        }
                        pending_skip_chars = cur_state.uc;
                    }
                }
                "b" => {
                    if let Some(top) = stack.last_mut() {
                        top.bold = param != Some(0);
                    }
                }
                "i" => {
                    if let Some(top) = stack.last_mut() {
                        top.italic = param != Some(0);
                    }
                }
                "ul" => {
                    if let Some(top) = stack.last_mut() {
                        top.underline = param != Some(0);
                    }
                }
                "ulnone" => {
                    if let Some(top) = stack.last_mut() {
                        top.underline = false;
                    }
                }
                "plain" => {
                    if let Some(top) = stack.last_mut() {
                        top.bold = false;
                        top.italic = false;
                        top.underline = false;
                    }
                }
                "par" | "row" => {
                    if !cur_state.skip {
                        flush_run(&mut run_buf, run_style, &mut current_html);
                        paragraphs.push(std::mem::take(&mut current_html));
                        plain.push('\n');
                    }
                }
                "line" => {
                    if !cur_state.skip {
                        flush_run(&mut run_buf, run_style, &mut current_html);
                        current_html.push_str("<br />");
                        plain.push('\n');
                    }
                }
                "tab" | "cell" => {
                    if !cur_state.skip {
                        flush_run(&mut run_buf, run_style, &mut current_html);
                        current_html.push_str("&emsp;");
                        plain.push('\t');
                    }
                }
                _ => {}
            }
            continue;
        }

        // 普通 ASCII 字符
        let cur_state = stack.last().cloned().unwrap();
        flush_hex(&mut hex_buf, encoding, &cur_state, &mut run_buf, &mut run_style, &mut current_html, &mut plain);
        if pending_skip_chars > 0 {
            pending_skip_chars -= 1;
        } else {
            let s = (b as char).to_string();
            push_text(&s, &cur_state, &mut run_buf, &mut run_style, &mut current_html, &mut plain);
        }
        i += 1;
    }

    let cur_state = stack.last().cloned().unwrap();
    flush_hex(&mut hex_buf, encoding, &cur_state, &mut run_buf, &mut run_style, &mut current_html, &mut plain);
    flush_run(&mut run_buf, run_style, &mut current_html);
    if !current_html.is_empty() {
        paragraphs.push(current_html);
    }

    let mut html = String::new();
    for para in paragraphs {
        if para.trim().is_empty() {
            html.push_str("<p>&nbsp;</p>");
        } else {
            html.push_str("<p>");
            html.push_str(&para);
            html.push_str("</p>");
        }
    }
    if html.trim().is_empty() {
        html.push_str("<p class=\"word-empty-hint\">RTF 文档暂无可显示文本。</p>");
    }

    Ok((html, plain.trim().to_string()))
}
