use std::{
    cmp::Ordering,
    fs::{self, File, OpenOptions},
    io,
    path::{Component, Path, PathBuf},
};

use crate::{document_extension, document_kind_for_path, text, AllowedFiles};

use super::{
    types::{
        CreateEntryKind, DocumentKind, EntryCapability, EntryKind, ExplorerError,
        ExplorerErrorCode, FolderEntry, WorkspaceTextPreview,
    },
    MAX_DISPLAY_PATH_CHARS, MAX_NAME_CHARS, PREVIEW_TEXT_LIMIT,
};

const TEXT_PREVIEW_EXTENSIONS: &[&str] = &[
    "log", "json", "jsonl", "yaml", "yml", "toml", "ini", "conf", "xml", "html", "css",
];
const TEXT_PREVIEW_NAMES: &[&str] = &["README", "LICENSE"];
const RESERVED_WINDOWS_NAMES: &[&str] = &[
    "CON", "PRN", "AUX", "NUL",
    "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8", "COM9",
    "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
];

#[cfg(windows)]
pub(super) const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0000_0400;
#[cfg(windows)]
const FILE_FLAG_BACKUP_SEMANTICS: u32 = 0x0200_0000;
#[cfg(windows)]
const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;

#[cfg(windows)]
extern "system" {
    fn GetFinalPathNameByHandleW(
        h_file: *mut core::ffi::c_void,
        lpsz_file_path: *mut u16,
        cch_file_path: u32,
        dw_flags: u32,
    ) -> u32;
}


pub fn user_display_path(path: &Path) -> String {
    let raw = path.to_string_lossy();
    #[cfg(windows)]
    {
        if let Some(unc) = raw.strip_prefix(r"\\?\UNC\") {
            return format!(r"\\{unc}");
        }
        if let Some(stripped) = raw.strip_prefix(r"\\?\") {
            return stripped.to_string();
        }
    }
    raw.into_owned()
}

pub(super) fn folder_display_name(canonical: &Path, display: &str) -> String {
    if let Some(name) = canonical.file_name().and_then(|s| s.to_str()) {
        if !name.is_empty() {
            return name.to_string();
        }
    }
    display.to_string()
}

pub(super) fn same_canonical_path(left: &Path, right: &Path) -> bool {
    #[cfg(windows)]
    {
        left.to_string_lossy().eq_ignore_ascii_case(&right.to_string_lossy())
    }
    #[cfg(not(windows))]
    {
        left == right
    }
}

#[cfg(windows)]
pub(super) fn has_reparse_attribute(attributes: u32) -> bool {
    (attributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0
}

pub(super) fn is_reparse_or_symlink(meta: &fs::Metadata) -> bool {
    if meta.file_type().is_symlink() {
        return true;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if has_reparse_attribute(meta.file_attributes()) {
            return true;
        }
    }
    false
}

pub fn classify_file_name(name: &str) -> (EntryCapability, Option<DocumentKind>) {
    let path = Path::new(name);
    if let Some(doc_kind) = document_kind_for_path(path) {
        return (EntryCapability::Document, Some(doc_kind));
    }
    if let Some(ext) = path.extension().and_then(|s| s.to_str()) {
        if TEXT_PREVIEW_EXTENSIONS.iter().any(|candidate| ext.eq_ignore_ascii_case(candidate)) {
            return (EntryCapability::TextPreview, None);
        }
        return (EntryCapability::Unsupported, None);
    }
    if TEXT_PREVIEW_NAMES.iter().any(|candidate| name.eq_ignore_ascii_case(candidate)) {
        return (EntryCapability::TextPreview, None);
    }
    (EntryCapability::Unsupported, None)
}

pub fn validate_path_segment(segment: &str) -> Result<(), ExplorerError> {
    if segment.is_empty() || segment == "." || segment == ".." {
        return Err(ExplorerError::new(ExplorerErrorCode::InvalidPath, "目录路径包含无效分段。"));
    }
    if segment.chars().any(|ch| ch.is_control() || matches!(ch, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*')) {
        return Err(ExplorerError::new(ExplorerErrorCode::InvalidPath, "路径名称包含不支持的字符或设备语法。"));
    }
    if segment.ends_with('.') || segment.ends_with(' ') {
        return Err(ExplorerError::new(ExplorerErrorCode::InvalidPath, "路径名称不能以点或空格结尾。"));
    }
    let stem = segment.split('.').next().unwrap_or(segment);
    if RESERVED_WINDOWS_NAMES.iter().any(|reserved| stem.eq_ignore_ascii_case(reserved)) {
        return Err(ExplorerError::new(ExplorerErrorCode::InvalidPath, "路径名称不能使用系统保留设备名。"));
    }
    Ok(())
}

pub fn parse_relative_path(raw: &str, allow_empty: bool) -> Result<(String, Vec<String>), ExplorerError> {
    if raw.is_empty() {
        return if allow_empty {
            Ok((String::new(), Vec::new()))
        } else {
            Err(ExplorerError::new(ExplorerErrorCode::InvalidPath, "目标路径不能为空。"))
        };
    }
    if raw.contains('\0') || raw.contains(':') || raw.contains('\\') || raw.starts_with('/') || raw.ends_with('/') {
        return Err(ExplorerError::new(ExplorerErrorCode::InvalidPath, "目标路径必须是当前文件夹内的相对路径。"));
    }
    let mut segments = Vec::new();
    for segment in raw.split('/') {
        validate_path_segment(segment)?;
        segments.push(segment.to_string());
    }
    Ok((segments.join("/"), segments))
}

#[cfg(windows)]
pub(super) fn final_path_from_handle(file: &File) -> Result<PathBuf, ExplorerError> {
    use std::ffi::OsString;
    use std::os::windows::{ffi::OsStringExt, io::AsRawHandle};

    let handle = file.as_raw_handle();
    let needed = unsafe { GetFinalPathNameByHandleW(handle, std::ptr::null_mut(), 0, 0) };
    if needed == 0 {
        return Err(ExplorerError::from_io(io::Error::last_os_error(), "目标路径"));
    }
    let mut buffer = vec![0u16; needed as usize];
    let len = unsafe { GetFinalPathNameByHandleW(handle, buffer.as_mut_ptr(), needed, 0) };
    if len == 0 || len >= needed {
        return Err(ExplorerError::from_io(io::Error::last_os_error(), "目标路径"));
    }
    Ok(PathBuf::from(OsString::from_wide(&buffer[..len as usize])))
}

#[cfg(not(windows))]
pub(super) fn final_path_from_handle(_file: &File) -> Result<PathBuf, ExplorerError> {
    Err(ExplorerError::new(ExplorerErrorCode::IoError, "非 Windows 平台路径句柄解析不可用。"))
}

pub(super) fn verify_within_root(final_path: &Path, canonical_root: &Path, expected_segments: &[String]) -> Result<(), ExplorerError> {
    let root_components: Vec<Component<'_>> = canonical_root.components().collect();
    let target_components: Vec<Component<'_>> = final_path.components().collect();
    if target_components.len() != root_components.len() + expected_segments.len() {
        return Err(ExplorerError::new(ExplorerErrorCode::OutsideRoot, "目标路径超出当前打开的文件夹范围。"));
    }
    for (root_part, target_part) in root_components.iter().zip(target_components.iter()) {
        let matches = {
            #[cfg(windows)]
            {
                root_part.as_os_str().to_string_lossy().eq_ignore_ascii_case(&target_part.as_os_str().to_string_lossy())
            }
            #[cfg(not(windows))]
            {
                root_part == target_part
            }
        };
        if !matches {
            return Err(ExplorerError::new(ExplorerErrorCode::OutsideRoot, "目标路径超出当前打开的文件夹范围。"));
        }
    }
    for (expected, actual_part) in expected_segments.iter().zip(target_components[root_components.len()..].iter()) {
        let Component::Normal(actual) = actual_part else {
            return Err(ExplorerError::new(ExplorerErrorCode::OutsideRoot, "目标路径超出当前打开的文件夹范围。"));
        };
        let actual_str = actual.to_string_lossy();
        let matches = {
            #[cfg(windows)]
            {
                actual_str.eq_ignore_ascii_case(expected)
            }
            #[cfg(not(windows))]
            {
                actual_str == expected.as_str()
            }
        };
        if !matches {
            return Err(ExplorerError::new(ExplorerErrorCode::OutsideRoot, "目标路径已变更或指向其他条目。"));
        }
    }
    Ok(())
}

pub(super) fn open_no_follow(path: &Path, directory: bool) -> Result<File, ExplorerError> {
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        let flags = if directory {
            FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT
        } else {
            FILE_FLAG_OPEN_REPARSE_POINT
        };
        options.custom_flags(flags);
    }
    let context = if directory { "文件夹" } else { "文件" };
    options.open(path).map_err(|error| ExplorerError::from_io(error, context))
}

pub(super) fn validate_root_directory(raw_root: &Path) -> Result<PathBuf, ExplorerError> {
    let canonical = raw_root.canonicalize().map_err(|error| ExplorerError::from_io(error, "所选文件夹"))?;
    let handle = open_no_follow(&canonical, true)?;
    let meta = handle.metadata().map_err(|error| ExplorerError::from_io(error, "所选文件夹"))?;
    if is_reparse_or_symlink(&meta) {
        return Err(ExplorerError::new(ExplorerErrorCode::ReparsePoint, "所选路径是符号链接或目录联接，无法作为根目录打开。"));
    }
    if !meta.is_dir() {
        return Err(ExplorerError::new(ExplorerErrorCode::NotADirectory, "所选路径不是有效文件夹。"));
    }
    // 确认根目录可读，避免提交无法列举的受限目录
    let _ = fs::read_dir(&canonical).map_err(|error| ExplorerError::from_io(error, "所选文件夹"))?;
    Ok(canonical)
}

pub(super) fn resolve_verified_target(
    canonical_root: &Path,
    segments: &[String],
    expect_directory: bool,
) -> Result<(PathBuf, File, fs::Metadata), ExplorerError> {
    let root_handle = open_no_follow(canonical_root, true)?;
    let root_meta = root_handle.metadata().map_err(|error| ExplorerError::from_io(error, "根目录"))?;
    if is_reparse_or_symlink(&root_meta) || !root_meta.is_dir() {
        return Err(ExplorerError::new(ExplorerErrorCode::NotADirectory, "当前打开的根目录已失效，请重新打开文件夹。"));
    }
    if segments.is_empty() {
        if !expect_directory {
            return Err(ExplorerError::new(ExplorerErrorCode::NotAFile, "目标不是文件。"));
        }
        return Ok((canonical_root.to_path_buf(), root_handle, root_meta));
    }

    let mut current = canonical_root.to_path_buf();
    for (index, segment) in segments.iter().enumerate() {
        current.push(segment);
        let is_last = index + 1 == segments.len();
        let meta = fs::symlink_metadata(&current)
            .map_err(|error| ExplorerError::from_io(error, if is_last && !expect_directory { "文件" } else { "文件夹" }))?;
        if is_reparse_or_symlink(&meta) {
            return Err(ExplorerError::new(
                ExplorerErrorCode::ReparsePoint,
                "该条目是符号链接或目录联接，无法在目录树中打开。",
            ));
        }
        if !is_last && !meta.is_dir() {
            return Err(ExplorerError::new(ExplorerErrorCode::NotADirectory, "路径中的父级不是文件夹。"));
        }
        if is_last {
            if expect_directory && !meta.is_dir() {
                return Err(ExplorerError::new(ExplorerErrorCode::NotADirectory, "目标不是文件夹。"));
            }
            if !expect_directory && !meta.is_file() {
                return Err(ExplorerError::new(ExplorerErrorCode::NotAFile, "目标不是普通文件。"));
            }
        }
    }

    let handle = open_no_follow(&current, expect_directory)?;
    let meta = handle.metadata().map_err(|error| ExplorerError::from_io(error, if expect_directory { "文件夹" } else { "文件" }))?;
    if is_reparse_or_symlink(&meta) {
        return Err(ExplorerError::new(
            ExplorerErrorCode::ReparsePoint,
            "该条目是符号链接或目录联接，无法在目录树中打开。",
        ));
    }
    if expect_directory && !meta.is_dir() {
        return Err(ExplorerError::new(ExplorerErrorCode::NotADirectory, "目标不是文件夹。"));
    }
    if !expect_directory && !meta.is_file() {
        return Err(ExplorerError::new(ExplorerErrorCode::NotAFile, "目标不是普通文件。"));
    }

    let final_path = {
        #[cfg(windows)]
        {
            final_path_from_handle(&handle)?
        }
        #[cfg(not(windows))]
        {
            current.canonicalize().map_err(|error| ExplorerError::from_io(error, "目标路径"))?
        }
    };
    verify_within_root(&final_path, canonical_root, segments)?;
    Ok((final_path, handle, meta))
}

pub(super) fn natural_cmp(left: &str, right: &str) -> Ordering {
    let mut a = left.chars().peekable();
    let mut b = right.chars().peekable();
    while let (Some(&ca), Some(&cb)) = (a.peek(), b.peek()) {
        if ca.is_ascii_digit() && cb.is_ascii_digit() {
            let mut sa = String::new();
            while let Some(&d) = a.peek() {
                if d.is_ascii_digit() {
                    sa.push(d);
                    a.next();
                } else {
                    break;
                }
            }
            let mut sb = String::new();
            while let Some(&d) = b.peek() {
                if d.is_ascii_digit() {
                    sb.push(d);
                    b.next();
                } else {
                    break;
                }
            }
            let ta = sa.trim_start_matches('0');
            let tb = sb.trim_start_matches('0');
            let cmp = ta.len().cmp(&tb.len()).then_with(|| ta.cmp(tb)).then_with(|| sa.len().cmp(&sb.len()));
            if cmp != Ordering::Equal {
                return cmp;
            }
        } else {
            let la = ca.to_lowercase().to_string();
            let lb = cb.to_lowercase().to_string();
            let cmp = la.cmp(&lb);
            if cmp != Ordering::Equal {
                return cmp;
            }
            a.next();
            b.next();
        }
    }
    a.peek().is_some().cmp(&b.peek().is_some()).then_with(|| left.cmp(right))
}

pub(super) fn read_directory_entries(dir_path: &Path, normalized_rel_path: &str) -> Result<Vec<FolderEntry>, ExplorerError> {
    let read = fs::read_dir(dir_path).map_err(|error| ExplorerError::from_io(error, "文件夹"))?;
    let mut entries = Vec::new();
    for item in read {
        let Ok(entry) = item else { continue };
        let Some(name) = entry.file_name().to_str().map(str::to_string) else { continue };
        let Ok(meta) = fs::symlink_metadata(entry.path()) else { continue };
        let relative_path = if normalized_rel_path.is_empty() {
            name.clone()
        } else {
            format!("{normalized_rel_path}/{name}")
        };
        let (kind, capability, document_kind, size) = if is_reparse_or_symlink(&meta) {
            (EntryKind::Link, EntryCapability::None, None, None)
        } else if meta.is_dir() {
            (EntryKind::Directory, EntryCapability::None, None, None)
        } else if meta.is_file() {
            let (capability, document_kind) = classify_file_name(&name);
            (EntryKind::File, capability, document_kind, Some(meta.len()))
        } else {
            (EntryKind::File, EntryCapability::Unsupported, None, None)
        };
        entries.push(FolderEntry { name, relative_path, kind, capability, document_kind, size });
    }
    entries.sort_by(|left, right| {
        let left_dir = left.kind != EntryKind::Directory;
        let right_dir = right.kind != EntryKind::Directory;
        left_dir.cmp(&right_dir).then_with(|| natural_cmp(&left.name, &right.name))
    });
    Ok(entries)
}

pub(super) fn verify_allowed_document(path: &str, allowed_files: &AllowedFiles) -> Result<PathBuf, ExplorerError> {
    let allowed = allowed_files
        .0
        .lock()
        .map_err(|_| ExplorerError::new(ExplorerErrorCode::IoError, "文件授权状态暂不可用。"))?;
    let requested = PathBuf::from(path);
    match requested.canonicalize() {
        Ok(canonical) => {
            if !allowed.contains(&canonical) {
                return Err(ExplorerError::new(
                    ExplorerErrorCode::Unauthorized,
                    "当前文档未经打开操作授权，无法打开所在文件夹。",
                ));
            }
            if !canonical.is_file() {
                return Err(ExplorerError::new(ExplorerErrorCode::NotAFile, "当前文档路径不是有效文件。"));
            }
            Ok(canonical)
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            let was_allowed = allowed.iter().any(|item| {
                same_canonical_path(item, &requested)
                    || user_display_path(item).eq_ignore_ascii_case(&user_display_path(&requested))
            });
            if was_allowed {
                Err(ExplorerError::new(ExplorerErrorCode::NotFound, "当前文档已移动或不存在。"))
            } else {
                Err(ExplorerError::new(
                    ExplorerErrorCode::Unauthorized,
                    "当前文档未经打开操作授权，无法打开所在文件夹。",
                ))
            }
        }
        Err(error) => Err(ExplorerError::from_io(error, "当前文档")),
    }
}


pub(super) fn looks_like_binary(bytes: &[u8], chosen_encoding: Option<&str>) -> bool {
    if bytes.is_empty() {
        return false;
    }
    const BINARY_SIGNATURES: &[&[u8]] = &[
        b"\x89PNG\r\n\x1a\n",
        b"\xFF\xD8\xFF",
        b"GIF87a",
        b"GIF89a",
        b"PK\x03\x04",
        b"%PDF-",
        b"\x7FELF",
        b"MZ\x90\x00",
        b"\x1F\x8B\x08",
        b"7z\xBC\xAF\x27\x1C",
        b"Rar!\x1A\x07",
        b"SQLite format 3\0",
        b"\0asm",
    ];
    if BINARY_SIGNATURES.iter().any(|signature| bytes.starts_with(signature)) {
        return true;
    }
    let has_utf16_le_bom = bytes.starts_with(&[0xFF, 0xFE]);
    let has_utf16_be_bom = bytes.starts_with(&[0xFE, 0xFF]);
    let is_utf16 = has_utf16_le_bom
        || has_utf16_be_bom
        || matches!(chosen_encoding, Some("UTF-16LE" | "UTF-16BE"));
    if is_utf16 {
        let payload = if has_utf16_le_bom || has_utf16_be_bom { &bytes[2..] } else { bytes };
        if payload.len() % 2 != 0 {
            return true;
        }
        let little = has_utf16_le_bom || (!has_utf16_be_bom && chosen_encoding == Some("UTF-16LE"));
        let sample_units = (payload.len() / 2).min(4096);
        let mut bad_controls = 0usize;
        for index in 0..sample_units {
            let pair = [payload[index * 2], payload[index * 2 + 1]];
            let unit = if little { u16::from_le_bytes(pair) } else { u16::from_be_bytes(pair) };
            if unit == 0 {
                return true;
            }
            if unit < 0x20 && !matches!(unit, 0x09 | 0x0A | 0x0C | 0x0D) {
                bad_controls += 1;
            }
        }
        return sample_units > 0 && bad_controls > 8 && bad_controls * 50 > sample_units;
    }

    if bytes.contains(&0) {
        return true;
    }
    let sample = &bytes[..bytes.len().min(8192)];
    let bad_controls = sample
        .iter()
        .filter(|&&byte| byte < 0x20 && !matches!(byte, b'\t' | b'\n' | 0x0C | b'\r'))
        .count();
    bad_controls > 8 && bad_controls * 50 > sample.len()
}

pub(super) fn normalize_create_name(raw_name: &str, kind: CreateEntryKind) -> Result<String, ExplorerError> {
    if raw_name.trim().is_empty() {
        return Err(ExplorerError::new(ExplorerErrorCode::InvalidPath, "名称不能为空。"));
    }
    validate_path_segment(raw_name)?;
    let final_name = match kind {
        CreateEntryKind::Directory => raw_name.to_string(),
        CreateEntryKind::File => {
            let candidate = if Path::new(raw_name).extension().is_none() {
                format!("{raw_name}.txt")
            } else {
                raw_name.to_string()
            };
            validate_path_segment(&candidate)?;
            match document_extension(Path::new(&candidate)) {
                Some("txt" | "md" | "markdown") => candidate,
                _ => {
                    return Err(ExplorerError::new(
                        ExplorerErrorCode::InvalidPath,
                        "新建文件仅支持 .txt、.md 和 .markdown 格式。",
                    ));
                }
            }
        }
    };
    if final_name.chars().count() > MAX_NAME_CHARS {
        return Err(ExplorerError::new(ExplorerErrorCode::InvalidPath, "名称过长，请缩短后重试。"));
    }
    Ok(final_name)
}

pub(super) fn read_text_preview_from_root(
    root: &Path,
    normalized_rel: &str,
    segments: &[String],
    encoding: Option<&str>,
) -> Result<WorkspaceTextPreview, ExplorerError> {
    let (_verified_file, mut handle, meta) = resolve_verified_target(root, segments, false)?;
    let name = segments
        .last()
        .cloned()
        .ok_or_else(|| ExplorerError::new(ExplorerErrorCode::InvalidPath, "目标文件名无效。"))?;
    let (capability, _) = classify_file_name(&name);
    if capability != EntryCapability::TextPreview {
        return Err(ExplorerError::new(
            ExplorerErrorCode::UnsupportedType,
            "此文件不在纯文本只读预览支持列表中。",
        ));
    }
    if meta.len() > PREVIEW_TEXT_LIMIT as u64 {
        return Err(ExplorerError::new(
            ExplorerErrorCode::TooLarge,
            "文件超过 8 MiB 纯文本预览上限，暂无法打开。",
        ));
    }
    let bytes = text::read_handle_bytes(&mut handle, PREVIEW_TEXT_LIMIT).map_err(|error| {
        if error.kind() == io::ErrorKind::InvalidData {
            ExplorerError::new(ExplorerErrorCode::TooLarge, "文件超过 8 MiB 纯文本预览上限，暂无法打开。")
        } else {
            ExplorerError::from_io(error, "文件")
        }
    })?;
    if looks_like_binary(&bytes, encoding) {
        return Err(ExplorerError::new(
            ExplorerErrorCode::BinaryFile,
            "文件内容包含二进制数据，无法以纯文本打开。",
        ));
    }
    let (detected_encoding, bom, content) = text::decode_bytes(&bytes, encoding)
        .map_err(|message| ExplorerError::new(ExplorerErrorCode::InvalidEncoding, message))?;
    Ok(WorkspaceTextPreview {
        name,
        relative_path: normalized_rel.to_string(),
        encoding: detected_encoding,
        bom,
        content,
        size: bytes.len() as u64,
    })
}

pub(super) fn create_entry_in_root(
    root: &Path,
    normalized_parent: &str,
    parent_segments: &[String],
    final_name: &str,
    kind: CreateEntryKind,
) -> Result<(FolderEntry, PathBuf), ExplorerError> {
    let (verified_parent, _parent_handle, _parent_meta) = resolve_verified_target(root, parent_segments, true)?;
    let target_path = verified_parent.join(final_name);
    if user_display_path(&target_path).encode_utf16().count() > MAX_DISPLAY_PATH_CHARS {
        return Err(ExplorerError::new(ExplorerErrorCode::InvalidPath, "目标路径过长，请缩短名称后重试。"));
    }

    let mut target_segments = parent_segments.to_vec();
    target_segments.push(final_name.to_string());
    let relative_path = if normalized_parent.is_empty() {
        final_name.to_string()
    } else {
        format!("{normalized_parent}/{final_name}")
    };

    match kind {
        CreateEntryKind::File => {
            let mut options = OpenOptions::new();
            options.read(true).write(true).create_new(true);
            #[cfg(windows)]
            {
                use std::os::windows::fs::OpenOptionsExt;
                options.custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
            }
            let handle = options.open(&target_path).map_err(|error| match error.kind() {
                io::ErrorKind::AlreadyExists => {
                    ExplorerError::new(ExplorerErrorCode::AlreadyExists, "同名文件或文件夹已存在，请改名后重试。")
                }
                io::ErrorKind::PermissionDenied => {
                    ExplorerError::new(ExplorerErrorCode::PermissionDenied, "没有写入权限，无法在此目录创建文件。")
                }
                _ => ExplorerError::from_io(error, "新建文件"),
            })?;
            let meta = handle.metadata().map_err(|error| ExplorerError::from_io(error, "新建文件"))?;
            if is_reparse_or_symlink(&meta) || !meta.is_file() {
                let _ = fs::remove_file(&target_path);
                return Err(ExplorerError::new(ExplorerErrorCode::OutsideRoot, "创建目标校验失败，请重试。"));
            }
            let final_path = {
                #[cfg(windows)]
                {
                    final_path_from_handle(&handle)?
                }
                #[cfg(not(windows))]
                {
                    target_path.canonicalize().map_err(|error| ExplorerError::from_io(error, "新建文件"))?
                }
            };
            verify_within_root(&final_path, root, &target_segments)?;
            let (capability, document_kind) = classify_file_name(final_name);
            let entry = FolderEntry {
                name: final_name.to_string(),
                relative_path,
                kind: EntryKind::File,
                capability,
                document_kind,
                size: Some(0),
            };
            Ok((entry, final_path))
        }
        CreateEntryKind::Directory => {
            fs::create_dir(&target_path).map_err(|error| match error.kind() {
                io::ErrorKind::AlreadyExists => {
                    ExplorerError::new(ExplorerErrorCode::AlreadyExists, "同名文件或文件夹已存在，请改名后重试。")
                }
                io::ErrorKind::PermissionDenied => {
                    ExplorerError::new(ExplorerErrorCode::PermissionDenied, "没有写入权限，无法在此目录创建文件夹。")
                }
                _ => ExplorerError::from_io(error, "新建文件夹"),
            })?;
            let handle = open_no_follow(&target_path, true)?;
            let meta = handle.metadata().map_err(|error| ExplorerError::from_io(error, "新建文件夹"))?;
            if is_reparse_or_symlink(&meta) || !meta.is_dir() {
                return Err(ExplorerError::new(ExplorerErrorCode::OutsideRoot, "创建的目录校验失败，请重试。"));
            }
            let final_path = {
                #[cfg(windows)]
                {
                    final_path_from_handle(&handle)?
                }
                #[cfg(not(windows))]
                {
                    target_path.canonicalize().map_err(|error| ExplorerError::from_io(error, "新建文件夹"))?
                }
            };
            verify_within_root(&final_path, root, &target_segments)?;
            let entry = FolderEntry {
                name: final_name.to_string(),
                relative_path,
                kind: EntryKind::Directory,
                capability: EntryCapability::None,
                document_kind: None,
                size: None,
            };
            Ok((entry, final_path))
        }
    }
}

