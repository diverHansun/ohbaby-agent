//! Search inside the requested root. Glob lists names only. For directory
//! Grep, confirm each file is text before exposing even its first match.
use crate::{Error, Request, Result, paths};
use grep_matcher::Matcher;
use grep_regex::{RegexMatcher, RegexMatcherBuilder};
use grep_searcher::{
    BinaryDetection, Searcher, SearcherBuilder, Sink, SinkContext, SinkError, SinkFinish, SinkMatch,
};
use ignore::{WalkBuilder, overrides::OverrideBuilder};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    fs::{File, OpenOptions},
    io::{self, Read, Seek},
    path::{Path, PathBuf},
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Search {
    root: PathBuf,
    target: PathBuf,
    pattern: String,
    filter: Option<Filter>,
    include: Option<String>,
    #[serde(default)]
    file_only: bool,
    #[serde(default)]
    ignore_case: bool,
    #[serde(default)]
    include_ignored: bool,
    #[serde(default)]
    file_counts: bool,
    #[serde(default)]
    first_match_per_file: bool,
    #[serde(default)]
    before: usize,
    #[serde(default)]
    after: usize,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Filter {
    exclude_trees: Vec<PathBuf>,
    exclude_names: Vec<String>,
    exclude_files: Vec<PathBuf>,
    case_sensitive: bool,
    allow_sensitive: bool,
    restricted: bool,
}

impl Filter {
    fn excluded(&self, path: &Path, is_file: bool, grep: bool) -> bool {
        let key = |p: &Path| {
            let p = paths::normalized(p);
            if self.case_sensitive {
                p.to_owned()
            } else {
                PathBuf::from(p.to_string_lossy().to_lowercase())
            }
        };
        let actual = key(path);
        if self
            .exclude_trees
            .iter()
            .any(|tree| actual.starts_with(key(tree)))
            || self
                .exclude_names
                .iter()
                .any(|name| actual.file_name() == key(Path::new(name)).file_name())
        {
            return true;
        }
        grep && is_file
            && !self.allow_sensitive
            && (self.exclude_files.iter().any(|file| actual == key(file)) || sensitive(path))
    }
}

// Keep in sync with classifySensitivePath in sandbox/denylist.ts. The host
// supplies device-specific files/trees and may explicitly permit sensitive files.
fn sensitive(path: &Path) -> bool {
    let Some(name) = path.file_name().and_then(|s| s.to_str()) else {
        return false; // Invalid UTF-8 paths fail when encoded for the host.
    };
    let name = name.to_lowercase();
    match name.as_str() {
        ".env.defaults" | ".env.example" | ".env.sample" | ".env.template" => false,
        ".env"
        | ".bash_profile"
        | ".bashrc"
        | ".profile"
        | ".zprofile"
        | ".zshrc"
        | "microsoft.powershell_profile.ps1"
        | ".netrc"
        | ".npmrc"
        | ".git-credentials"
        | "kubeconfig" => true,
        _ => name.starts_with(".env.") || name.ends_with(".pem") || name.ends_with(".key"),
    }
}

// For a recursive prefix, a positive override would reopen ignored folders.
// Keep the same special case as the host's listFilesWithRipgrep.
fn recursive_prefix(pattern: &str) -> Option<&str> {
    let prefix = pattern
        .strip_suffix("**/*")
        .or_else(|| pattern.strip_suffix("**"))?;
    (!prefix.contains(['*', '?', '[', ']', '{', '}', '\\'])
        && (prefix.is_empty() || prefix.ends_with('/')))
    .then_some(prefix)
}

fn walker(
    search: &Search,
    grep: bool,
    filter: Filter,
    restricted: Arc<AtomicBool>,
) -> std::result::Result<ignore::Walk, ignore::Error> {
    let mut overrides = OverrideBuilder::new(&search.target);
    if grep {
        if let Some(include) = &search.include {
            overrides.add(include)?;
        }
    } else {
        if recursive_prefix(&search.pattern).is_none() {
            overrides.add(&format!("/{}", search.pattern))?;
        }
        for pattern in ["!dist", "!node_modules", "!out", "!target"] {
            overrides.add(pattern)?;
        }
    }
    overrides.add("!.git")?;
    let mut builder = WalkBuilder::new(&search.target);
    builder
        .current_dir(&search.target)
        .standard_filters(!search.include_ignored)
        .hidden(false)
        .parents(false)
        .git_global(false)
        .require_git(false)
        .overrides(overrides.build()?)
        .sort_by_file_name(|a, b| a.cmp(b))
        .filter_entry(move |entry| {
            let deny = filter.excluded(
                entry.path(),
                entry.file_type().is_some_and(|ft| ft.is_file()),
                grep,
            );
            if deny {
                restricted.store(true, Ordering::Relaxed);
            }
            !deny
        });
    if !search.include_ignored {
        builder.add_custom_ignore_filename(".rgignore");
    }
    Ok(builder.build())
}

const BATCH_BYTES: usize = crate::protocol::SEND_LIMIT - 256;
const TOTAL_BYTES: usize = 16 * 1024 * 1024;

struct Batch<'a> {
    ctx: &'a Request,
    name: &'static str,
    rows: Vec<Value>,
    bytes: usize,
    remaining: usize,
    binary: usize,
    restricted: Arc<AtomicBool>,
    stopped: bool,
}

impl Batch<'_> {
    fn push(&mut self, value: Value) -> Result<bool> {
        self.ctx.check()?;
        let bytes = serde_json::to_vec(&value)
            .map_err(|_| Error::invalid())?
            .len()
            + 1;
        if bytes > BATCH_BYTES {
            return Err(Error::new(
                "LIMIT_EXCEEDED",
                "Search record exceeds the frame budget",
            ));
        }
        if self.remaining < bytes {
            self.stopped = true;
            return Ok(false);
        }
        if self.bytes + bytes > BATCH_BYTES {
            self.flush()?;
        }
        self.rows.push(value);
        self.bytes += bytes;
        self.remaining -= bytes;
        Ok(true)
    }

    fn flush(&mut self) -> Result<()> {
        if self.rows.is_empty() {
            return Ok(());
        }
        self.bytes = 0;
        let mut data = self.summary();
        data[self.name] = Value::Array(std::mem::take(&mut self.rows));
        self.ctx.blocking_event(self.name, data)
    }

    fn summary(&self) -> Value {
        let mut value = json!({"binaryFileCount":self.binary,"restricted":self.restricted.load(Ordering::Relaxed)});
        if self.stopped {
            value["stopReason"] = json!("output-limit");
        }
        value
    }
}

// Check cancellation on input, including long runs without a match.
struct Reader<'a>(&'a mut File, &'a Request);
impl Read for Reader<'_> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        self.1.check().map_err(|_| io::Error::other("cancelled"))?;
        let len = buf.len().min(64 * 1024);
        self.0.read(&mut buf[..len])
    }
}

impl SinkError for Error {
    fn error_message<T: std::fmt::Display>(_: T) -> Self {
        Error::new("EIO", "Failed to scan file")
    }
    fn error_io(err: io::Error) -> Self {
        // grep-searcher reports its line buffer limit as an untyped IO error.
        if err.kind() == io::ErrorKind::Other
            && err.to_string().starts_with("configured allocation limit (")
        {
            return Error::new("LIMIT_EXCEEDED", "Search line buffer exceeded");
        }
        err.into()
    }
}

struct Scan<'a, 'b> {
    matcher: &'a RegexMatcher,
    path: &'a str,
    batch: &'a mut Batch<'b>,
    emit: bool,
    lines: u64,
    occurrences: u64,
    binary: bool,
}

impl Scan<'_, '_> {
    fn record(
        &mut self,
        line: Option<u64>,
        bytes: &[u8],
        start: usize,
        count: usize,
    ) -> Result<bool> {
        if bytes.len() > BATCH_BYTES {
            return Err(Error::new(
                "LIMIT_EXCEEDED",
                "Matching line exceeds the frame budget",
            ));
        }
        let mut value = json!({"path":self.path,"line":line,"matchStart":start,"matchCount":count});
        if let Ok(text) = std::str::from_utf8(bytes) {
            value["text"] = json!(text);
        }
        self.batch.push(value)
    }
}

impl Sink for Scan<'_, '_> {
    type Error = Error;
    fn matched(&mut self, _: &Searcher, m: &SinkMatch<'_>) -> Result<bool> {
        self.batch.ctx.check()?;
        self.lines += 1;
        if !self.emit && self.batch.name == "matches" {
            return Ok(true);
        }
        // Match offsets are byte offsets into the original line. Preserve
        // preceding bytes for anchors and ignore empty matches past its end.
        let range = m.bytes_range_in_buffer();
        let bytes = &m.buffer()[..range.end];
        let bytes = bytes.strip_suffix(b"\n").unwrap_or(bytes);
        let (mut first, mut count) = (0, 0);
        self.matcher
            .find_iter_at(bytes, range.start, |hit| {
                if hit.start() >= range.end {
                    return false;
                }
                if count == 0 {
                    first = hit.start() - range.start;
                }
                count += 1;
                count % 1024 != 0 || self.batch.ctx.check().is_ok()
            })
            .map_err(|_| Error::invalid())?;
        self.batch.ctx.check()?;
        if count == 0 {
            return Err(Error::new("EINVAL", "Invalid match location"));
        }
        self.occurrences += count as u64;
        if self.emit {
            self.record(m.line_number(), m.bytes(), first, count)
        } else {
            Ok(true)
        }
    }
    fn context(&mut self, _: &Searcher, c: &SinkContext<'_>) -> Result<bool> {
        if self.emit {
            self.record(c.line_number(), c.bytes(), 0, 0)
        } else {
            Ok(true)
        }
    }
    fn finish(&mut self, _: &Searcher, info: &SinkFinish) -> Result<()> {
        self.binary = info.binary_byte_offset().is_some();
        Ok(())
    }
}

fn grep_file(
    search: &Search,
    path: &Path,
    matcher: &RegexMatcher,
    searcher: &mut Searcher,
    batch: &mut Batch<'_>,
) -> Result<()> {
    let mut open = OpenOptions::new();
    open.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        open.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    let mut file = open.open(path)?;
    let meta = file.metadata()?;
    if !meta.is_file() {
        return Err(Error::invalid());
    }
    let path = paths::text(path)?;
    let mut scan = Scan {
        matcher,
        path,
        batch,
        emit: search.file_only && !search.file_counts,
        lines: 0,
        occurrences: 0,
        binary: false,
    };
    let ctx = scan.batch.ctx;
    let read = searcher.search_reader(matcher, Reader(&mut file, ctx), &mut scan);
    ctx.check()?;
    read?;
    if scan.lines == 0 {
        return Ok(());
    }
    if scan.binary {
        scan.batch.binary += 1;
    } else if search.file_counts {
        scan.batch
            .push(json!({"path":path,"lines":scan.lines,"occurrences":scan.occurrences}))?;
    } else if !scan.emit {
        // Only matching text files need a second pass. Rewind the same
        // handle instead of buffering an unbounded list before a late NUL.
        file.rewind()?;
        scan.emit = true;
        let read = searcher.search_reader(matcher, Reader(&mut file, ctx), &mut scan);
        ctx.check()?;
        read?;
        if scan.binary {
            return Err(Error::new(
                "VERSION_CONFLICT",
                "File changed while scanning",
            ));
        }
    }
    let end = file.metadata()?;
    if meta.len() != end.len() || meta.modified()? != end.modified()? {
        return Err(Error::new(
            "VERSION_CONFLICT",
            "File changed while scanning",
        ));
    }
    Ok(())
}

pub fn run(ctx: &Request, op: &str, params: Value) -> Result<Value> {
    let mut search: Search = serde_json::from_value(params).map_err(|_| Error::invalid())?;
    let grep = op == "search.grep";
    ctx.check()?;
    let canonical = paths::existing(&search.root, &search.target)?;
    // Filters describe the resolved target. Do not follow a replacement
    // symlink to another subtree, even one inside the same workspace.
    if paths::normalized(&canonical) != paths::normalized(&search.target) {
        return Err(Error::new("EACCES", "Search target changed"));
    }
    if search.before > 20
        || search.after > 20
        || (!grep && search.file_only)
        || (grep && search.include_ignored)
    {
        return Err(Error::invalid());
    }
    let matcher = if grep {
        Some(
            RegexMatcherBuilder::new()
                .multi_line(true)
                .line_terminator(Some(b'\n'))
                .ban_byte(Some(0))
                .case_insensitive(search.ignore_case)
                .build(&search.pattern)
                .map_err(|_| Error::new("EINVAL", "Invalid regular expression"))?,
        )
    } else {
        None
    };
    let mut searcher = SearcherBuilder::new()
        .line_number(true)
        .binary_detection(BinaryDetection::convert(0))
        .before_context(search.before)
        .after_context(search.after)
        .max_matches((search.file_only && search.first_match_per_file).then_some(1))
        .heap_limit(Some(TOTAL_BYTES))
        .build();
    let restricted = Arc::new(AtomicBool::new(
        search.filter.as_ref().is_some_and(|f| f.restricted),
    ));
    let name = if !grep {
        "paths"
    } else if search.file_counts {
        "fileCounts"
    } else {
        "matches"
    };
    let mut batch = Batch {
        ctx,
        name,
        rows: Vec::new(),
        bytes: 0,
        remaining: TOTAL_BYTES,
        binary: 0,
        restricted: restricted.clone(),
        stopped: false,
    };
    if search.file_only {
        if search
            .filter
            .as_ref()
            .is_some_and(|f| f.excluded(&search.target, true, true))
        {
            return Err(Error::new("EACCES", "Excluded search target"));
        }
        grep_file(
            &search,
            &search.target,
            matcher.as_ref().ok_or_else(Error::invalid)?,
            &mut searcher,
            &mut batch,
        )?;
    } else {
        if !canonical.is_dir() {
            return Err(Error::invalid());
        }
        let filter = search.filter.take().ok_or_else(Error::invalid)?;
        if filter.excluded(&search.target, false, grep) {
            return Err(Error::new("EACCES", "Excluded search root"));
        }
        let entries = walker(&search, grep, filter, restricted)
            .map_err(|_| Error::new("EINVAL", "Invalid search glob"))?;
        let prefix = recursive_prefix(&search.pattern);
        for item in entries {
            ctx.check()?;
            let entry = item.map_err(|_| Error::new("EIO", "Directory traversal failed"))?;
            if !entry.file_type().is_some_and(|ft| ft.is_file()) {
                continue;
            }
            let rel = entry
                .path()
                .strip_prefix(&search.target)
                .map_err(|_| Error::invalid())?;
            if entry.path().canonicalize()? != canonical.join(rel) {
                return Err(Error::new("EACCES", "Search path changed"));
            }
            if let Some(matcher) = &matcher {
                grep_file(&search, entry.path(), matcher, &mut searcher, &mut batch)?;
            } else {
                let raw = paths::text(rel)?;
                #[cfg(windows)]
                let normalized = raw.replace('\\', "/");
                #[cfg(windows)]
                let raw = normalized.as_str();
                if prefix.is_none_or(|p| raw.starts_with(p)) {
                    batch.push(json!(raw))?;
                }
            }
            if batch.stopped {
                break;
            }
        }
    }
    ctx.check()?;
    batch.flush()?;
    Ok(batch.summary())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn params(root: &Path, pattern: &str) -> Value {
        json!({"root":root,"target":root,"pattern":pattern,"filter":{
            "excludeTrees":[root.join("private")],"excludeNames":[".ohbaby"],
            "excludeFiles":[root.join("token.txt")],"caseSensitive":true,
            "allowSensitive":false,"restricted":false
        }})
    }

    fn search(op: &str, params: Value) -> Result<(Value, Vec<Value>)> {
        let (ctx, mut rx) = Request::test_channel();
        std::thread::scope(|s| {
            let job = s.spawn(move || run(&ctx, op, params));
            let mut records = vec![];
            while let Some(frame) = rx.blocking_recv() {
                assert!(frame.len() <= crate::protocol::SEND_LIMIT);
                let event: Value = serde_json::from_slice(&frame[4..]).unwrap();
                let kind = event["kind"].as_str().unwrap();
                records.extend(event["data"][kind].as_array().unwrap().iter().cloned());
            }
            Ok((job.join().unwrap()?, records))
        })
    }
    #[test]
    fn grep_prunes_sensitive_files_before_reading_and_keeps_context() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        for name in ["private", ".ohbaby", ".git"] {
            fs::create_dir(root.join(name)).unwrap();
            fs::write(root.join(name).join("x.txt"), "hit").unwrap();
        }
        for name in ["token.txt", ".env", "secret.PEM", ".npmrc"] {
            fs::write(root.join(name), "hit").unwrap();
        }
        let file = root.join("visible.txt");
        fs::write(&file, "before\n猫 Hit hit\nlast\n").unwrap();
        let mut request = params(&root, "hit");
        request["ignoreCase"] = json!(true);
        request["before"] = json!(1);
        request["after"] = json!(1);
        let (result, rows) = search("search.grep", request.clone()).unwrap();
        assert_eq!(result["restricted"], true);
        assert_eq!(rows.len(), 3);
        // The wire uses the ordinary Windows path, not the verbatim prefix
        // added by canonicalize().
        let file = paths::normalized(&file);
        assert_eq!(
            rows[1],
            json!({"line":2,"path":file,"matchStart":4,"matchCount":2,"text":"猫 Hit hit\n"})
        );
        assert_eq!(rows[2]["text"], "last\n");
        assert_eq!(rows[2]["matchCount"], 0);
        request["fileCounts"] = json!(true);
        let (_, rows) = search("search.grep", request).unwrap();
        assert_eq!(rows, vec![json!({"path":file,"lines":1,"occurrences":2})]);
    }

    #[test]
    fn ignore_overrides_do_not_reopen_excluded_trees_or_git() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        fs::write(root.join(".ignore"), "*.log\n").unwrap();
        fs::write(root.join("visible.log"), "ok").unwrap();
        for dir in [".git", "private", "dist", "target", "node_modules", "out"] {
            fs::create_dir(root.join(dir)).unwrap();
            fs::write(root.join(dir).join("hidden.log"), "no").unwrap();
        }
        #[cfg(unix)]
        std::os::unix::fs::symlink(root.join("private/hidden.log"), root.join("link.log")).unwrap();
        let (_, paths) = search("search.glob", params(&root, "**")).unwrap();
        assert_eq!(paths, vec![json!(".ignore")]);
        let (_, paths) = search("search.glob", params(&root, "**/*.log")).unwrap();
        assert_eq!(paths, vec![json!("visible.log")]);
    }

    #[test]
    fn scan_entire_file_before_releasing_early_matches() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        fs::write(root.join("binary"), "hit\n".repeat(20000) + "\0").unwrap();
        let (result, rows) = search("search.grep", params(&root, "hit")).unwrap();
        assert_eq!(result["binaryFileCount"], 1);
        assert!(rows.is_empty());
        fs::write(root.join("text"), "hit\n".repeat(1400)).unwrap();
        let (_, rows) = search("search.grep", params(&root, "hit")).unwrap();
        assert_eq!(rows.len(), 1400);
    }

    #[test]
    fn scan_budget_failure_is_not_reported_as_zero_matches() {
        use std::io::Write;
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        let mut file = File::create(root.join("long")).unwrap();
        let block = [b'x'; 64 * 1024];
        for _ in 0..=TOTAL_BYTES / block.len() {
            file.write_all(&block).unwrap();
        }
        drop(file);
        assert_eq!(
            search("search.grep", params(&root, "absent"))
                .unwrap_err()
                .code,
            "LIMIT_EXCEEDED"
        );
    }

    #[test]
    fn explicit_file_ignores_include_and_reports_oversize_match() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().canonicalize().unwrap().join("a.txt");
        fs::write(&file, b"hit\nhit").unwrap();
        let request = json!({"root":dir.path().canonicalize().unwrap(),"target":file,"fileOnly":true,
                          "pattern":"hit","include":"*.ts","firstMatchPerFile":true});
        let (_, rows) = search("search.grep", request.clone()).unwrap();
        assert_eq!(rows.len(), 1);
        fs::write(&file, "hit".repeat(40000)).unwrap();
        assert_eq!(
            search("search.grep", request).unwrap_err().code,
            "LIMIT_EXCEEDED"
        );
    }
}
