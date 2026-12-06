use encoding_rs::{Encoding, GB18030, UTF_16BE, UTF_16LE, UTF_8};

pub fn encoding_for(label: &str) -> Result<&'static Encoding, String> {
    match label {
        "UTF-8" | "UTF-16LE" | "UTF-16BE" | "GB18030" | "Big5" | "windows-1252" => {
            Encoding::for_label(label.as_bytes()).ok_or_else(|| "无法识别该编码".into())
        }
        _ => Err("请选择支持的文件编码".into()),
    }
}

pub fn canonical_encoding_name(encoding: &'static Encoding) -> &'static str {
    if encoding == GB18030 {
        "GB18030"
    } else {
        encoding.name()
    }
}

pub fn encode_text(content: &str, label: &str, bom: bool) -> Result<Vec<u8>, String> {
    let encoding = encoding_for(label)?;
    if encoding == UTF_16LE || encoding == UTF_16BE {
        let mut bytes = Vec::new();
        let little = encoding == UTF_16LE;
        if bom {
            bytes.extend(if little { [0xff, 0xfe] } else { [0xfe, 0xff] });
        }
        for unit in content.encode_utf16() {
            bytes.extend(if little {
                unit.to_le_bytes()
            } else {
                unit.to_be_bytes()
            });
        }
        return Ok(bytes);
    }
    let (encoded, _, errors) = encoding.encode(content);
    if errors {
        return Err(format!(
            "部分字符无法用 {label} 保存。请改用 UTF-8，或编辑这些字符后重试。"
        ));
    }
    if bom && encoding == UTF_8 {
        let mut bytes = vec![0xef, 0xbb, 0xbf];
        bytes.extend_from_slice(&encoded);
        return Ok(bytes);
    }
    Ok(encoded.into_owned())
}
