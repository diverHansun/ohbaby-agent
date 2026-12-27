//! Search inside the requested root. Glob lists names only. For directory
//! Grep, confirm each file is text before exposing even its first match.
use crate::{Error, Request, Result, paths};
use grep_matcher::Matcher;
use grep_regex::{RegexMatcher, RegexMatcherBuilder};
use grep_searcher::{
    BinaryDetection, Searcher, SearcherBuilder, Sink, SinkContext, SinkError, SinkFinish, SinkMatch,
};
use ignore::overrides::OverrideBuilder;
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    fs::File,
    io::{self, Read, Seek},
    path::{Path, PathBuf},
};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Search {
    root: PathBuf,
    target: PathBuf,
    expected_device_inode: Option<crate::directory::ReadIdentity>,
    #[serde(default)]
    allow_partial: bool,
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
    excluded_file_names: Option<ExcludedFileNames>,
    case_sensitive: bool,
    allow_sensitive: bool,
    restricted: bool,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ExcludedFileNames {
    names: Vec<String>,
    prefix: String,
    exceptions: Vec<String>,
    suffixes: Vec<String>,
}

impl ExcludedFileNames {
    fn matches(&self, path: &Path) -> bool {
        let Some(file) = path.file_name().and_then(|s| s.to_str()) else {
            return false;
        };
        let file = file.to_lowercase();
        self.names.contains(&file)
            || self.suffixes.iter().any(|s| file.ends_with(s))
            || (file.starts_with(&self.prefix) && !self.exceptions.contains(&file))
    }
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
            && (self.exclude_files.iter().any(|file| actual == key(file))
                || self
                    .excluded_file_names
                    .as_ref()
                    .map_or_else(|| legacy_sensitive(path), |names| names.matches(path)))
    }
}

// Older hosts have no file-name list. Preserve their original exclusions.
fn legacy_sensitive(path: &Path) -> bool {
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

fn overrides(
    search: &Search,
    grep: bool,
) -> std::result::Result<ignore::overrides::Override, ignore::Error> {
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
    overrides.build()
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
    restricted: bool,
    stopped: bool,
    partial: bool,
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
        let mut value = json!({"binaryFileCount":self.binary,"restricted":self.restricted});
        if self.partial {
            value["partial"] = json!(true);
        }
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

#[cfg(unix)]
fn open_file(path: &Path, expected: Option<&crate::fs::Identity>) -> Result<File> {
    use std::os::unix::fs::OpenOptionsExt;
    let file = File::options()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)?;
    if let Some(id) = expected {
        id.check(&file)?;
    }
    Ok(file)
}

#[cfg(windows)]
use crate::directory::open_file;

fn grep_file(
    search: &Search,
    path: &Path,
    mut file: File,
    matcher: &RegexMatcher,
    searcher: &mut Searcher,
    batch: &mut Batch<'_>,
) -> Result<()> {
    let meta = file.metadata()?;
    if !meta.is_file() {
        return Err(Error::invalid());
    }
    let version = crate::fs::opened_version(&file)?;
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
    if version != crate::fs::opened_version(&file)? {
        return Err(Error::new(
            "VERSION_CONFLICT",
            "File changed while scanning",
        ));
    }
    Ok(())
}

// Read ignore files through the same parent handle as search candidates.
// Respect ripgrep's per-kind precedence, then the nearest matching ancestor.
mod pinned {
    use super::*;
    use crate::directory::{self, Entry, FileType};
    use ignore::{
        gitignore::{Gitignore, GitignoreBuilder},
        overrides::Override,
    };
    use std::io::{BufRead, BufReader};

    struct Walk<'a> {
        search: &'a Search,
        filter: &'a Filter,
        overrides: Override,
        listing: directory::Listing,
        ignores: Vec<(usize, Gitignore)>,
        matcher: Option<&'a RegexMatcher>,
        searcher: &'a mut Searcher,
    }

    impl Walk<'_> {
        fn ignored(&self, path: &Path, is_dir: bool) -> bool {
            let found = self.overrides.matched(path, is_dir);
            if !found.is_none() {
                return found.is_ignore();
            }
            for priority in 0..4 {
                for (kind, rules) in self.ignores.iter().rev() {
                    if *kind == priority {
                        let found = rules.matched(path, is_dir);
                        if !found.is_none() {
                            return found.is_ignore();
                        }
                    }
                }
            }
            false
        }

        fn child(
            &self,
            parent: &File,
            entry: &Entry,
            batch: &mut Batch<'_>,
        ) -> Result<Option<File>> {
            match entry.open(parent) {
                Ok(file) => Ok(Some(file)),
                Err(e)
                    if self.search.allow_partial && e.kind() == io::ErrorKind::PermissionDenied =>
                {
                    batch.partial = true;
                    Ok(None)
                }
                Err(e) => Err(e.into()),
            }
        }

        // .git is never walked. Load only the repository's local exclusion
        // file, without following a gitfile, redirected directory or symlink.
        fn git_exclude(
            &self,
            dir: &File,
            base: &Path,
            git: &Entry,
            batch: &mut Batch<'_>,
        ) -> Result<Option<File>> {
            let Some(mut parent) = self.child(dir, git, batch)? else {
                return Ok(None);
            };
            let mut path = base.join(".git");
            for (name, kind) in [
                ("info", FileType::Directory),
                ("exclude", FileType::RegularFile),
            ] {
                path.push(name);
                if self
                    .filter
                    .excluded(&path, kind == FileType::RegularFile, true)
                {
                    batch.restricted = true;
                    return Ok(None);
                }
                let entry = match Entry::at(&parent, name.as_ref()) {
                    Ok(e) if e.kind == kind => e,
                    Ok(_) => return Ok(None),
                    Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
                    Err(e)
                        if self.search.allow_partial
                            && e.kind() == io::ErrorKind::PermissionDenied =>
                    {
                        batch.partial = true;
                        return Ok(None);
                    }
                    Err(e) => return Err(e.into()),
                };
                let Some(next) = self.child(&parent, &entry, batch)? else {
                    return Ok(None);
                };
                parent = next;
            }
            Ok(Some(parent))
        }

        fn list(&mut self, dir: &File, base: &Path, batch: &mut Batch<'_>) -> Result<Vec<Entry>> {
            let mut entries = Vec::new();
            let listed =
                directory::entries(batch.ctx, dir, self.listing, |name, kind, listed_entry| {
                    let path = base.join(name);
                    if self.filter.excluded(
                        &path,
                        kind == FileType::RegularFile,
                        self.matcher.is_some(),
                    ) {
                        batch.restricted = true;
                        return Ok(());
                    }
                    // NTFS includes the file ID in the record. Other filesystems
                    // resolve it only after the host filter accepts the name.
                    let entry = match listed_entry.map_or_else(|| Entry::at(dir, name), Ok) {
                        Ok(entry) => entry,
                        Err(e)
                            if self.search.allow_partial
                                && e.kind() == io::ErrorKind::PermissionDenied =>
                        {
                            batch.partial = true;
                            return Ok(());
                        }
                        Err(e) => return Err(e.into()),
                    };
                    let is_file = entry.kind == FileType::RegularFile;
                    if !is_file && entry.kind != FileType::Directory {
                        return Ok(());
                    }
                    if is_file
                        && kind != FileType::RegularFile
                        && self.filter.excluded(&path, true, self.matcher.is_some())
                    {
                        batch.restricted = true;
                    } else {
                        entries.push(entry);
                    }
                    Ok(())
                });
            if let Err(error) = listed {
                // No match from this directory has been emitted yet.
                if base != self.search.target && self.search.allow_partial && error.code == "EACCES"
                {
                    batch.partial = true;
                    return Ok(Vec::new());
                }
                return Err(error);
            }
            entries.sort_unstable_by(|a, b| a.name.cmp(&b.name));
            if !self.search.include_ignored {
                for (priority, name) in [".rgignore", ".ignore", ".gitignore", ".git"]
                    .iter()
                    .enumerate()
                {
                    let git = *name == ".git";
                    let expected = if git {
                        FileType::Directory
                    } else {
                        FileType::RegularFile
                    };
                    let Some(entry) = entries
                        .iter()
                        .find(|e| e.kind == expected && e.name == *name)
                    else {
                        continue;
                    };
                    if self.filter.excluded(&base.join(name), true, true) {
                        batch.restricted = true;
                        continue;
                    }
                    let file = if git {
                        self.git_exclude(dir, base, entry, batch)?
                    } else {
                        self.child(dir, entry, batch)?
                    };
                    let Some(mut file) = file else {
                        continue;
                    };
                    let mut builder = GitignoreBuilder::new(base);
                    for line in BufReader::new(Reader(&mut file, batch.ctx)).lines() {
                        match line {
                            Ok(line) => {
                                let _ = builder.add_line(None, &line);
                            }
                            // Match ignore's best-effort parsing of non-UTF-8 rules.
                            Err(error) if error.kind() == io::ErrorKind::InvalidData => break,
                            Err(error) => return Err(error.into()),
                        }
                    }
                    self.ignores
                        .push((priority, builder.build().map_err(|_| Error::invalid())?));
                }
            }
            Ok(entries)
        }

        // Keep the approved root pinned. Reopen deep ancestors relative to it
        // with each recorded identity, instead of holding one fd per level.
        fn visit(&mut self, root: File, start: &Path, batch: &mut Batch<'_>) -> Result<()> {
            struct Parent {
                child: Entry,
                remaining: std::vec::IntoIter<Entry>,
                rules: usize,
                dir: Option<File>,
            }
            let mut parents: Vec<Parent> = Vec::new();
            let mut dir = root.try_clone()?;
            let mut base = start.to_owned();
            let mut entries = self.list(&dir, &base, batch)?.into_iter();
            loop {
                let Some(entry) = entries.next() else {
                    let Some(parent) = parents.pop() else { break };
                    base.pop();
                    self.ignores.truncate(parent.rules);
                    entries = parent.remaining;
                    if entries.len() == 0 {
                        continue;
                    }
                    if let Some(saved) = parent.dir {
                        dir = saved;
                    } else {
                        dir = root.try_clone()?;
                        for ancestor in &parents {
                            batch.ctx.check()?;
                            dir = ancestor.child.open(&dir)?;
                        }
                    }
                    continue;
                };
                batch.ctx.check()?;
                let path = base.join(&entry.name);
                let is_dir = entry.kind == FileType::Directory;
                if self.ignored(&path, is_dir) {
                    continue;
                }
                if is_dir {
                    if let Some(child) = self.child(&dir, &entry, batch)? {
                        let rules = self.ignores.len();
                        let next = self.list(&child, &path, batch)?.into_iter();
                        parents.push(Parent {
                            child: entry,
                            remaining: entries,
                            rules,
                            dir: (parents.len() < 16).then_some(dir),
                        });
                        dir = child;
                        base = path;
                        entries = next;
                    }
                } else if let Some(matcher) = self.matcher {
                    if let Some(file) = self.child(&dir, &entry, batch)? {
                        grep_file(self.search, &path, file, matcher, self.searcher, batch)?;
                    }
                } else {
                    let rel = paths::text(
                        path.strip_prefix(&self.search.target)
                            .map_err(|_| Error::invalid())?,
                    )?;
                    #[cfg(windows)]
                    let normalized = rel.replace('\\', "/");
                    #[cfg(windows)]
                    let rel = normalized.as_str();
                    if recursive_prefix(&self.search.pattern).is_none_or(|p| rel.starts_with(p)) {
                        batch.push(json!(rel))?;
                    }
                }
                if batch.stopped {
                    break;
                }
            }
            Ok(())
        }
    }

    pub(super) fn run(
        search: &Search,
        filter: &Filter,
        matcher: Option<&RegexMatcher>,
        searcher: &mut Searcher,
        batch: &mut Batch<'_>,
    ) -> Result<()> {
        let (dir, listing) =
            directory::open(&search.target, search.expected_device_inode.as_ref())?;
        // Reading names can succeed without directory search permission.
        // Refusal on the explicit root must never look like a partial scan.
        #[cfg(unix)]
        rustix::fs::accessat(
            &dir,
            ".",
            rustix::fs::Access::EXEC_OK,
            rustix::fs::AtFlags::EACCESS,
        )
        .map_err(io::Error::from)?;
        let overrides = overrides(search, matcher.is_some())
            .map_err(|_| Error::new("EINVAL", "Invalid search glob"))?;
        Walk {
            search,
            filter,
            matcher,
            searcher,
            overrides,
            listing,
            ignores: vec![],
        }
        .visit(dir, &search.target, batch)
    }
}

pub fn run(ctx: &Request, op: &str, params: Value) -> Result<Value> {
    let mut search: Search = serde_json::from_value(params).map_err(|_| Error::invalid())?;
    let grep = op == "search.grep";
    if search.expected_device_inode.is_some() && search.root != search.target {
        return Err(Error::invalid());
    }
    ctx.check()?;
    let canonical = paths::existing(&search.root, &search.target)?;
    // Filters describe the resolved target. Do not follow a replacement
    // symlink to another subtree, even one inside the same workspace.
    if paths::normalized(&canonical) != paths::normalized(&search.target) {
        return Err(Error::constraint("Search target changed"));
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
        restricted: search.filter.as_ref().is_some_and(|f| f.restricted),
        stopped: false,
        partial: false,
    };
    if search.file_only {
        if search
            .filter
            .as_ref()
            .is_some_and(|f| f.excluded(&search.target, true, true))
        {
            return Err(Error::constraint("Excluded search target"));
        }
        let file = open_file(&search.target, search.expected_device_inode.as_ref())?;
        grep_file(
            &search,
            &search.target,
            file,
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
            return Err(Error::constraint("Excluded search root"));
        }
        pinned::run(
            &search,
            &filter,
            matcher.as_ref(),
            &mut searcher,
            &mut batch,
        )?;
    }
    ctx.check()?;
    batch.flush()?;
    let mut summary = batch.summary();
    if search.allow_partial {
        summary["partial"] = json!(batch.partial);
    }
    Ok(summary)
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
    fn read_id(path: &Path) -> Value {
        let version = crate::fs::version(path, &path.metadata().unwrap()).unwrap();
        json!({ "dev": version[0], "ino": version[1] })
    }

    #[test]
    fn s2_verified_directory_and_single_file_reads() {
        let tmp = tempfile::tempdir().unwrap();
        let base = tmp.path().canonicalize().unwrap();
        let root = paths::normalized(&base);
        let child = root.join("sub");
        let file = child.join("可见.txt");
        fs::create_dir(&child).unwrap();
        fs::write(&file, "match visible").unwrap();
        fs::write(child.join(".env"), "match secret").unwrap();
        fs::write(child.join(".ignore"), "ignored.txt\n").unwrap();
        fs::write(child.join("ignored.txt"), "match ignored").unwrap();
        let hello = crate::environment::hello(None);
        let caps = hello["capabilities"].as_array().unwrap();
        for cap in ["fs.readIdentity", "search.partial"] {
            assert!(caps.contains(&json!(cap)));
        }
        let mut list = json!({"root":root,"path":root,"expectedDeviceInode":read_id(root)});
        let (ctx, mut rx) = Request::test_channel();
        let result = crate::fs::run(&ctx, "fs.readdir", list.clone()).unwrap();
        assert_eq!(result["count"], 1);
        let frame = rx.try_recv().unwrap();
        let event: Value = serde_json::from_slice(&frame[4..]).unwrap();
        assert_eq!(
            event["data"]["entries"][0],
            json!({"name":"sub","kind":"directory"})
        );

        let mut glob = params(root, "sub/**");
        glob["expectedDeviceInode"] = read_id(root);
        glob["allowPartial"] = json!(true);
        let (result, paths) = search("search.glob", glob.clone()).unwrap();
        assert_eq!(result["partial"], false);
        assert!(paths.contains(&json!("sub/可见.txt")));
        assert!(!paths.contains(&json!("sub/ignored.txt")));
        let mut grep = glob.clone();
        grep["pattern"] = json!("match");
        let (result, rows) = search("search.grep", grep.clone()).unwrap();
        assert_eq!(result["restricted"], true);
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0]["text"], "match visible");
        let mut single = params(&file, "match");
        single["expectedDeviceInode"] = read_id(&file);
        single["fileOnly"] = json!(true);
        assert_eq!(search("search.grep", single.clone()).unwrap().1.len(), 1);

        for (op, request) in [
            ("fs.readdir", &mut list),
            ("search.glob", &mut glob),
            ("search.grep", &mut grep),
            ("search.grep", &mut single),
        ] {
            request["expectedDeviceInode"]["ino"] = json!("0");
            let result = if op == "fs.readdir" {
                crate::fs::run(&ctx, op, request.clone())
            } else {
                run(&ctx, op, request.clone())
            };
            assert_eq!(result.unwrap_err().code, "VERSION_CONFLICT");
            assert!(rx.try_recv().is_err());
        }
    }

    // Run with TEMP on either NTFS or exFAT. All four operations must keep
    // their old single-root behavior without relaxing identity conflicts.
    #[cfg(windows)]
    #[test]
    fn s2_windows_single_root_read_compatibility() {
        use crate::directory::{self, Listing};
        let tmp = tempfile::tempdir().unwrap();
        let base = tmp.path().canonicalize().unwrap();
        let workspace = paths::normalized(&base);
        let root = workspace.join("project");
        let sibling = workspace.join("sibling");
        fs::create_dir(&sibling).unwrap();
        fs::create_dir(&root).unwrap();
        let file = root.join("note.txt");
        fs::write(&file, "hit").unwrap();
        fs::write(root.join(".env"), "hit secret").unwrap();
        let names_only = directory::open(&root, None).unwrap().1 == Listing::Names;
        let empty = search("search.glob", params(&sibling, "*")).unwrap();
        assert!(empty.1.is_empty());
        let mut single = params(&file, "hit");
        single["fileOnly"] = json!(true);
        for (op, target, mut req, count) in [
            ("fs.readdir", &root, json!({"path": root}), 2),
            ("search.glob", &root, params(&root, "*.txt"), 1),
            ("search.grep", &root, params(&root, "hit"), 1),
            ("search.grep", &file, single, 1),
        ] {
            let execute = |request: &Value| -> Result<usize> {
                if op == "fs.readdir" {
                    let (ctx, _rx) = Request::test_channel();
                    let value = crate::fs::run(&ctx, op, request.clone())?;
                    Ok(value["count"].as_u64().unwrap() as usize)
                } else {
                    Ok(search(op, request.clone())?.1.len())
                }
            };
            // Legacy host / personal Files. The original root is still enforced.
            req["root"] = json!(workspace);
            assert_eq!(execute(&req).unwrap(), count);
            req["root"] = json!(sibling);
            assert_eq!(execute(&req).unwrap_err().code, "EACCES");
            req["root"] = json!(target);
            req["expectedDeviceInode"] = read_id(target);
            if names_only {
                assert_eq!(execute(&req).unwrap_err().code, "READ_IDENTITY_UNSUPPORTED");
            } else {
                assert_eq!(execute(&req).unwrap(), count);
            }
            req["expectedDeviceInode"]["withinRoot"] = json!(true);
            assert_eq!(execute(&req).unwrap(), count);
            req["expectedDeviceInode"]["ino"] = json!("-1");
            assert_eq!(execute(&req).unwrap_err().code, "VERSION_CONFLICT");
        }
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
    fn uses_repository_excludes_without_following_links() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        fs::create_dir_all(root.join(".git/info")).unwrap();
        fs::write(root.join(".git/info/exclude"), "skip.txt\n").unwrap();
        fs::write(root.join("skip.txt"), "no").unwrap();
        fs::write(root.join("keep.txt"), "ok").unwrap();
        let (_, paths) = search("search.glob", params(&root, "**")).unwrap();
        assert_eq!(paths, vec![json!("keep.txt")]);
        let mut request = params(&root, "**");
        request["includeIgnored"] = json!(true);
        let (_, paths) = search("search.glob", request).unwrap();
        assert_eq!(paths, vec![json!("keep.txt"), json!("skip.txt")]);
        #[cfg(unix)]
        {
            fs::remove_file(root.join(".git/info/exclude")).unwrap();
            std::os::unix::fs::symlink("../../keep.txt", root.join(".git/info/exclude")).unwrap();
            fs::write(root.join("keep.txt"), "skip.txt").unwrap();
            assert_eq!(
                search("search.glob", params(&root, "**")).unwrap().1.len(),
                2
            );
        }
    }

    #[cfg(unix)]
    #[test]
    fn preserves_rules_preceding_non_utf8_ignore_lines() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        fs::write(root.join(".gitignore"), b"skip.txt\n# \xff\n").unwrap();
        fs::write(root.join("skip.txt"), "no").unwrap();
        let (_, paths) = search("search.glob", params(&root, "**")).unwrap();
        assert_eq!(paths, vec![json!(".gitignore")]);
    }

    #[cfg(unix)]
    #[test]
    fn resumes_siblings_after_a_deep_subtree() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        let mut path = root.clone();
        for _ in 0..140 {
            path.push("a");
            fs::create_dir(&path).unwrap();
        }
        fs::write(path.join("inner"), "match").unwrap();
        fs::write(path.parent().unwrap().join("z"), "match").unwrap();
        fs::write(root.join("last"), "match").unwrap();
        let (_, rows) = search("search.grep", params(&root, "match")).unwrap();
        assert_eq!(rows.len(), 3);
        assert_eq!(rows[2]["path"], json!(root.join("last")));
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
