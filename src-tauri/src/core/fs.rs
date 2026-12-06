use sha2::{Digest, Sha256};
use std::{
    fs::File,
    io::Read,
    path::{Path, PathBuf},
};

pub fn sha256_hex(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

pub fn read_bytes_limited(path: &Path, limit: usize, kind_label: &str) -> Result<Vec<u8>, String> {
    let file = File::open(path).map_err(|e| format!("无法打开{kind_label}：{e}"))?;
    let mut bytes = Vec::new();
    file.take((limit + 1) as u64)
        .read_to_end(&mut bytes)
        .map_err(|e| format!("无法读取{kind_label}：{e}"))?;
    if bytes.len() > limit {
        return Err(format!("{kind_label}超过 {} MiB 大小限制", limit / (1024 * 1024)));
    }
    Ok(bytes)
}

pub fn canonicalize_save_target(target: &Path) -> Result<PathBuf, String> {
    if target.exists() {
        target.canonicalize().map_err(|e| e.to_string())
    } else {
        let parent = target
            .parent()
            .ok_or("保存目录无效")?
            .canonicalize()
            .map_err(|e| e.to_string())?;
        Ok(parent.join(target.file_name().ok_or("保存文件名无效")?))
    }
}
